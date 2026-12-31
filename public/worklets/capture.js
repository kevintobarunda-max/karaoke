/**
 * VozTV · Captura de micrófono
 * ------------------------------------------------------------------
 * Toma el audio mono del micrófono, lo convierte a PCM Int16 con
 * frecuencia objetivo 24 000 Hz (remuestreo lineal si hace falta) y lo
 * envía al hilo principal en bloques de 128 muestras (~5,3 ms) para
 * minimizar la latencia.
 */
class VozCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.targetRate = opts.targetRate || 24000;
    this.chunkSize = opts.chunk || 128;
    this.step = sampleRate / this.targetRate;
    this.prev = 0;
    this.time = 0;
    this.nextOut = 0;
    this.hasPrev = false;
    this.out = new Int16Array(this.chunkSize);
    this.outPos = 0;
    this.samplesSent = 0;

    this.port.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === 'reset') {
        this.prev = 0;
        this.time = 0;
        this.nextOut = 0;
        this.hasPrev = false;
        this.outPos = 0;
        this.out = new Int16Array(this.chunkSize);
      }
    };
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

  process(inputs) {
    const input = inputs[0];
    const channel = input && input[0];
    if (!channel) return true;

    const n = channel.length;
    for (let i = 0; i < n; i++) {
      const x = channel[i];

      if (!this.hasPrev) {
        this.hasPrev = true;
        this.prev = x;
        // Primera muestra de salida (t = 0)
        this.emitSample(x);
        this.nextOut += this.step;
        this.time += 1;
        continue;
      }

      while (this.nextOut <= this.time) {
        const frac = this.nextOut - (this.time - 1);
        const y = this.prev + (x - this.prev) * frac;
        this.emitSample(y);
        this.nextOut += this.step;
      }
      this.prev = x;
      this.time += 1;
    }
    return true;
  }
}

registerProcessor('voz-capture', VozCaptureProcessor);
