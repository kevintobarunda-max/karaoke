'use strict';
/**
 * Pruebas offline de los AudioWorklets (no necesitan navegador).
 * Ejecutar:  node tools/test-worklets.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WORKLETS = path.join(__dirname, '..', 'public', 'worklets');

function loadWorklet(file, sr = 48000) {
  const messages = [];
  class FakePort {
    constructor() { this.onmessage = null; }
    postMessage(data, transfer) { messages.push(data); }
  }
  class BaseProcessor {
    constructor() {
      this.port = new FakePort();
      this.sr = sr;
    }
  }
  const registered = {};
  const sandbox = {
    sampleRate: sr,
    currentTime: 0,
    Math, Float32Array, Int16Array, Uint8Array, Number, Array, Object, JSON, console,
    AudioWorkletProcessor: BaseProcessor,
    registerProcessor: (name, cls) => { registered[name] = cls; },
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(WORKLETS, file), 'utf8'), sandbox, { filename: file });
  return { registered, messages };
}

function makeSine(freq, sr, seconds, amp = 0.5, phase = 0) {
  const n = Math.round(sr * seconds);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin(2 * Math.PI * freq * (i / sr) + phase);
  return out;
}

/** Procesa la señal en bloques de 128 muestras y devuelve la salida. */
function runWorklet(inst, input, blockSize = 128) {
  const out = new Float32Array(input.length);
  for (let off = 0; off < input.length; off += blockSize) {
    const n = Math.min(blockSize, input.length - off);
    const inBlock = new Float32Array(n);
    for (let i = 0; i < n; i++) inBlock[i] = input[off + i];
    const outBlock = new Float32Array(n);
    inst.process([[inBlock]], [[outBlock]]);
    for (let i = 0; i < n; i++) out[off + i] = outBlock[i];
  }
  return out;
}

function estimateFreq(signal, sr, start = 0, end = null) {
  const a = Math.floor(start * sr);
  const b = Math.floor((end == null ? signal.length / sr : end) * sr);
  // Cruces por cero con interpolación lineal
  let first = -1, last = -1, count = 0;
  for (let i = a + 1; i < b; i++) {
    if (signal[i - 1] <= 0 && signal[i] > 0) {
      const t = i - 1 + (-signal[i - 1]) / (signal[i] - signal[i - 1]);
      if (first < 0) first = t;
      last = t;
      count++;
    }
  }
  if (count < 2) return 0;
  return ((count - 1) * sr) / (last - first);
}

function rms(signal, sr, start, end) {
  const a = Math.floor(start * sr), b = Math.floor(end * sr);
  let s = 0;
  for (let i = a; i < b; i++) s += signal[i] * signal[i];
  return Math.sqrt(s / Math.max(1, b - a));
}

let failed = 0;
function check(label, cond, detail = '') {
  console.log(`${cond ? '✅' : '❌'} ${label}${detail ? ' — ' + detail : ''}`);
  if (!cond) failed++;
}

// ---- 1. Captura / remuestreo ------------------------------------------------
{
  const { registered, messages } = loadWorklet('capture.js', 48000);
  const cap = new registered['voz-capture']({ processorOptions: { targetRate: 24000, chunk: 1024 } });
  const input = makeSine(440, 48000, 1.0, 0.5);
  runWorklet(cap, input, 128);
  let pcm = [];
  for (const m of messages) {
    if (m.type === 'pcm') pcm.push(...new Int16Array(m.buffer));
  }
  const expected = 24000;
  check('capture: cantidad de muestras ~24 kHz', Math.abs(pcm.length - expected) < 1200, `${pcm.length} muestras`);
  const sig = Float32Array.from(pcm, (v) => v / 32768);
  const f = estimateFreq(sig, 24000, 0.2, 0.9);
  check('capture: frecuencia preservada (~440 Hz)', Math.abs(f - 440) < 3, `${f.toFixed(2)} Hz`);
  check('capture: amplitud razonable', rms(sig, 24000, 0.2, 0.9) > 0.3, `rms=${rms(sig, 24000, 0.2, 0.9).toFixed(3)}`);
}

// ---- 1b. Captura de baja latencia (bloques de 128 muestras = 1 cuantum) ----
{
  const { registered, messages } = loadWorklet('capture.js', 24000);
  const cap = new registered['voz-capture']({ processorOptions: { targetRate: 24000, chunk: 128 } });
  runWorklet(cap, makeSine(440, 24000, 0.5, 0.5), 128);
  const pcmMsgs = messages.filter((m) => m.type === 'pcm');
  const sizesOk = pcmMsgs.every((m) => m.frames === 128 && new Int16Array(m.buffer).length === 128);
  // 0,5 s a 24 kHz = 12 000 muestras = 93 bloques completos de 128 (5,33 ms).
  check('capture: bloques de 128 muestras (5,3 ms)', pcmMsgs.length >= 92 && pcmMsgs.length <= 94 && sizesOk, `${pcmMsgs.length} bloques en 0,5 s`);
}

