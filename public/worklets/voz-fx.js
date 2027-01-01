/**
 * VozTV · Motor de efectos de tono (AudioWorklet)
 * ------------------------------------------------------------------
 * Un solo módulo registra dos procesadores:
 *
 *   · voz-pitch     → cambia el tono en semitonos (ardilla / monstruo).
 *   · voz-autotune  → detecta la nota (YIN) y la corrige a una escala.
 *
 * Ambos usan un pitch shifter de vocoder de fases (STFT 512, salto 128)
 * con estiramiento temporal y remuestreo combinados, para conservar la
 * duración y lograr un tono estable (sin el "warble" del pitch shifter
 * granular básico). El retardo de síntesis es el mínimo necesario para el
 * tono pedido (~25–30 ms), pensado para monitoreo en vivo sin desfase.
 */
const VFX_TAU = Math.PI * 2;

class VozPVBase extends AudioWorkletProcessor {
  constructor() {
    super();

    // --- Parámetros del vocoder de fases ---
    // Ventanas de 512 muestras (~21 ms a 24 kHz) con solape del 75 %: la mitad
    // que antes, para recortar el retardo casi a la mitad sin perder calidad.
    this.N = 512;
    this.HALF = 256;
    this.HA = 128;                  // salto de análisis (75 % de solape)
    this.TWO_PI_OVER_N = VFX_TAU / this.N;

    // Tablas de FFT
    this.cosT = new Float32Array(this.N / 2);
    this.sinT = new Float32Array(this.N / 2);
    for (let k = 0; k < this.N / 2; k++) {
      const a = VFX_TAU * k / this.N;
      this.cosT[k] = Math.cos(a);
      this.sinT[k] = Math.sin(a);
    }

    // Ventana Hann periódica
    this.win = new Float32Array(this.N);
    for (let n = 0; n < this.N; n++) {
      this.win[n] = 0.5 - 0.5 * Math.cos(VFX_TAU * n / this.N);
    }

    this.omega = new Float32Array(this.HALF + 1);
    for (let k = 0; k <= this.HALF; k++) this.omega[k] = VFX_TAU * k / this.N;

    // Buffers de trabajo
    this.re = new Float32Array(this.N);
    this.im = new Float32Array(this.N);
    this.mag = new Float32Array(this.HALF + 1);
    this.phase = new Float32Array(this.HALF + 1);
    this.lastPhase = new Float32Array(this.HALF + 1);
    this.sumPhase = new Float32Array(this.HALF + 1);

    // Historial de entrada (últimas N muestras)
    this.inBuf = new Float32Array(this.N);
    this.inMask = this.N - 1;

    // Buffer estirado (dominio del tiempo, con solape normalizado)
    this.S_SIZE = 1 << 15;          // 32768 muestras (~0,68 s a 48 kHz)
    this.S_MASK = this.S_SIZE - 1;
    this.sBuf = new Float32Array(this.S_SIZE);
    this.sNorm = new Float32Array(this.S_SIZE);

    // Retardo inicial de síntesis: la síntesis debe escribir cada cuadro antes
    // de que el lector lo necesite. Para un ratio r (velocidad del lector)
    // basta D >= r·N; añadimos un salto de margen. delayFor() lo recalcula
    // según el tono: cuanto menor el ratio (más grave), menor es el retardo
    // inicial, de modo que el retardo percibido D/r queda en ~N+HÁ/r.
    this.D = this.delayFor(1);

    this.enabled = false;
    this.targetRatio = 1;
    this.ratio = 1;
    this.ratioSmooth = 1 - Math.exp(-1 / (0.03 * sampleRate));
    this.frames = 0;
  }

  /** Retardo de síntesis mínimo (muestras) para un ratio de lectura dado. */
  delayFor(ratio) {
    return Math.ceil(Math.max(0.1, ratio) * this.N) + this.HA;
  }

  resetEngine() {
    this.inPos = 0;
    this.inCount = 0;
    this.synthPos = this.D;
    this.readPos = 0;
    this.firstFrame = true;
    this.sBuf.fill(0);
    this.sNorm.fill(0);
    this.clearedTo = 0;
    this.lastPhase.fill(0);
    this.sumPhase.fill(0);
    this.frames = 0;
  }

