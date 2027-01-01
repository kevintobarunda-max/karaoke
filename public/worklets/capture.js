/**
 * VozTV · Captura de micrófono
 * ------------------------------------------------------------------
 * Toma el audio mono del micrófono y lo convierte a PCM Int16 a 48 kHz.
 *  - Si el AudioContext ya corre a 48 kHz (lo habitual), la conversión es
 *    directa, sin remuestreo: fidelidad completa y cero latencia añadida.
 *  - Si el dispositivo usa otra frecuencia (44,1 kHz, 96 kHz…), remuestrea
 *    con un filtro sinc(window Blackman) de 16 derivaciones, causal y de
 *    fase continua, para no perder agudos ni meter aliasing.
 *  - Entrega bloques de 256 muestras (~5,3 ms) al hilo principal.
 */
class VozCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.targetRate = Math.max(8000, Number(opts.targetRate) || 48000);
    this.chunkSize = Math.max(16, Math.round(Number(opts.chunk) || 256));
    this.step = sampleRate / this.targetRate;
    this.direct = Math.abs(this.step - 1) < 1e-9;

    this.out = new Int16Array(this.chunkSize);
    this.outPos = 0;
    this.samplesSent = 0;

    // Remuestreador sinc con ventana Blackman (solo si hace falta).
    this.HALF = 8;
    this.hist = new Float32Array(64);
    this.histMask = 63;
    this.time = 0;       // muestras de entrada recibidas desde reset
    this.nextOut = 0;    // centro fraccionario de la próxima salida
    this.fc = Math.min(1, 1 / this.step); // corte relativo al Nyquist de entrada

    this.port.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === 'reset') this._reset();
    };
  }

  _reset() {
    this.outPos = 0;
    this.out = new Int16Array(this.chunkSize);
    this.hist.fill(0);
    this.time = 0;
    this.nextOut = 0;
  }

  emitSample(sample) {
    let s = sample;
    if (!(s === s)) s = 0; // NaN
    if (s > 1) s = 1;
    else if (s < -1) s = -1;
    this.out[this.outPos++] = s < 0 ? s * 0x8000 : s * 0x7fff;
    if (this.outPos >= this.chunkSize) {
      const buffer = this.out.buffer;
      this.port.postMessage({ type: 'pcm', buffer, frames: this.chunkSize }, [buffer]);
      this.out = new Int16Array(this.chunkSize);
      this.outPos = 0;
      this.samplesSent += this.chunkSize;
    }
  }

  pushResampled(x) {
    const idx = this.time;
    this.hist[idx & this.histMask] = x;
    const HALF = this.HALF;
    const fc = this.fc;

    while (this.nextOut + HALF <= idx) {
      const center = this.nextOut;
      const base = Math.floor(center);
      let sum = 0;
      let wsum = 0;
      for (let k = base - HALF + 1; k <= base + HALF; k++) {
        const d = k - center;
        const ad = Math.abs(d);
        if (ad >= HALF) continue;
        // sinc(fc*d) * fc
        const xarg = fc * d;
        let sinc;
        if (Math.abs(xarg) < 1e-9) {
          sinc = 1;
        } else {
          const px = Math.PI * xarg;
          sinc = Math.sin(px) / px;
        }
        const u = d / HALF;
        const win = 0.42 + 0.5 * Math.cos(Math.PI * u) + 0.08 * Math.cos(2 * Math.PI * u);
        const w = fc * sinc * win;
        if (w === 0) continue;
        const sample = k < 0 ? 0 : this.hist[k & this.histMask];
        sum += sample * w;
        wsum += w;
      }
      this.emitSample(wsum > 1e-9 ? sum / wsum : 0);
      this.nextOut += this.step;
    }
    this.time = idx + 1;
  }

  process(inputs) {
    const input = inputs[0];
    const channel = input && input[0];
    if (!channel) return true;

    const n = channel.length;
    if (this.direct) {
      for (let i = 0; i < n; i++) this.emitSample(channel[i]);
    } else {
      for (let i = 0; i < n; i++) this.pushResampled(channel[i]);
    }
    return true;
  }
}

registerProcessor('voz-capture', VozCaptureProcessor);