// ---- 2. Pitch shifter -------------------------------------------------------
{
  const { registered } = loadWorklet('voz-fx.js', 48000);
  const Pitch = registered['voz-pitch'];
  const ps = new Pitch();
  ps.port.onmessage({ data: { type: 'semitone', value: 12 } });
  ps.port.onmessage({ data: { type: 'enabled', value: true } });
  const input = makeSine(220, 48000, 1.6, 0.4);
  const out = runWorklet(ps, input);
  const f = estimateFreq(out, 48000, 0.6, 1.5);
  check('pitchshift: +12 st (220 → 440 Hz)', Math.abs(f - 440) < 12, `${f.toFixed(2)} Hz`);
  const level = rms(out, 48000, 0.6, 1.5);
  check('pitchshift: nivel estable', level > 0.2 && level < 0.6, `rms=${level.toFixed(3)}`);

  const ps2 = new Pitch();
  ps2.port.onmessage({ data: { type: 'semitone', value: -7 } });
  ps2.port.onmessage({ data: { type: 'enabled', value: true } });
  const out2 = runWorklet(ps2, input);
  const f2 = estimateFreq(out2, 48000, 0.7, 1.5);
  const expected = 220 * Math.pow(2, -7 / 12);
  check('pitchshift: -7 st (220 → 146.8 Hz)', Math.abs(f2 - expected) < 5, `${f2.toFixed(2)} Hz (esperado ${expected.toFixed(2)})`);

  // Passthrough al desactivar
  ps.port.onmessage({ data: { type: 'enabled', value: false } });
  const outOff = runWorklet(ps, makeSine(330, 48000, 0.4, 0.3));
  check('pitchshift: passthrough exacto al desactivar', Math.abs(estimateFreq(outOff, 48000, 0.1, 0.35) - 330) < 2);
}

// ---- 3. Autotune -------------------------------------------------------------
{
  const { registered } = loadWorklet('voz-fx.js', 48000);
  const Auto = registered['voz-autotune'];
  const Pitch = registered['voz-pitch'];
  const at = new Auto();
  at.port.onmessage({ data: { type: 'scale', key: 0, scale: 'major' } });
  at.port.onmessage({ data: { type: 'strength', value: 1 } });
  at.port.onmessage({ data: { type: 'enabled', value: true } });

  const input = makeSine(452, 48000, 2.2, 0.5); // A4 + 47 cents → debería ir a 440
  const out = runWorklet(at, input);
  const f = estimateFreq(out, 48000, 1.0, 2.1);
  check('autotune: 452 Hz (La desafinado) → ~440 Hz en Do mayor', Math.abs(f - 440) < 6, `${f.toFixed(2)} Hz`);
  const level = rms(out, 48000, 1.0, 2.1);
  check('autotune: nivel estable', level > 0.2 && level < 0.7, `rms=${level.toFixed(3)}`);

  // Nota fuera de escala: G#4 (415.3) → en Do mayor debería ir a La (440) o Sol (392)
  const at2 = new Auto();
  at2.port.onmessage({ data: { type: 'scale', key: 0, scale: 'major' } });
  at2.port.onmessage({ data: { type: 'strength', value: 1 } });
  at2.port.onmessage({ data: { type: 'enabled', value: true } });
  const input2 = makeSine(421, 48000, 2.2, 0.5); // Sol#4 + 23 cents → más cerca de La (440) que de Sol (392)
  const out2 = runWorklet(at2, input2);
  const f2 = estimateFreq(out2, 48000, 1.2, 2.1);
  const ok2 = Math.abs(f2 - 440) < 8;
  check('autotune: Sol# desafinado se corrige a La (Do mayor)', ok2, `${f2.toFixed(2)} Hz`);

  // Fuerza 0 → no debe cambiar el tono
  const at3 = new Auto();
  at3.port.onmessage({ data: { type: 'strength', value: 0 } });
  at3.port.onmessage({ data: { type: 'enabled', value: true } });
  const out3 = runWorklet(at3, makeSine(452, 48000, 1.2, 0.5));
  const f3 = estimateFreq(out3, 48000, 0.6, 1.15);
  check('autotune: fuerza 0 conserva el tono', Math.abs(f3 - 452) < 8, `${f3.toFixed(2)} Hz`);

  // Escala menor: C menor incluye Eb (311.1); Eb4 + 40 cents → 311.1
  const at4 = new Auto();
  at4.port.onmessage({ data: { type: 'scale', key: 0, scale: 'minor' } });
  at4.port.onmessage({ data: { type: 'strength', value: 1 } });
  at4.port.onmessage({ data: { type: 'enabled', value: true } });
  const out4 = runWorklet(at4, makeSine(318.5, 48000, 2.2, 0.5));
  const f4 = estimateFreq(out4, 48000, 1.2, 2.1);
  check('autotune: Do menor acepta Mi♭', Math.abs(f4 - 311.13) < 8, `${f4.toFixed(2)} Hz`);

  // Retune rápido (trap): con speed 8 ms la corrección sigue siendo exacta
  const at5 = new Auto();
  at5.port.onmessage({ data: { type: 'scale', key: 0, scale: 'major' } });
  at5.port.onmessage({ data: { type: 'strength', value: 1 } });
  at5.port.onmessage({ data: { type: 'speed', value: 8 } });
  at5.port.onmessage({ data: { type: 'enabled', value: true } });
  const out5 = runWorklet(at5, makeSine(452, 48000, 2.2, 0.5));
  const f5 = estimateFreq(out5, 48000, 1.0, 2.1);
  check('autotune: retune rápido (trap 8 ms) corrige a ~440 Hz', Math.abs(f5 - 440) < 8, `${f5.toFixed(2)} Hz`);
}