  // FFT radix-2 en sitio. inverse=false → e^{-i}, inverse=true → e^{+i}/N.
  _fft(re, im, inverse) {
    const N = this.N;
    const cosT = this.cosT;
    const sinT = this.sinT;

    for (let i = 1, j = 0; i < N; i++) {
      let bit = N >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }

    const sign = inverse ? 1 : -1;
    for (let len = 2; len <= N; len <<= 1) {
      const half = len >> 1;
      const step = N / len;
      for (let i = 0; i < N; i += len) {
        let idx = 0;
        for (let k = 0; k < half; k++, idx += step) {
          const wr = cosT[idx];
          const wi = sign * sinT[idx];
          const a = i + k;
          const b = a + half;
          const xr = re[b];
          const xi = im[b];
          const tr = xr * wr - xi * wi;
          const ti = xr * wi + xi * wr;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }

    if (inverse) {
      const inv = 1 / N;
      for (let i = 0; i < N; i++) {
        re[i] *= inv;
        im[i] *= inv;
      }
    }
  }

  /**
   * Procesa un cuadro de análisis: ventana → FFT → propagación de fase →
   * IFFT → solape-adición en el buffer estirado.
   */
  onFrame() {
    const N = this.N;
    const HALF = this.HALF;
    const HA = this.HA;
    const re = this.re;
    const im = this.im;
    const win = this.win;
    const inBuf = this.inBuf;
    const inMask = this.inMask;
    const mag = this.mag;
    const phase = this.phase;
    const lastPhase = this.lastPhase;
    const sumPhase = this.sumPhase;
    const omega = this.omega;

    // Últimas N muestras en orden cronológico
    const start = this.inPos - N;
    for (let i = 0; i < N; i++) {
      re[i] = inBuf[(start + i) & inMask] * win[i];
      im[i] = 0;
    }

    this._fft(re, im, false);

    for (let k = 0; k <= HALF; k++) {
      const rr = re[k];
      const ii = im[k];
      mag[k] = Math.sqrt(rr * rr + ii * ii);
      phase[k] = Math.atan2(ii, rr);
    }

    const r = this.ratio;
    const Hs = r * HA;

    if (this.firstFrame) {
      // El primer cuadro conserva su fase original.
      for (let k = 0; k <= HALF; k++) {
        lastPhase[k] = phase[k];
        sumPhase[k] = phase[k];
      }
      re[0] = mag[0] * Math.cos(phase[0]);
      im[0] = 0;
      re[HALF] = mag[HALF] * Math.cos(phase[HALF]);
      im[HALF] = 0;
      for (let k = 1; k < HALF; k++) {
        const a = phase[k];
        const m = mag[k];
        const c = m * Math.cos(a);
        const s = m * Math.sin(a);
        re[k] = c; im[k] = s;
        re[N - k] = c; im[N - k] = -s;
      }
    } else {
      // Propagación de fase del vocoder:
      // fase_salida += ω·Hs + r·wrap(Δfase_análisis − ω·Ha)
      re[0] = mag[0] * Math.cos(phase[0]);
      im[0] = 0;
      re[HALF] = mag[HALF] * Math.cos(phase[HALF]);
      im[HALF] = 0;
      lastPhase[0] = phase[0];
      lastPhase[HALF] = phase[HALF];
      sumPhase[0] = phase[0];
      sumPhase[HALF] = phase[HALF];

      for (let k = 1; k < HALF; k++) {
        let d = phase[k] - lastPhase[k] - omega[k] * HA;
        d -= VFX_TAU * Math.round(d / VFX_TAU);
        let psi = sumPhase[k] + omega[k] * Hs + r * d;
        // Mantener la fase acotada para no perder precisión en Float32.
        psi -= VFX_TAU * Math.round(psi / VFX_TAU);
        sumPhase[k] = psi;
        lastPhase[k] = phase[k];

        const m = mag[k];
        const c = m * Math.cos(psi);
        const s = m * Math.sin(psi);
        re[k] = c; im[k] = s;
        re[N - k] = c; im[N - k] = -s;
      }
    }

    this._fft(re, im, true);

    // Solape-adición en posición fraccionaria synthPos.
    // La ventana de análisis actúa también como normalizador (sin ventana
    // de síntesis extra), lo que da reconstrucción exacta cuando r = 1.
    const startF = this.synthPos;
    const st = Math.floor(startF);
    const frac = startF - st;
    const oneMinus = 1 - frac;
    const sBuf = this.sBuf;
    const sNorm = this.sNorm;
    const mask = this.S_MASK;

    // Limpiar la zona nueva del buffer circular antes de solapar, para no
    // sumar sobre datos viejos de la vuelta anterior.
    const endExclusive = st + N + 1;
    for (let a = this.clearedTo; a < endExclusive; a++) {
      const idx = a & mask;
      sBuf[idx] = 0;
      sNorm[idx] = 0;
    }
    this.clearedTo = endExclusive;

    for (let n = 0; n < N; n++) {
      const y = re[n];
      const i0 = (st + n) & mask;
      const i1 = (i0 + 1) & mask;
      sBuf[i0] += y * oneMinus;
      sBuf[i1] += y * frac;
      const w = win[n];
      sNorm[i0] += w * oneMinus;
      sNorm[i1] += w * frac;
    }

    this.synthPos = startF + Hs;
    this.firstFrame = false;
    this.frames += 1;
  }

  /** Procesa una muestra de entrada y devuelve una de salida. */
  pvSample(x) {
    if (!this.enabled) return x;

    this.ratio += (this.targetRatio - this.ratio) * this.ratioSmooth;

    this.inBuf[this.inPos] = x;
    this.inPos = (this.inPos + 1) & this.inMask;
    this.inCount += 1;

    if (this.inCount >= this.N && ((this.inCount - this.N) % this.HA) === 0) {
      this.onFrame();
    }

    const u = this.readPos;
    const i0 = Math.floor(u);
    const f = u - i0;
    const a0 = i0 & this.S_MASK;
    const a1 = (i0 + 1) & this.S_MASK;
    const n0 = this.sNorm[a0];
    const n1 = this.sNorm[a1];
    const norm = n0 + (n1 - n0) * f;
    let y = 0;
    if (norm > 1e-4) {
      const b0 = this.sBuf[a0];
      const b1 = this.sBuf[a1];
      y = (b0 + (b1 - b0) * f) / norm;
    }
    this.readPos = u + this.ratio;
    return y;
  }

  /** Activa o desactiva el efecto (passthrough limpio al desactivar). */
  setEnabled(on) {
    if (on && !this.enabled) {
      this.enabled = true;
      this.resetEngine();
    } else if (!on) {
      this.enabled = false;
    }
  }
}

// ===========================================================================
// 1) Pitch shifter por semitonos
// ===========================================================================
class VozPitchShifter extends VozPVBase {
  constructor() {
    super();
    this.ratioSmooth = 1 - Math.exp(-1 / (0.028 * sampleRate));
    this.resetEngine();
    this.port.onmessage = (event) => this.onMessage(event.data || {});
  }

  onMessage(msg) {
    switch (msg.type) {
      case 'semitone': {
        const st = Math.max(-12, Math.min(12, Number(msg.value) || 0));
        this.targetRatio = Math.pow(2, st / 12);
        if (this.enabled) this.fitDelayToRatio();
        break;
      }
      case 'enabled': {
        const on = Boolean(msg.value);
        if (on && !this.enabled) {
          this.ratio = this.targetRatio;
          this.D = this.delayFor(this.ratio);
          this.setEnabled(true);
        } else if (!on) {
          this.setEnabled(false);
        }
        break;
      }
      case 'reset':
        this.ratio = this.targetRatio;
        this.resetEngine();
        break;
      case 'debug':
        this.port.postMessage({
          type: 'debug', id: msg.id, enabled: this.enabled, ratio: this.ratio,
          targetRatio: this.targetRatio, frames: this.frames, sampleRate,
          readPos: this.readPos, synthPos: this.synthPos,
        });
        break;
      default:
        break;
    }
  }

  /**
   * Ajusta el retardo cuando cambia el tono con el efecto ya activo:
   *  · Si el nuevo ratio necesita más retardo, adelantamos la síntesis
   *    (pequeño hueco de silencio, sin clic ni reiniciar el lector).
   *  · Si necesita bastante menos, reiniciamos el motor con el nuevo D para
   *    no arrastrar latencia de más; si la diferencia es pequeña, se conserva.
   */
  fitDelayToRatio() {
    const need = this.delayFor(this.targetRatio);
    if (need > this.D) {
      this.synthPos += need - this.D;
      this.D = need;
    } else if (need < this.D - 2 * this.HA) {
      this.D = need;
      this.ratio = this.targetRatio;
      this.resetEngine();
    }
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const inCh = input && input[0] ? input[0] : null;
    const outCh = output[0];
    const len = outCh.length;
    for (let i = 0; i < len; i++) {
      outCh[i] = this.pvSample(inCh ? inCh[i] : 0);
    }
    for (let c = 1; c < output.length; c++) output[c].set(outCh);
    return true;
  }
}

// ===========================================================================
// 2) Autotune (YIN + vocoder de fases)
// ===========================================================================
const VAT_SCALES = {
  // semitonos de la escala mayor natural y menor natural respecto a la tónica
  major: [1, 0, 1, 0, 1, 1, 0, 1, 0, 1, 0, 1],
  minor: [1, 0, 1, 1, 0, 1, 0, 1, 1, 0, 1, 0],
};

class VozAutotune extends VozPVBase {
  constructor() {
    super();

    this.strength = 0.7;
    this.speedMs = 0;      // retune forzado en ms (trap); 0 = automático por fuerza
    this.key = 0;
    this.scaleName = 'major';
    this.allowed = new Uint8Array(12);
    // La corrección de afinación siempre está a menos de un semitono de la
    // nota cantada (la escala mayor/menor tiene huecos de 1–2 semitonos), así
    // que el ratio nunca sale de ~[0.94, 1.06]. Con 1.07 de margen, el
    // retardo de síntesis se queda en ~28 ms en vez de 96 ms.
    this.maxRatio = 1.07;
    this.D = this.delayFor(this.maxRatio);

    // Analizador YIN sobre señal diezmada (~12 kHz)
    this.decFactor = Math.max(1, Math.round(sampleRate / 12000));
    this.analysisRate = sampleRate / this.decFactor;
    this.W = 512; // ~43 ms de ventana
    this.minLag = Math.max(2, Math.floor(this.analysisRate / 1000)); // 1000 Hz
    this.maxLag = Math.ceil(this.analysisRate / 70);                  // 70 Hz
    this.L = this.W + this.maxLag;
    this.hist = new Float32Array(this.L);
    this.diff = new Float32Array(this.maxLag + 1);
    this.cmndf = new Float32Array(this.maxLag + 1);
    this.ANALYSIS_HOP = 512; // muestras de entrada entre análisis (~10,7 ms)

    this.updateSmoothing();
    this.setScale(0, 'major');
    this.resetEngine();
    this.port.onmessage = (event) => this.onMessage(event.data || {});
  }

  setScale(key, scaleName) {
    this.key = ((Math.round(Number(key) || 0) % 12) + 12) % 12;
    this.scaleName = scaleName === 'minor' ? 'minor' : 'major';
    const base = VAT_SCALES[this.scaleName];
    for (let pc = 0; pc < 12; pc++) {
      // pc pertenece a la escala si (pc - tónica) está en la escala base
      this.allowed[pc] = base[(pc - this.key + 12) % 12];
    }
  }

  updateSmoothing() {
    // Más fuerza → seguimiento más rápido (más "autotune").
    // 'speed' (ms) fija el tiempo de retune directamente: con 6–14 ms se
    // consigue el "hard tune" de trap (las notas saltan de escalón en escalón).
    const tau = this.speedMs > 0 ? this.speedMs / 1000 : 0.014 + 0.055 * (1 - this.strength);
    this.ratioSmooth = 1 - Math.exp(-1 / (tau * sampleRate));
  }

  resetEngine() {
    super.resetEngine();
    this.anSamples = 0;
    this.histCount = 0;
    this.hist.fill(0);
    this.decSum = 0;
    this.decCount = 0;
    this.lastVoicedRatio = 1;
    this.sinceVoiced = 1e9;
    this.voiced = false;
    this.lastFreq = 0;
    this.lastMidi = 0;
    this.lastTargetMidi = 0;
    this.analysisFrames = 0;
    this.voicedFrames = 0;
  }

  onMessage(msg) {
    switch (msg.type) {
      case 'enabled': {
        const on = Boolean(msg.value);
        if (on && !this.enabled) {
          this.ratio = 1;
          this.targetRatio = 1;
          this.setEnabled(true);
        } else if (!on) {
          this.setEnabled(false);
        }
        break;
      }
      case 'strength': {
        this.strength = Math.max(0, Math.min(1, Number(msg.value) || 0));
        this.updateSmoothing();
        break;
      }
      case 'speed': {
        this.speedMs = Math.max(0, Math.min(200, Number(msg.value) || 0));
        this.updateSmoothing();
        break;
      }
      case 'scale':
        this.setScale(msg.key, msg.scale);
        break;
      case 'reset':
        this.resetEngine();
        break;
      case 'debug':
        this.port.postMessage({
          type: 'debug', id: msg.id, enabled: this.enabled, voiced: this.voiced,
          freq: this.lastFreq, midi: this.lastMidi, targetMidi: this.lastTargetMidi,
          ratio: this.ratio, targetRatio: this.targetRatio, frames: this.frames,
          analysisFrames: this.analysisFrames, voicedFrames: this.voicedFrames,
          allowed: Array.from(this.allowed), sampleRate, analysisRate: this.analysisRate,
        });
        break;
      default:
        break;
    }
  }

  quantize(midi) {
    const center = Math.round(midi);
    let best = center;
    let bestDist = Infinity;
    for (let n = center - 7; n <= center + 7; n++) {
      const pc = ((n % 12) + 12) % 12;
      if (!this.allowed[pc]) continue;
      const dist = Math.abs(n - midi);
      if (dist < bestDist) {
        bestDist = dist;
        best = n;
        if (dist < 1e-9) break;
      }
    }
    return best;
  }

  analyze() {
    const hist = this.hist;
    const W = this.W;
    const maxLag = this.maxLag;
    const minLag = this.minLag;
    const d = this.diff;
    const cm = this.cmndf;

    this.analysisFrames += 1;

    let energy = 0;
    for (let i = 0; i < W; i++) energy += hist[i] * hist[i];
    const rms = Math.sqrt(energy / W);
    if (rms < 0.006) {
      this.voiced = false;
      this.targetRatio = this.sinceVoiced < 0.12 * sampleRate ? this.lastVoicedRatio : 1;
      return;
    }

    for (let tau = 1; tau <= maxLag; tau++) {
      let sum = 0;
      for (let i = 0; i < W; i++) {
        const delta = hist[i] - hist[i + tau];
        sum += delta * delta;
      }
      d[tau] = sum;
    }

    let running = 0;
    cm[0] = 1;
    for (let tau = 1; tau <= maxLag; tau++) {
      running += d[tau];
      cm[tau] = running > 0 ? (d[tau] * tau) / running : 1;
    }

    let tauEst = -1;
    const threshold = 0.14;
    for (let tau = minLag; tau <= maxLag; tau++) {
      if (cm[tau] < threshold) {
        while (tau + 1 <= maxLag && cm[tau + 1] < cm[tau]) tau += 1;
        tauEst = tau;
        break;
      }
    }
    if (tauEst < 0) {
      let best = minLag;
      for (let tau = minLag + 1; tau <= maxLag; tau++) {
        if (cm[tau] < cm[best]) best = tau;
      }
      if (cm[best] < 0.32) tauEst = best;
    }
    if (tauEst < 0) {
      this.voiced = false;
      this.targetRatio = this.sinceVoiced < 0.12 * sampleRate ? this.lastVoicedRatio : 1;
      return;
    }

    let tau = tauEst;
    if (tauEst > minLag && tauEst < maxLag) {
      const s0 = d[tauEst - 1];
      const s1 = d[tauEst];
      const s2 = d[tauEst + 1];
      const denom = 2 * (2 * s1 - s0 - s2);
      if (Math.abs(denom) > 1e-12) {
        let shift = (s2 - s0) / denom;
        if (shift > 0.5) shift = 0.5;
        else if (shift < -0.5) shift = -0.5;
        tau = tauEst + shift;
      }
    }

    const f0 = this.analysisRate / tau;
    if (!(f0 >= 70 && f0 <= 1000)) {
      this.voiced = false;
      this.targetRatio = this.sinceVoiced < 0.12 * sampleRate ? this.lastVoicedRatio : 1;
      return;
    }

    const midi = 69 + 12 * Math.log2(f0 / 440);
    const targetMidi = this.quantize(midi);
    let ratio = Math.pow(2, ((targetMidi - midi) * this.strength) / 12);
    if (ratio > this.maxRatio) ratio = this.maxRatio;
    else if (ratio < 1 / this.maxRatio) ratio = 1 / this.maxRatio;

    this.targetRatio = ratio;
    this.lastVoicedRatio = ratio;
    this.lastFreq = f0;
    this.lastMidi = midi;
    this.lastTargetMidi = targetMidi;
    this.voiced = true;
    this.voicedFrames += 1;
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const inCh = input && input[0] ? input[0] : null;
    const outCh = output[0];
    const len = outCh.length;

    const hist = this.hist;
    const L = this.L;
    const decFactor = this.decFactor;

    for (let i = 0; i < len; i++) {
      const x = inCh ? inCh[i] : 0;

      if (this.enabled) {
        this.sinceVoiced += 1;

        // Diezmado por promedio de bloque + historial
        this.decSum += x;
        this.decCount += 1;
        if (this.decCount >= decFactor) {
          hist.copyWithin(0, 1);
          hist[L - 1] = this.decSum / decFactor;
          this.decSum = 0;
          this.decCount = 0;
          if (this.histCount < L) this.histCount += 1;
        }

        this.anSamples += 1;
        if (this.anSamples >= this.ANALYSIS_HOP) {
          this.anSamples = 0;
          if (this.histCount >= L) this.analyze();
        }

        if (this.voiced) this.sinceVoiced = 0;
      }

      outCh[i] = this.pvSample(x);
    }

    for (let c = 1; c < output.length; c++) output[c].set(outCh);
    return true;
  }
}

registerProcessor('voz-pitch', VozPitchShifter);
registerProcessor('voz-autotune', VozAutotune);
