/* ==========================================================================
   VozTV · Motor de audio del host
   --------------------------------------------------------------------------
   - Cadena de efectos POR MICRÓFONO: cada celular conecta a su propia tira
     (autotune, pitch, reverb, eco, robot, coro, megáfono, teléfono,
     distorsión) y todas se mezclan en un bus común.
   - Colchón adaptativo de baja latencia por micrófono (bloques de 5,3 ms).
   - Estado compartido: volumen de entrada/salida y silencio local.
   ========================================================================== */
(function () {
  'use strict';

  const SAMPLE_RATE = 24000;

  // --- Colchón adaptativo de baja latencia ---
  // En una red estable (LAN/Wi-Fi local) el colchón ronda los ~10–14 ms para
  // que la voz se oiga casi al instante. Si llegan retardos o se vacía el
  // buffer, se amplía poco a poco; vuelve a bajar al estabilizarse la red.
  //  · Si el retardo se dispara (ráfaga), se descartan bloques atrasados
  //    para no acumular latencia; si el buffer se queda corto, se recoloca.
  //  · La velocidad de reproducción se ajusta ±3 % como máximo para seguir
  //    la deriva de reloj entre el celular y la pantalla sin cortes.
  const MIN_LEAD = 0.010;      // colchón mínimo (10 ms)
  const MAX_LEAD = 0.22;       // tope duro: si se supera, se reinicia el buffer
  const MAX_TARGET = 0.070;    // techo del colchón adaptativo (70 ms bajo estrés)
  const LOW_WATER = 0.004;     // por debajo de esto consideramos underrun
  const DROP_SLACK = 0.014;    // margen sobre el objetivo antes de descartar
  const STRESS_SLACK = 0.035;  // margen extra cuando la red va justa: se absorbe
                               // la ráfaga en vez de descartarla (menos saltos)
  const JITTER_GAIN = 3;       // margen extra por cada segundo de jitter medido
  const JITTER_ALPHA = 0.06;   // suavizado EWMA del retardo de llegada
  const JITTER_CLAMP = 0.03;   // un retardo mayor se considera pico aislado
  const BOOST_STEP = 0.006;    // colchón extra al detectar un underrun (6 ms)
  const MAX_BOOST = 0.050;     // tope del extra acumulado por underruns (50 ms)
  const LONG_GAP = 0.12;       // pausa que reinicia el buffer (hilo o red cortados)
  const RATE_DEADBAND = 0.003; // banda muerta (±3 ms) antes de ajustar velocidad
  const RATE_TAU = 0.35;       // constante de tiempo del ajuste de velocidad (s)
  const MAX_SPEEDUP = 0.03;    // acelerar como máximo +3 % (deriva de reloj/ráfagas)
  const MAX_SLOWDOWN = 0.025;  // frenar como máximo −2,5 % (deriva de reloj lenta)
  const BOOST_HOLD = 1.2;      // segundos estables antes de reducir el boost
  const BOOST_DECAY = 0.008;   // reducción del boost por segundo estable (s)
  // Colchón extra mientras suena música de YouTube (el video compite por el
  // Wi-Fi/CPU): pequeño, solo para absorber la contienda sin notar retardo.
  const SMOOTH_BONUS = 0.008;
  const CURVE_SAMPLES = 2048;

  function clamp(v, lo, hi) {
    v = Number(v);
    if (!Number.isFinite(v)) return lo;
    return v < lo ? lo : v > hi ? hi : v;
  }

  function tanhCurve(drive) {
    const d = Math.max(0.001, drive);
    const curve = new Float32Array(CURVE_SAMPLES);
    const norm = Math.tanh(d) || 1;
    for (let i = 0; i < CURVE_SAMPLES; i++) {
      const x = (i * 2) / (CURVE_SAMPLES - 1) - 1;
      curve[i] = Math.tanh(d * x) / norm;
    }
    return curve;
  }

  /** Respuesta al impulso sintética y determinista para el convolver. */
  function makeImpulse(ctx, size, seconds) {
    const p = clamp(size, 0, 100) / 100;
    const dur = seconds || (0.5 + Math.pow(p, 1.15) * 4.1);
    const rate = ctx.sampleRate;
    const length = Math.max(1, Math.floor(rate * dur));
    const buffer = ctx.createBuffer(2, length, rate);
    const decay = 1.5 + p * 2.8;
    const fadeIn = Math.min(length, Math.floor(rate * (0.004 + p * 0.012)));

    for (let ch = 0; ch < 2; ch++) {
      const data = buffer.getChannelData(ch);
      let seed = (0x2f6e2b1 ^ Math.round(p * 913) ^ (ch * 0x9e3779b1)) >>> 0;
      const rand = () => {
        seed ^= seed << 13; seed >>>= 0;
        seed ^= seed << 17; seed >>>= 0;
        seed ^= seed << 5; seed >>>= 0;
        return (seed / 4294967296) * 2 - 1;
      };
      let lp = 0;
      for (let i = 0; i < length; i++) {
        const t = i / length;
        const env = Math.pow(1 - t, decay) * Math.exp(-t * 1.4);
        const n = rand();
        // Mezcla de ruido filtrado (cálido) y aire brillante.
        lp += 0.42 * (n - lp);
        const fade = i < fadeIn ? i / fadeIn : 1;
        data[i] = (lp * 0.78 + n * 0.22) * env * fade * 0.6;
      }
    }
    return buffer;
  }

  class HostAudioEngine {
    constructor(ctx, initialState) {
      this.ctx = ctx;
      this.state = initialState || {};
      this.localMuted = false;

      this.sources = new Set();       // BufferSourceNodes programados
      this.buffers = new Map();       // Un colchón adaptativo por celular (id → estado)
      this.channels = new Map();      // Una cadena de efectos por celular (id → tira)
      this.chFx = new Map();          // Estado de efectos por micrófono (modo por-mic)
      this.perMicFx = false;
      this.smoothBonus = 0;           // Colchón extra mientras suena música (modo suave)
      this.streamRunning = false;

      this.irs = new Map();           // Cache de respuestas al impulso por tamaño

      this._build();
      this.syncState(this.state, true);
    }

    // -----------------------------------------------------------------------
    // Construcción de la cadena maestra (compartida)
    // -----------------------------------------------------------------------
    _gain(value) {
      const g = this.ctx.createGain();
      g.gain.value = value === undefined ? 1 : value;
      return g;
    }

    _filter(type, frequency, q) {
      const f = this.ctx.createBiquadFilter();
      f.type = type;
      f.frequency.value = frequency;
      if (q !== undefined) f.Q.value = q;
      return f;
    }

    _worklet(name) {
      return new AudioWorkletNode(this.ctx, name, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: 'explicit',
        channelInterpretation: 'speakers',
      });
    }

    _shaper(drive, oversample) {
      const s = this.ctx.createWaveShaper();
      s.curve = tanhCurve(drive);
      s.oversample = oversample || '2x';
      return s;
    }

    _build() {
      const ctx = this.ctx;

      // --- Entrada común: todas las cadenas de micrófono mezclan aquí ---
      this.mixBus = this._gain(1);
      this.inputGain = this._gain(1);

      // --- Suma y máster ---
      this.sum = this._gain(1);
      this.compressor = ctx.createDynamicsCompressor();
      this.compressor.threshold.value = -10;
      this.compressor.knee.value = 16;
      this.compressor.ratio.value = 5;
      this.compressor.attack.value = 0.004;
      this.compressor.release.value = 0.18;

      this.outGain = this._gain(0.8);
      this.muteGain = this._gain(1);
      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = 2048;
      this.analyser.smoothingTimeConstant = 0.82;
      this.analyser.minDecibels = -92;
      this.analyser.maxDecibels = -12;

      this.mixBus.connect(this.inputGain).connect(this.sum);
      this.sum
        .connect(this.compressor)
        .connect(this.outGain)
        .connect(this.muteGain)
        .connect(this.analyser)
        .connect(ctx.destination);
    }

    // -----------------------------------------------------------------------
    // Cadena de efectos de UN micrófono (se crea al llegar su primer audio)
    // -----------------------------------------------------------------------
    _buildChannel(id) {
      const ctx = this.ctx;
      const ch = {
        id,
        in: this._gain(1),
        out: this._gain(1),
        all: [],   // todos los nodos (para desconectar al cerrar)
        oscs: [],  // osciladores (para detener al cerrar)
        // Diffs para no reenviar mensajes idénticos a los worklets
        lastKey: null, lastScale: null, lastSemitone: null, lastSpeed: null,
        autoEnabled: false, pitchEnabled: false,
        lastCurve: { meg: -1, tel: -1, dist: -1 },
        irSize: -1, irTimer: null, pendingIr: undefined,
        fx: null,
      };
      const T = (n) => { ch.all.push(n); return n; };

      // --- Dry ---
      ch.dry = T(this._gain(0));
      ch.in.connect(ch.dry).connect(ch.out);

      // --- Autotune (worklet YIN + vocoder de fases) ---
      ch.auto = T(this._worklet('voz-autotune'));
      ch.autoGain = T(this._gain(0));
      ch.in.connect(ch.auto);
      ch.auto.connect(ch.autoGain).connect(ch.out);

      // --- Pitch en semitonos: ardilla / monstruo / octavas (worklet) ---
      ch.pitch = T(this._worklet('voz-pitch'));
      ch.pitchGain = T(this._gain(0));
      ch.in.connect(ch.pitch);
      ch.pitch.connect(ch.pitchGain).connect(ch.out);

      // --- Reverb (convolver; la respuesta al impulso se cachea por tamaño) ---
      ch.reverbIn = T(this._gain(1));
      ch.convolver = T(ctx.createConvolver());
      ch.convolver.normalize = true;
      ch.reverbWet = T(this._gain(0));
      ch.in.connect(ch.reverbIn);
      ch.reverbIn.connect(ch.convolver).connect(ch.reverbWet).connect(ch.out);

      // --- Eco (delay con realimentación) ---
      ch.echoIn = T(this._gain(1));
      ch.echoDelay = T(ctx.createDelay(1.2));
      ch.echoDelay.delayTime.value = 0.28;
      ch.echoTone = T(this._filter('lowpass', 3600, 0.7));
      ch.echoFeedback = T(this._gain(0.3));
      ch.echoWet = T(this._gain(0));
      ch.in.connect(ch.echoIn);
      ch.echoIn.connect(ch.echoDelay).connect(ch.echoTone);
      ch.echoTone.connect(ch.echoWet).connect(ch.out);
      ch.echoTone.connect(ch.echoFeedback).connect(ch.echoDelay);

      // --- Robot (modulación en anillo) ---
      ch.robotRing = T(this._gain(0));
      ch.robotOsc = T(ctx.createOscillator());
      ch.robotOsc.type = 'sine';
      ch.robotOsc.frequency.value = 45;
      ch.robotHP = T(this._filter('highpass', 140, 0.7));
      ch.robotLP = T(this._filter('lowpass', 5200, 0.7));
      ch.robotShaper = T(this._shaper(1.5, '2x'));
      ch.robotWet = T(this._gain(0));
      ch.in.connect(ch.robotRing);
      ch.robotOsc.connect(ch.robotRing.gain);
      ch.robotRing
        .connect(ch.robotHP)
        .connect(ch.robotLP)
        .connect(ch.robotShaper)
        .connect(ch.robotWet)
        .connect(ch.out);
      ch.robotOsc.start();
      ch.oscs.push(ch.robotOsc);

      // --- Coro (tres delays modulados por LFO) ---
      ch.chorusIn = T(this._gain(1));
      ch.chorusSum = T(this._gain(1));
      ch.chorusTone = T(this._filter('lowpass', 7200, 0.7));
      ch.chorusWet = T(this._gain(0));
      ch.in.connect(ch.chorusIn);
      ch.chorusSum.connect(ch.chorusTone).connect(ch.chorusWet).connect(ch.out);

      ch.chorusVoices = [];
      const voices = [
        { base: 0.0135, depth: 0.0027, phase: 0.0, level: 0.42 },
        { base: 0.0195, depth: 0.0039, phase: 2.1, level: 0.36 },
        { base: 0.0275, depth: 0.0052, phase: 4.2, level: 0.32 },
      ];
      voices.forEach((v) => {
        const input = T(this._gain(v.level));
        const delay = T(ctx.createDelay(0.1));
        delay.delayTime.value = v.base;
        const lfo = T(ctx.createOscillator());
        const real = new Float32Array(2);
        const imag = new Float32Array(2);
        // sin(θ + φ) = sin θ · cos φ + cos θ · sin φ
        real[1] = Math.sin(v.phase);
        imag[1] = Math.cos(v.phase);
        try {
          lfo.setPeriodicWave(ctx.createPeriodicWave(real, imag, { disableNormalization: true }));
        } catch (_) {
          lfo.type = 'sine';
        }
        lfo.frequency.value = 0.45;
        const depth = T(this._gain(v.depth));
        lfo.connect(depth).connect(delay.delayTime);
        lfo.start();
        ch.chorusVoices.push({ input, delay, lfo, depth });
        ch.oscs.push(lfo);
      });

      // --- Megáfono ---
      ch.megDrive = T(this._gain(1));
      ch.megHP = T(this._filter('highpass', 380, 0.9));
      ch.megBP = T(this._filter('bandpass', 1650, 0.65));
      ch.megShaper = T(this._shaper(2, '2x'));
      ch.megLP = T(this._filter('lowpass', 4200, 0.7));
      ch.megWet = T(this._gain(0));
      ch.in.connect(ch.megDrive);
      ch.megDrive
        .connect(ch.megHP)
        .connect(ch.megBP)
        .connect(ch.megShaper)
        .connect(ch.megLP)
        .connect(ch.megWet)
        .connect(ch.out);

      // --- Teléfono ---
      ch.telHP = T(this._filter('highpass', 380, 1.0));
      ch.telLP = T(this._filter('lowpass', 2900, 1.0));
      ch.telShaper = T(this._shaper(1.4, '2x'));
      ch.telWet = T(this._gain(0));
      ch.in.connect(ch.telHP);
      ch.telHP.connect(ch.telLP).connect(ch.telShaper).connect(ch.telWet).connect(ch.out);

      // --- Distorsión ---
      ch.distShaper = T(this._shaper(1, '4x'));
      ch.distTone = T(this._filter('lowpass', 4600, 0.7));
      ch.distWet = T(this._gain(0));
      ch.in.connect(ch.distShaper);
      ch.distShaper.connect(ch.distTone).connect(ch.distWet).connect(ch.out);

      ch.out.connect(this.mixBus);
      return ch;
    }

    _channel(id) {
      let ch = this.channels.get(id);
      if (ch) return ch;
      ch = this._buildChannel(id);
      this.channels.set(id, ch);
      this._updateMixGain();
      const baseFx = (this.perMicFx && this.chFx.get(id)) || this.state || {};
      this._applyChannelFx(ch, baseFx, true);
      return ch;
    }

    _teardownChannel(id) {
      const ch = this.channels.get(id);
      if (!ch) return;
      this.channels.delete(id);
      for (const o of ch.oscs) {
        try { o.stop(); } catch (_) { /* ignorar */ }
        try { o.disconnect(); } catch (_) { /* ignorar */ }
      }
      for (const n of ch.all) {
        try { n.disconnect(); } catch (_) { /* ignorar */ }
      }
      this._updateMixGain();
    }

    /** Ganancia de mezcla: 1/√n para que n voces no saturen la cadena. */
    _updateMixGain() {
      if (!this.mixBus) return;
      const n = Math.max(1, this.channels.size);
      const target = 1 / Math.sqrt(n);
      try {
        this.mixBus.gain.setTargetAtTime(target, this.ctx.currentTime, 0.03);
      } catch (_) {
        try { this.mixBus.gain.value = target; } catch (__) { /* ignorar */ }
      }
    }

    // -----------------------------------------------------------------------
    // Reverb: IR cacheada por tamaño (se regenera con un pequeño debounce)
    // -----------------------------------------------------------------------
    _applyIr(ch, size) {
      const s = clamp(Math.round(size), 0, 100);
      ch.irSize = s;
      let cached = this.irs.get(s);
      if (!cached) {
        cached = makeImpulse(this.ctx, s);
        this.irs.set(s, cached);
        if (this.irs.size > 8) {
          const firstKey = this.irs.keys().next().value;
          if (firstKey !== s) this.irs.delete(firstKey);
        }
      }
      ch.convolver.buffer = cached;
    }

    _scheduleIr(ch, size) {
      const s = clamp(Math.round(size), 0, 100);
      if (s === ch.irSize && !ch.irTimer) return;
      clearTimeout(ch.irTimer);
      ch.irTimer = setTimeout(() => {
        ch.irTimer = null;
        if (this.ctx.state === 'closed') return;
        this._applyIr(ch, ch.pendingIr !== undefined ? ch.pendingIr : s);
      }, 110);
      ch.pendingIr = s;
    }

    _setCurve(ch, kind, drive) {
      if (ch.lastCurve[kind] !== null && Math.abs(ch.lastCurve[kind] - drive) < 0.01) return;
      ch.lastCurve[kind] = drive;
      const shaper = kind === 'meg' ? ch.megShaper : kind === 'tel' ? ch.telShaper : ch.distShaper;
      shaper.curve = tanhCurve(drive);
    }

    _send(node, message) {
      try { node.port.postMessage(message); } catch (_) { /* nodo cerrado */ }
    }

    // -----------------------------------------------------------------------
    // Sincronización de estado
    // -----------------------------------------------------------------------
    syncState(state, immediate) {
      const now = this.ctx.currentTime;
      const tc = immediate ? 0.004 : 0.035;
      const st = state || {};
      const ramp = (param, value) => param.setTargetAtTime(value, now, tc);

      this.state = st;

      // Niveles compartidos (entrada, salida y silencio local)
      ramp(this.inputGain.gain, clamp(st.inputGain, 0, 200) / 100);
      ramp(this.outGain.gain, clamp(st.outputVolume, 0, 100) / 100 * 0.92);
      ramp(this.muteGain.gain, this.localMuted ? 0 : 1);

      // En modo global, el mismo efecto se aplica a todos los micrófonos.
      if (!this.perMicFx) {
        for (const ch of this.channels.values()) this._applyChannelFx(ch, st, immediate);
      }
    }

    /** Estado de efectos de un micrófono ("cada micrófono elige su modo"). */
    setChannelFx(id, fx) {
      if (!fx || typeof fx !== 'object') return;
      this.chFx.set(id, fx);
      const ch = this.channels.get(id);
      if (ch) this._applyChannelFx(ch, fx, false);
    }

    channelFx(id) {
      const ch = this.channels.get(id);
      const fx = ch ? ch.fx : this.chFx.get(id);
      return fx ? { effect: fx.effect, intensity: fx.intensity } : null;
    }

    setPerMicFx(on) {
      const next = Boolean(on);
      if (next === this.perMicFx) return;
      this.perMicFx = next;
      if (!next) {
        // Vuelta al efecto global: todos los micrófonos comparten el estado.
        this.chFx.clear();
        for (const ch of this.channels.values()) this._applyChannelFx(ch, this.state || {}, false);
      }
    }

    /** Aplica el estado de efectos a la tira de un micrófono. */
    _applyChannelFx(ch, stRaw, immediate) {
      const now = this.ctx.currentTime;
      const tc = immediate ? 0.004 : 0.035;
      const st = stRaw || {};
      const ramp = (param, value) => param.setTargetAtTime(value, now, tc);

      const effect = String(st.effect || 'original');
      const intensity = clamp(st.intensity, 0, 100);
      const i = intensity / 100;

      // Overrides por modo (los combos usan parámetros fijos o prestados)
      let irSize;          // tamaño de sala forzado (estadio / lofi)
      let echoMs = null;   // tiempo de eco forzado
      let echoFb = null;   // realimentación forzada
      let chorusRate = null;
      let telDrive = null;

      // Objetivos de mezcla (dry / wet) por efecto
      const g = {
        dry: 0, autotune: 0, reverb: 0, echo: 0, robot: 0,
        pitch: 0, chorus: 0, megaphone: 0, telephone: 0, distortion: 0,
      };
      let autoOn = false;
      let pitchOn = false;
      let autoStrength = 0.7;
      let autoSpeed = 0;

      switch (effect) {
        case 'autotune':
          g.autotune = 1;
          autoOn = true;
          autoStrength = clamp(i, 0, 1);
          break;

        case 'trap': {
          // Trap: corrección dura y inmediata (retune rápido) + "grinta"
          // ligera de saturación. La intensidad controla la dureza.
          g.dry = 1 - 0.10 * i;
          g.autotune = 1;
          autoOn = true;
          autoStrength = 0.82 + 0.18 * i;
          autoSpeed = clamp(st.trapSpeed === undefined ? 14 : st.trapSpeed, 6, 60);
          g.distortion = 0.16 * i;
          this._setCurve(ch, 'dist', 1.2 + 6 * i);
          break;
        }

        case 'reverb':
          g.dry = 1;
          g.reverb = i * 0.78;
          break;

        case 'echo':
          g.dry = 1;
          g.echo = i * 0.66;
          echoMs = clamp(st.echoTime, 80, 650);
          echoFb = Math.min(0.86, clamp(st.echoFeedback, 0, 75) / 100 * 0.92);
          break;

        case 'estadio': {
          // Estadio: sala enorme + eco de estadio fijo, todo por intensidad.
          g.dry = 1;
          g.reverb = 0.55 * i;
          g.echo = 0.26 * i;
          irSize = 82;
          echoMs = 340;
          echoFb = 0.34;
          break;
        }

        case 'robot': {
          g.dry = 1 - i;
          g.robot = i * 1.32;
          ramp(ch.robotOsc.frequency, clamp(st.robotRate, 20, 90));
          break;
        }

        case 'chipmunk': {
          g.dry = 1 - i;
          // El worklet de tono entrega algo menos de nivel: compensamos (+3 dB).
          g.pitch = i * 1.42;
          pitchOn = true;
          const stn = Math.round(clamp(st.chipmunkPitch, 3, 12));
          if (ch.lastSemitone !== stn) {
            ch.lastSemitone = stn;
            this._send(ch.pitch, { type: 'semitone', value: stn });
          }
          break;
        }

        case 'monster': {
          g.dry = 1 - i;
          g.pitch = i * 1.42;
          pitchOn = true;
          const stn = Math.round(clamp(st.monsterPitch, -12, -3));
          if (ch.lastSemitone !== stn) {
            ch.lastSemitone = stn;
            this._send(ch.pitch, { type: 'semitone', value: stn });
          }
          break;
        }

        case 'octavas': {
          // Octavas: voz al natural + una sombra grave una octava abajo.
          g.dry = 1 - 0.10 * i;
          g.pitch = 0.70 * i;
          pitchOn = true;
          if (ch.lastSemitone !== -12) {
            ch.lastSemitone = -12;
            this._send(ch.pitch, { type: 'semitone', value: -12 });
          }
          break;
        }

        case 'chorus': {
          g.dry = 1 - 0.12 * i;
          g.chorus = i * 0.86;
          chorusRate = clamp(st.chorusRate, 0.15, 1.5);
          break;
        }

        case 'megaphone': {
          const drive = 1.5 + 14 * Math.pow(i, 1.3);
          this._setCurve(ch, 'meg', drive);
          ramp(ch.megBP.frequency, 1400 + 620 * i);
          ramp(ch.megBP.Q, 0.55 + 0.35 * i);
          // El paso banda del megáfono resta mucho nivel: compensamos.
          g.megaphone = 1.95 / Math.pow(drive, 0.36);
          break;
        }

        case 'telephone': {
          const drive = 1.2 + 8 * i;
          this._setCurve(ch, 'tel', drive);
          ramp(ch.telHP.frequency, 320 + 170 * i);
          ramp(ch.telLP.frequency, 3000 - 520 * i);
          ramp(ch.telHP.Q, 0.9 + 0.5 * i);
          ramp(ch.telLP.Q, 0.9 + 0.5 * i);
          g.telephone = 0.95 / Math.pow(drive, 0.3);
          break;
        }

        case 'lofi': {
          // Lo-fi: cinta cálida (banda suave + saturación leve), "wow" lento
          // y un poquito de sala.
          g.dry = 1 - 0.22 * i;
          g.telephone = 0.52 * i;
          g.chorus = 0.30 * i;
          g.reverb = 0.15 * i;
          telDrive = 1.7 + 2.4 * i;
          chorusRate = 0.28;
          irSize = 38;
          break;
        }

        case 'distortion': {
          const drive = 0.6 + 24 * Math.pow(i, 1.6);
          this._setCurve(ch, 'dist', drive);
          g.distortion = 0.72 / Math.pow(drive, 0.42);
          break;
        }

        case 'original':
        default:
          g.dry = 1;
          break;
      }

      ramp(ch.dry.gain, g.dry);
      ramp(ch.autoGain.gain, g.autotune);
      ramp(ch.reverbWet.gain, g.reverb);
      ramp(ch.echoWet.gain, g.echo);
      ramp(ch.robotWet.gain, g.robot);
      ramp(ch.pitchGain.gain, g.pitch);
      ramp(ch.chorusWet.gain, g.chorus);
      ramp(ch.megWet.gain, g.megaphone);
      ramp(ch.telWet.gain, g.telephone);
      ramp(ch.distWet.gain, g.distortion);

      // Lo-fi usa la rama de teléfono con su propia saturación cálida
      if (effect === 'lofi') this._setCurve(ch, 'tel', telDrive);

      // Eco
      const ms = echoMs !== null ? echoMs : clamp(st.echoTime, 80, 650);
      const fb = echoFb !== null ? echoFb : Math.min(0.86, clamp(st.echoFeedback, 0, 75) / 100 * 0.92);
      ramp(ch.echoDelay.delayTime, ms / 1000);
      ramp(ch.echoFeedback.gain, fb);

      // Coro
      const crate = chorusRate !== null ? chorusRate : clamp(st.chorusRate, 0.15, 1.5);
      ch.chorusVoices.forEach((v) => ramp(v.lfo.frequency, crate));

      // Reverb: la respuesta al impulso solo se genera si hace falta
      if (g.reverb > 0) {
        const size = clamp(Math.round(irSize === undefined ? st.reverbSize : irSize), 0, 100);
        if (ch.irSize < 0) this._applyIr(ch, size);
        else this._scheduleIr(ch, size);
      }

      // Autotune: escala, fuerza, velocidad de retune (trap) y activación
      const key = Math.round(clamp(st.autotuneKey, 0, 11)) % 12;
      const scale = st.autotuneScale === 'minor' ? 'minor' : 'major';
      if (key !== ch.lastKey || scale !== ch.lastScale) {
        ch.lastKey = key;
        ch.lastScale = scale;
        this._send(ch.auto, { type: 'scale', key, scale });
      }
      this._send(ch.auto, { type: 'strength', value: autoStrength });
      if (autoSpeed !== ch.lastSpeed) {
        ch.lastSpeed = autoSpeed;
        this._send(ch.auto, { type: 'speed', value: autoSpeed });
      }
      if (autoOn !== ch.autoEnabled) {
        ch.autoEnabled = autoOn;
        this._send(ch.auto, { type: 'enabled', value: autoOn });
      }

      // Pitch: activación (el semitono ya se envió antes de activar)
      if (pitchOn !== ch.pitchEnabled) {
        ch.pitchEnabled = pitchOn;
        this._send(ch.pitch, { type: 'enabled', value: pitchOn });
      }

      ch.fx = st;
    }

    // -----------------------------------------------------------------------
    // Reproducción del PCM remoto (un colchón adaptativo por micrófono)
    // -----------------------------------------------------------------------
    _newBufState() {
      return {
        nextTime: 0,
        packetCount: 0,
        lastArrival: 0,
        lastDur: 0,
        arrivalJitter: 0,   // jitter EWMA de llegada (s)
        boost: 0,           // colchón extra acumulado por underruns (s)
        underruns: 0,       // contador de paquetes recolocados
        dropped: 0,         // contador de bloques descartados por ráfaga
        lastUnderrunAt: performance.now() / 1000,
        lastLead: 0,        // diagnóstico: colchón real del último paquete
        lastRate: 1,        // diagnóstico: velocidad aplicada al último paquete
        nodes: new Set(),   // BufferSourceNodes programados de este micrófono
      };
    }

    _buf(id) {
      let b = this.buffers.get(id);
      if (!b) {
        b = this._newBufState();
        this.buffers.set(id, b);
      }
      return b;
    }

    /** Primer buffer (diagnóstico y compatibilidad); si no hay, uno temporal. */
    _primary() {
      const first = this.buffers.values().next();
      if (!first.done) return first.value;
      if (!this._tmp) this._tmp = this._newBufState();
      return this._tmp;
    }

    // Compatibilidad con diagnósticos/pruebas: exponen el micrófono principal.
    get nextTime() { return this._primary().nextTime; }
    get packetCount() { return this._primary().packetCount; }
    get lastArrival() { return this._primary().lastArrival; }
    get lastDur() { return this._primary().lastDur; }
    get arrivalJitter() { return this._primary().arrivalJitter; }
    get boost() { return this._primary().boost; }
    get underruns() { return this._primary().underruns; }
    get dropped() { return this._primary().dropped; }
    get lastUnderrunAt() { return this._primary().lastUnderrunAt; }
    get lastLead() { return this._primary().lastLead; }
    get lastRate() { return this._primary().lastRate; }

    /** IDs de los micrófonos con buffer activo (modo "varios micros"). */
    get sourceIds() { return Array.from(this.buffers.keys()); }

    /** Diagnóstico por micrófono (para pruebas y depuración). */
    micStats() {
      const now = this.ctx ? this.ctx.currentTime : 0;
      const out = [];
      for (const [id, b] of this.buffers) {
        out.push({
          id,
          packets: b.packetCount,
          underruns: b.underruns,
          dropped: b.dropped,
          leadMs: +((b.nextTime - now) * 1000).toFixed(1),
          rate: +b.lastRate.toFixed(4),
        });
      }
      return out;
    }

    /** Colchón objetivo (s) según el jitter medido y los underruns. */
    _leadTargetOf(b) {
      return Math.min(MAX_TARGET, MIN_LEAD + this.smoothBonus + b.arrivalJitter * JITTER_GAIN + b.boost);
    }

    /**
     * Modo suave: al sonar música de YouTube, el video compite por el Wi-Fi
     * y la CPU; un colchón algo mayor absorbe la contienda sin cortes
     * audibles. Al detener la música vuelve a la latencia mínima.
     */
    setSmoothMode(on) {
      this.smoothBonus = on ? SMOOTH_BONUS : 0;
      // No hace falta forzar nada: el control de velocidad drena o rellena
      // la diferencia suavemente con los siguientes paquetes.
    }

    _leadTarget() {
      return this._leadTargetOf(this._primary());
    }

    _resetJitterBuffer() {
      this.flushSources();
      this.buffers.clear();
      for (const id of Array.from(this.channels.keys())) this._teardownChannel(id);
      this._updateMixGain();
    }

    startStream() {
      this._resetJitterBuffer();
      this.streamRunning = true;
    }

    stopStream() {
      this.streamRunning = false;
      this._resetJitterBuffer();
    }

    flushSources() {
      for (const src of this.sources) {
        try { src.onended = null; } catch (_) { /* ignorar */ }
        try { src.stop(); } catch (_) { /* ignorar */ }
        try { src.disconnect(); } catch (_) { /* ignorar */ }
      }
      this.sources.clear();
      for (const b of this.buffers.values()) b.nodes.clear();
    }

    /** Detiene el audio de un solo micrófono (los demás siguen). */
    flushSource(id) {
      const b = this.buffers.get(id);
      if (!b) return;
      for (const src of b.nodes) {
        try { src.onended = null; } catch (_) { /* ignorar */ }
        try { src.stop(); } catch (_) { /* ignorar */ }
        try { src.disconnect(); } catch (_) { /* ignorar */ }
        this.sources.delete(src);
      }
      b.nodes.clear();
    }

    /**
     * Reinicia solo el colchón de un micrófono (conserva su cadena de
     * efectos): se usa al cambiar entre audio directo (WebRTC) y el relé
     * WebSocket, para empezar el nuevo camino sin audio viejo encolado.
     */
    resetSourceBuffer(id) {
      const b = this.buffers.get(id);
      if (!b) return;
      this.flushSource(id);
      b.nextTime = 0;
      b.lastArrival = 0;
      b.lastDur = 0;
      b.arrivalJitter = 0;
      b.boost = 0;
      b.lastUnderrunAt = performance.now() / 1000;
      b.lastLead = 0;
      b.lastRate = 1;
    }

    /** Olvida por completo a un micrófono (se salió de la mezcla). */
    removeSource(id) {
      this.flushSource(id);
      this.buffers.delete(id);
      this._teardownChannel(id);
      this._updateMixGain();
    }

    setLocalMuted(muted) {
      this.localMuted = Boolean(muted);
      const now = this.ctx.currentTime;
      this.muteGain.gain.setTargetAtTime(this.localMuted ? 0 : 1, now, 0.015);
    }

    /**
     * Encola un bloque PCM. Acepta (arrayBuffer) o (id, arrayBuffer): en el
     * modo "varios micros" cada celular tiene su propio colchón adaptativo y
     * su propia cadena de efectos, y todas las voces se mezclan en mixBus.
     */
    enqueuePcm(a, b) {
      if (!this.streamRunning) return;
      const id = b === undefined ? 0 : a;
      const arrayBuffer = b === undefined ? a : b;
      const ctx = this.ctx;
      if (ctx.state !== 'running') return;

      let samples;
      try {
        samples = arrayBuffer instanceof Int16Array ? arrayBuffer : new Int16Array(arrayBuffer);
      } catch (_) {
        return;
      }
      const n = samples.length;
      if (!n) return;

      const buf = this._buf(id);
      const channel = this._channel(id);
      let fadeN = 0; // micro-fundido de entrada (2 ms) al recolocar, para no dar clic

      // --- Colchón adaptativo de baja latencia (por micrófono) ---
      const now = ctx.currentTime;
      const arrival = performance.now() / 1000;
      const dur = n / SAMPLE_RATE;

      // Medimos solo el retardo (llegar tarde); adelantarse es una ráfaga y
      // se gestiona descartando bloques, no subiendo el colchón.
      if (buf.lastArrival > 0) {
        const gap = arrival - buf.lastArrival;
        if (gap >= LONG_GAP) {
          // Pausa (red cortada, pestaña oculta): descartar lo programado de
          // este micrófono y empezar de cero cuanto antes, sin arrastrar
          // audio atrasado. Los demás micrófonos siguen intactos.
          this.flushSource(id);
          buf.nextTime = 0;
          buf.packetCount = 0;
          buf.arrivalJitter = 0;
          buf.boost = 0;
          buf.lastUnderrunAt = arrival;
        } else {
          if (gap >= 0 && Math.abs(buf.lastDur - dur) < 1e-6) {
            const lateDev = Math.max(0, Math.min(JITTER_CLAMP, gap - dur));
            buf.arrivalJitter += (lateDev - buf.arrivalJitter) * JITTER_ALPHA;
          }
          // Tras un periodo estable, el colchón extra por underruns se reduce
          // poco a poco para volver a la latencia mínima.
          if (buf.boost > 0 && arrival - buf.lastUnderrunAt > BOOST_HOLD) {
            buf.boost = Math.max(0, buf.boost - BOOST_DECAY * Math.min(gap, 0.1));
          }
        }
      }
      buf.lastArrival = arrival;
      buf.lastDur = dur;
      buf.packetCount++;

      let target = this._leadTargetOf(buf);
      let rate = 1;

      if (buf.nextTime === 0) {
        // Primer paquete: arranca directamente con el colchón mínimo.
        buf.nextTime = now + target;
        fadeN = Math.min(n, 48);
      } else if (buf.nextTime > now + MAX_LEAD) {
        // Demasiado audio encolado (caso extremo): descartar lo programado
        // y reiniciar el buffer para no acumular latencia.
        this.flushSource(id);
        buf.nextTime = now + target;
        fadeN = Math.min(n, 48);
      } else if (buf.nextTime < now + LOW_WATER) {
        // El paquete llegó tarde o el buffer se vació: ampliar un poco el
        // colchón para los próximos paquetes y recolocar este sin solaparlo.
        buf.boost = Math.min(MAX_BOOST, buf.boost + BOOST_STEP);
        buf.underruns++;
        buf.lastUnderrunAt = arrival;
        target = this._leadTargetOf(buf);
        buf.nextTime = now + target;
        fadeN = Math.min(n, 48);
      } else if (buf.nextTime - now > target + DROP_SLACK + (buf.boost > 0 ? STRESS_SLACK : 0)) {
        // Ráfaga/backlog: ya hay suficiente audio encolado. Con red estable
        // se descarta apenas pasar el margen; bajo estrés (boost activo) se
        // admite un colchón mayor para absorber la ráfaga sin saltos y se
        // drena luego con aceleración suave.
        buf.dropped++;
        return;
      } else {
        // Control fino del colchón (compensa deriva de relojes y ráfagas
        // pequeñas): si sobra colchón aceleramos como máximo un 3 %; si
        // falta, frenamos como máximo un 2,5 %. Dentro de la banda muerta
        // no se toca el tono.
        const ahead = buf.nextTime - now;
        const upper = target + RATE_DEADBAND;
        const lower = Math.max(LOW_WATER + 0.002, target - RATE_DEADBAND);
        if (ahead > upper) {
          // Si el colchón quedó muy grande (estrés pasado), se drena un poco
          // más rápido (hasta +5 %) para volver a la latencia mínima.
          const maxSpeed = ahead > 0.08 ? 0.05 : MAX_SPEEDUP;
          rate = 1 + Math.min(maxSpeed, (ahead - upper) / RATE_TAU);
        } else if (ahead < lower) {
          rate = 1 - Math.min(MAX_SLOWDOWN, (lower - ahead) / RATE_TAU);
        }
      }

      const buffer = ctx.createBuffer(1, n, SAMPLE_RATE);
      const data = buffer.getChannelData(0);
      if (fadeN > 0) {
        // Rampa de 2 ms en puntos discontinuos (arranque/recolocación tras
        // un corte): enmascara el clic sin afectar la latencia.
        for (let k = 0; k < fadeN; k++) data[k] = (samples[k] / 32768) * (k / fadeN);
        for (let k = fadeN; k < n; k++) data[k] = samples[k] / 32768;
      } else {
        for (let k = 0; k < n; k++) data[k] = samples[k] / 32768;
      }

      const src = ctx.createBufferSource();
      src.buffer = buffer;
      if (rate !== 1) {
        try { src.playbackRate.value = rate; } catch (_) { /* ignorar */ }
      }
      src.connect(channel.in);

      const when = buf.nextTime;
      buf.nextTime += dur / rate;
      buf.lastLead = when - now;
      buf.lastRate = rate;
      this.sources.add(src);
      buf.nodes.add(src);
      src.onended = () => {
        this.sources.delete(src);
        buf.nodes.delete(src);
        try { src.disconnect(); } catch (_) { /* ignorar */ }
      };
      try {
        src.start(when);
      } catch (_) {
        this.sources.delete(src);
        buf.nodes.delete(src);
      }
    }

    get activeSources() {
      return this.sources.size;
    }
  }

  // -------------------------------------------------------------------------
  // Fábrica: debe llamarse desde un gesto del usuario (para reanudar el audio)
  // -------------------------------------------------------------------------
  async function create(initialState) {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) throw new Error('Este navegador no tiene AudioContext.');

    let ctx;
    try {
      ctx = new Ctor({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
    } catch (_) {
      ctx = new Ctor();
    }
    // Intentar reanudar de inmediato, aún dentro del gesto del usuario.
    try { ctx.resume().catch(() => {}); } catch (_) { /* ignorar */ }

    if (!ctx.audioWorklet || typeof window.AudioWorkletNode !== 'function') {
      try { ctx.close(); } catch (_) { /* ignorar */ }
      throw new Error('Este navegador no soporta AudioWorklet. Actualiza Chrome, Edge, Safari o Firefox.');
    }

    try {
      await ctx.audioWorklet.addModule('/worklets/voz-fx.js?v=3');
    } catch (err) {
      try { ctx.close(); } catch (_) { /* ignorar */ }
      throw new Error('No se pudieron cargar los efectos de voz. Recarga la página e inténtalo de nuevo.');
    }

    const engine = new HostAudioEngine(ctx, initialState);
    // No bloquear la creación si el navegador deja resume() pendiente: se
    // reintenta en el siguiente gesto (pointerdown / keydown) y en initAudio.
    if (ctx.state !== 'running') {
      await Promise.race([
        Promise.resolve(ctx.resume()).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 350)),
      ]);
    }
    return engine;
  }

  window.VozHostAudio = { create, SAMPLE_RATE, MIN_LEAD };
})();