// ---- 4. Captura a 48 kHz: paso directo y remuestreo de alta calidad --------
{
  // 48 kHz -> 48 kHz: sin remuestreo, muestra a muestra.
  const { registered, messages } = loadWorklet('capture.js', 48000);
  const cap = new registered['voz-capture']({ processorOptions: { targetRate: 48000, chunk: 256 } });
  const input = makeSine(1000, 48000, 0.25, 0.5);
  runWorklet(cap, input, 128);
  const pcm = [];
  for (const m of messages) if (m.type === 'pcm') pcm.push(...new Int16Array(m.buffer));
  const outBlocks = messages.filter((m) => m.type === 'pcm');
  let exact = outBlocks.length > 0;
  const flat = Float32Array.from(pcm, (v) => v / 32768);
  // Comparar contra la cuantización directa de la entrada (primeras 12000 muestras).
  for (let i = 0; i < pcm.length; i++) {
    const x = input[i];
    const q = x < 0 ? Math.trunc(x * 0x8000) : Math.trunc(x * 0x7fff);
    if (pcm[i] !== q) { exact = false; break; }
  }
  check('capture 48k: paso directo sin remuestreo', exact && pcm.length >= 11000, `${pcm.length} muestras`);
  const f48 = estimateFreq(flat, 48000, 0.03, 0.2);
  check('capture 48k: frecuencia preservada (1 kHz)', Math.abs(f48 - 1000) < 1.5, `${f48.toFixed(2)} Hz`);
  check('capture 48k: bloques de 256 muestras (5,33 ms)', outBlocks.every((m) => m.frames === 256 && new Int16Array(m.buffer).length === 256), `${outBlocks.length} bloques`);

  // 44,1 kHz -> 48 kHz: remuestreo sinc con ventana Blackman.
  const r = loadWorklet('capture.js', 44100);
  const cap44 = new r.registered['voz-capture']({ processorOptions: { targetRate: 48000, chunk: 256 } });
  runWorklet(cap44, makeSine(1000, 44100, 1.0, 0.5), 128);
  const pcm44 = [];
  for (const m of r.messages) if (m.type === 'pcm') pcm44.push(...new Int16Array(m.buffer));
  const sig44 = Float32Array.from(pcm44, (v) => v / 32768);
  const f44 = estimateFreq(sig44, 48000, 0.1, 0.85);
  const rms44 = rms(sig44, 48000, 0.1, 0.85);
  check('capture 44,1→48k: cantidad de muestras ~48 kHz', Math.abs(sig44.length - 48000) < 600, `${sig44.length} muestras`);
  check('capture 44,1→48k: frecuencia preservada (1 kHz)', Math.abs(f44 - 1000) < 1.5, `${f44.toFixed(2)} Hz`);
  check('capture 44,1→48k: amplitud preservada', Math.abs(rms44 - 0.3535) < 0.02, `rms=${rms44.toFixed(4)}`);
}

