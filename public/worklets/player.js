/**
 * VozTV · Reproductor de PCM en vivo
 * ------------------------------------------------------------------
 * Recibe bloques PCM Int16 del celular en un ring buffer y los reproduce
 * muestra a muestra con remuestreo continuo (Catmull-Rom) hacia la
 * frecuencia del AudioContext. Sustituye la programación de un
 * BufferSourceNode por bloque (que obligaba a saltar playbackRate y
 * descartar bloques, causando voz robótica y cortes).
 *
 *  - El colchón (target) se ajusta con un servo muy lento (±0,3 % como
 *    máximo en régimen normal): corrige la deriva de reloj entre el
 *    celular y la pantalla sin cambiar el tono de forma audible.
 *  - Banda muerta alrededor del objetivo: si el nivel está dentro del
 *    margen, no se remuestrea (paso directo bit a bit cuando las
 *    frecuencias coinciden).
 *  - Si falta audio (underrun) se hace un microfundido de salida y se
 *    amplía el colchón para el siguiente arranque; nunca hay clics.
 *  - Si sobra demasiado (ráfaga extrema) se recorta lo más viejo con
 *    fundido, manteniendo la latencia acotada.
 */
class VozPlayerProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};

    // Ring buffer de 2^17 muestras Float32: 2,73 s a 48 kHz, 5,46 s a 24 kHz.
    this.cap = 1 << 17;
    this.mask = this.cap - 1;
    this.ring = new Float32Array(this.cap);

    this.inputRate = Math.max(8000, Number(opts.inputRate) || 48000);
    this.outRate = sampleRate;
    this.baseTarget = Math.max(0.002, (Number(opts.targetMs) || 10) / 1000);
    this.extra = 0;           // colchón extra acumulado por underruns (s)
    this.maxExtra = 0.12;
    this.deadband = 0.002;    // ±2 ms de promedio sin tocar la velocidad
    this.servoTau = 0.9;      // constante de tiempo del servo (s)
    this.fillTau = 0.8;       // suavizado del nivel medio del ring (s)
    this.maxTrim = 0.003;     // ±0,3 % en régimen normal
    this.maxTrimFast = 0.006; // hasta ±0,6 % si hay más de 60 ms de error
    this.maxTarget = 0.35;    // techo absoluto del colchón (base + extra)

    this.writePos = 0;        // muestras de entrada escritas (monótono)
    this.readPos = 0;         // posición fraccionaria de lectura
    this.playing = false;
    this.fadeTotal = 1;
    this.fadeLeft = 0;
    this.lastOut = 0;
    this.trim = 0;
    this.rate = 1;
    this.stableFrames = 0;
    this.avgFill = 0;         // nivel medio del ring (muestras de entrada)
    this.avgBlock = 256;      // tamaño medio de bloque entrante (muestras)
    this.fadingOut = false;   // fundido de salida suave tras underrun
    this.fadeOutLeft = 0;     // muestras restantes del fundido
    this.fadeOutGain = 1;     // ganancia actual del fundido

    this.frameCount = 0;
    this.lastStatsFrame = -1e9;
    this.underruns = 0;
    this.dropped = 0;
    this.packets = 0;
    this.lastFillMs = 0;
    this.lastTargetMs = this.baseTarget * 1000;

    this.port.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === 'pcm') {
        this._write(msg.pcm);
      } else if (msg.type === 'target') {
        const s = Number(msg.seconds);
        if (Number.isFinite(s)) this.baseTarget = Math.min(0.25, Math.max(0.002, s));
      } else if (msg.type === 'rate') {
        const r = Math.max(8000, Math.min(96000, Number(msg.value) || this.inputRate));
        this.inputRate = r;
        this._reset();
      } else if (msg.type === 'reset') {
        this._reset();
      }
    };
  }

  _reset() {
    this.writePos = 0;
    this.readPos = 0;
    this.playing = false;
    this.fadeLeft = 0;
    this.fadeTotal = 1;
    this.lastOut = 0;
    this.extra = 0;
    this.trim = 0;
    this.rate = 1;
    this.stableFrames = 0;
    this.avgFill = 0;
    this.avgBlock = 256;
    this.fadingOut = false;
    this.fadeOutLeft = 0;
    this.fadeOutGain = 1;
  }

  _write(block) {
    if (!block) return;
    let pcm;
    try {
      pcm = block instanceof Int16Array ? block : new Int16Array(block);
    } catch (_) {
      return;
    }
    const n = pcm.length;
    if (!n) return;
    this.packets++;
    this.avgBlock += (n - this.avgBlock) * 0.05;

    // Si el ring se llenara (no debería: el reproductor recorta antes), se
    // descarta lo más viejo para no bloquear la entrada.
    if (this.writePos - this.readPos + n > this.cap - 8) {
      const skip = this.writePos - this.readPos + n - (this.cap - 8);
      this.readPos = Math.min(this.writePos, this.readPos + skip);
    }

    const ring = this.ring;
    const mask = this.mask;
    let w = this.writePos;
    for (let i = 0; i < n; i++) {
      ring[w & mask] = pcm[i] / 32768;
      w++;
    }
    this.writePos = w;
  }

  _targetSamples() {
    const sec = Math.min(this.maxTarget, this.baseTarget + this.extra);
    return sec * this.inputRate;
  }

  _countDrop(skipSamples) {
    const blockSamples = this.inputRate * (256 / 48000); // ~5,33 ms de audio
    this.dropped += Math.max(1, Math.round(skipSamples / Math.max(1, blockSamples)));
  }

  _stats(force) {
    if (!force && this.frameCount - this.lastStatsFrame < this.outRate * 0.12) return;
    this.lastStatsFrame = this.frameCount;
    const avail = Math.max(0, this.writePos - this.readPos);
    this.lastFillMs = avail / this.inputRate * 1000;
    this.lastTargetMs = this._targetSamples() / this.inputRate * 1000;
    this.port.postMessage({
      type: 'stats',
      playing: this.playing,
      underruns: this.underruns,
      dropped: this.dropped,
      packets: this.packets,
      fillMs: +this.lastFillMs.toFixed(2),
      targetMs: +this.lastTargetMs.toFixed(2),
      baseMs: +(this.baseTarget * 1000).toFixed(2),
      extraMs: +(this.extra * 1000).toFixed(2),
      rate: +this.rate.toFixed(5),
      inputRate: this.inputRate,
      outputRate: this.outRate,
    });
  }

  process(inputs, outputs) {
    const outChannel = outputs[0] && outputs[0][0];
    if (!outChannel) return true;
    const n = outChannel.length;

    // Continuar fundido de salida si estaba activo (cruza cuantums).
    if (this.fadingOut) {
      const fadeOutTotal = Math.max(1, Math.round(this.outRate * 0.01)); // 10 ms
      for (let i = 0; i < n; i++) {
        if (this.fadeOutLeft > 0) {
          outChannel[i] = this.lastOut * this.fadeOutGain;
          this.fadeOutGain = Math.max(0, this.fadeOutGain - 1 / fadeOutTotal);
          this.fadeOutLeft--;
        } else {
          outChannel[i] = 0;
        }
      }
      this.lastOut = outChannel[n - 1];
      if (this.fadeOutLeft === 0) this.fadingOut = false;
      this.frameCount += n;
      this._stats(false);
      return true;
    }

    // Arranque: esperar a tener el colchón objetivo completo.
    if (!this.playing) {
      const avail = this.writePos - this.readPos;
      const targetS = this._targetSamples();
      if (this.writePos >= 4 && avail >= targetS) {
        // Si llegó una ráfaga grande antes de arrancar, saltar lo más viejo
        // para empezar cerca del objetivo (no arrastrar latencia).
        const maxStart = targetS + this.inputRate * 0.03;
        if (avail > maxStart) {
          const skip = avail - targetS;
          this.readPos += skip;
          this._countDrop(skip);
        }
        this.playing = true;
        this.fadeTotal = Math.max(1, Math.round(this.outRate * 0.002)); // 2 ms
        this.fadeLeft = this.fadeTotal;
        this.trim = 0;
        this.rate = 1;
        this.stableFrames = 0;
        // Arrancar el servo ya en el nivel deseado evita un ajuste inicial de
        // velocidad (y mantiene el paso directo bit a bit en Original).
        this.avgFill = targetS;
      } else {
        outChannel.fill(0);
        this.lastOut = 0;
        this.frameCount += n;
        this._stats(false);
        return true;
      }
    }

    // Recorte de emergencia si se acumula demasiado audio (ráfaga enorme o
    // pestaña que estuvo pausada): mantenemos la latencia acotada.
    let avail = this.writePos - this.readPos;
    let targetS = this._targetSamples();
    const hardMax = targetS + this.inputRate * 0.4;
    if (avail > hardMax) {
      const skip = avail - (targetS + this.inputRate * 0.02);
      this.readPos += skip;
      this._countDrop(skip);
      this.fadeTotal = Math.max(1, Math.round(this.outRate * 0.002));
      this.fadeLeft = this.fadeTotal;
      avail = this.writePos - this.readPos;
    }

    // Servo de nivel: usa el nivel MEDIO del ring (el llenado oscila en
    // diente de sierra con cada bloque entrante) para acercarlo al objetivo
    // sin saltos de tono.
    const alphaFill = Math.min(0.25, n / (this.outRate * this.fillTau));
    this.avgFill += (avail - this.avgFill) * alphaFill;
    const desiredAvg = targetS;
    const err = this.avgFill - desiredAvg;
    const dead = this.inputRate * this.deadband;
    let trim = 0;
    if (err > dead) {
      const lim = Math.abs(err) > this.inputRate * 0.06 ? this.maxTrimFast : this.maxTrim;
      trim = Math.min(lim, (err - dead) / (this.inputRate * this.servoTau));
    } else if (err < -dead) {
      trim = -Math.min(this.maxTrim, (-err - dead) / (this.inputRate * this.servoTau));
    }
    this.trim = trim;
    this.rate = 1 + trim;

    const baseStep = this.inputRate / this.outRate;
    const step = baseStep * (1 + trim);
    const ring = this.ring;
    const mask = this.mask;

    for (let i = 0; i < n; i++) {
      // Para la interpolación cúbica hacen falta hasta readPos + 2.
      if (this.readPos + 3 > this.writePos) {
        // Underrun: iniciar fundido de salida suave que cruza cuantums (10 ms).
      const prev = i > 0 ? outChannel[i - 1] : this.lastOut;
      // Fundir lo que queda del cuantum actual.
      const fadeOutTotal = Math.max(1, Math.round(this.outRate * 0.01)); // 10 ms
      let gain = 1;
      for (let k = i; k < n; k++) {
        outChannel[k] = prev * gain;
        gain = Math.max(0, gain - 1 / fadeOutTotal);
      }
      this.lastOut = outChannel[n - 1];
      this.playing = false;
      this.fadeLeft = 0;
      this.underruns++;
      this.extra = Math.min(this.maxExtra, this.extra + 0.012);
      this.stableFrames = 0;
      this.readPos = this.writePos;
      this.trim = 0;
      this.rate = 1;
      // Estado para continuar el fundido en los siguientes cuantums.
      this.fadingOut = true;
      this.fadeOutLeft = fadeOutTotal - (n - i);
      this.fadeOutGain = gain;
      this.frameCount += n;
      this._stats(true);
      return true;
      }

      const p = Math.floor(this.readPos);
      const frac = this.readPos - p;
      const i0 = p > 0 ? (p - 1) & mask : 0;
      const i1 = p & mask;
      const i2 = (p + 1) & mask;
      const i3 = (p + 2) & mask;
      const y0 = ring[i0];
      const y1 = ring[i1];
      const y2 = ring[i2];
      const y3 = ring[i3];
      // Catmull-Rom: en frac = 0 devuelve exactamente y1.
      let v = y1 + 0.5 * frac * (
        (y2 - y0) + frac * (
          (2 * y0 - 5 * y1 + 4 * y2 - y3) + frac * (3 * (y1 - y2) + y3 - y0)
        )
      );
      if (this.fadeLeft > 0) {
        v *= 1 - this.fadeLeft / this.fadeTotal;
        this.fadeLeft--;
      }
      outChannel[i] = v;
      this.readPos += step;
    }

    this.lastOut = outChannel[n - 1];
    this.stableFrames += n;
    if (this.extra > 0 && this.stableFrames > this.outRate * 2) {
      this.extra = Math.max(0, this.extra - 0.004 * (n / this.outRate));
    }
    this.frameCount += n;
    this._stats(false);
    return true;
  }
}

registerProcessor('voz-player', VozPlayerProcessor);