// ---- 5. Reproductor en vivo: paso directo y continuidad bajo jitter --------
{
  const { registered } = loadWorklet('player.js', 48000);
  const Player = registered['voz-player'];

  // 5a) Paso directo bit a bit (misma frecuencia, sin jitter).
  {
    const proc = new Player({ processorOptions: { inputRate: 48000, targetMs: 10 } });
    const sine = makeSine(440, 48000, 0.5, 0.5);
    const blocks = [];
    for (let off = 0; off + 256 <= sine.length; off += 256) {
      const i16 = new Int16Array(256);
      for (let i = 0; i < 256; i++) {
        const x = sine[off + i];
        i16[i] = x < 0 ? x * 0x8000 : x * 0x7fff;
      }
      blocks.push(i16);
    }
    const quanta = blocks.length * 2 + 8;
    const out = new Float32Array(quanta * 128);
    let bi = 0;
    for (let q = 0; q < quanta; q++) {
      if (q % 2 === 0 && bi < blocks.length) {
        proc.port.onmessage({ data: { type: 'pcm', pcm: blocks[bi] } });
        bi++;
      }
      const ob = new Float32Array(128);
      proc.process([], [[ob]]);
      out.set(ob, q * 128);
    }
    // Los dos primeros cuantos son silencio de espera (el segundo bloque llega
    // en el cuantum 2); a partir de out[256] sale la entrada con un fundido de
    // 2 ms (96 muestras) y luego bit a bit igual.
    let maxErr = 0;
    const total = blocks.length * 256;
    for (let k = 100; k < total - 2048; k++) {
      const expected = blocks[Math.floor(k / 256)][k % 256] / 32768;
      const got = out[256 + k];
      const e = Math.abs(got - expected);
      if (e > maxErr) maxErr = e;
    }
    const f = estimateFreq(out, 48000, 0.08, 0.45);
    const level = rms(out, 48000, 0.08, 0.45);
    check('player: paso directo bit a bit (Original transparente)', maxErr < 1e-6, `error máx=${maxErr.toExponential(2)}`);
    check('player: frecuencia intacta (440 Hz)', Math.abs(f - 440) < 0.5, `${f.toFixed(2)} Hz`);
    check('player: nivel intacto', Math.abs(level - 0.3535) < 0.015, `rms=${level.toFixed(4)}`);
  }

  // 5b) Llegada con jitter (±2 ms y ráfagas de +6 ms): sin cortes ni clics.
  {
    const proc = new Player({ processorOptions: { inputRate: 48000, targetMs: 12 } });
    proc.port.onmessage({ data: { type: 'target', seconds: 0.012 } });
    const blocks = [];
    const N = 375; // 2 s
    const full = makeSine(220, 48000, 2.1, 0.4);
    for (let b = 0; b < N; b++) {
      const i16 = new Int16Array(256);
      for (let i = 0; i < 256; i++) i16[i] = full[b * 256 + i] * 32767;
      blocks.push(i16);
    }
    const dur = 256 / 48000;
    const times = [];
    let t = 0;
    for (let b = 0; b < N; b++) {
      // Jitter determinista: ±2 ms alternando, con un pico de +6 ms cada 90 bloques.
      let j = (b % 2 ? 0.002 : -0.002);
      if (b % 90 === 45) j = 0.006;
      if (b === 45 || b === 135 || b === 225 || b === 315) j = 0.006;
      let at = b * dur + j;
      if (b > 0 && at <= times[b - 1]) at = times[b - 1] + 0.0002;
      times.push(at);
    }
    const out = new Float32Array(420 * 128);
    let bi = 0;
    for (let q = 0; q < 420; q++) {
      const now = q * 128 / 48000;
      while (bi < N && times[bi] <= now + 1e-9) {
        proc.port.onmessage({ data: { type: 'pcm', pcm: blocks[bi] } });
        bi++;
      }
      const ob = new Float32Array(128);
      proc.process([], [[ob]]);
      out.set(ob, q * 128);
    }
    let first = -1;
    for (let i = 0; i < out.length; i++) if (Math.abs(out[i]) > 0.002) { first = i; break; }
    let maxJump = 0;
    for (let i = first + 1; i < out.length; i++) {
      const d = Math.abs(out[i] - out[i - 1]);
      if (d > maxJump) maxJump = d;
    }
    const f = estimateFreq(out, 48000, 0.2, 1.7);
    // Un corte o salto de bloque produciría un escalón > 0.15; la senoide de
    // 220 Hz a amplitud 0,4 tiene pendiente máxima ~0,0115 por muestra.
    const stats = [...proc.port.postMessage ? [] : []];
    check('player: sin cortes ni clics con jitter (±2 ms, picos +6 ms)', maxJump < 0.03, `salto máx=${maxJump.toFixed(4)}`);
    check('player: frecuencia estable con jitter (220 Hz)', Math.abs(f - 220) < 1.5, `${f.toFixed(2)} Hz`);
  }
}

console.log(failed === 0 ? '\nTodas las pruebas pasaron.' : `\n${failed} prueba(s) fallaron.`);
process.exit(failed === 0 ? 0 : 1);
