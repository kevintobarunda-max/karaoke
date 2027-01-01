// Constantes y validación del estado compartido.
// (Misma lógica que server.js; se duplica para que el Worker no dependa de Node.)

export const EFFECTS = [
  'original', 'autotune', 'trap', 'reverb', 'echo', 'estadio', 'robot', 'chipmunk',
  'monster', 'octavas', 'chorus', 'megaphone', 'telephone', 'lofi', 'distortion',
];

export const DEFAULT_STATE = Object.freeze({
  effect: 'original',
  intensity: 70,           // 0..100 · cantidad del efecto activo
  reverbSize: 55,          // 0..100 · tamaño de la sala
  echoTime: 280,           // 80..650 ms
  echoFeedback: 38,        // 0..75 %
  autotuneKey: 0,          // 0 = C ... 11 = B
  autotuneScale: 'major',  // 'major' | 'minor'
  chipmunkPitch: 7,        // 3..12 semitonos
  monsterPitch: -6,        // -12..-3 semitonos
  robotRate: 45,           // 20..90 Hz
  chorusRate: 0.45,        // 0.15..1.5 Hz
  trapSpeed: 14,           // 6..60 ms · velocidad de retune del autotune trap
  inputGain: 100,          // 0..200 % (ganancia del micrófono)
  outputVolume: 85,        // 0..100 % (volumen de la VOZ en la pantalla)
  musicVolume: 80,         // 0..100 % (volumen de la PISTA de YouTube)
  muted: false,
  multiMic: false,         // true = varios celulares cantan a la vez (modo karaoke)
  perMicFx: false,         // true = cada celular elige su propio efecto
});

// Claves que conforman el "modo de voz" de un micrófono (modo perMicFx).
export const FX_KEYS = [
  'effect', 'intensity', 'reverbSize', 'echoTime', 'echoFeedback',
  'autotuneKey', 'autotuneScale', 'chipmunkPitch', 'monsterPitch',
  'robotRate', 'chorusRate', 'trapSpeed',
];

export function fxDefaults(state) {
  const out = {};
  for (const k of FX_KEYS) out[k] = state[k];
  return out;
}

export const NUMERIC_RULES = {
  intensity: [0, 100, 1],
  reverbSize: [0, 100, 1],
  echoTime: [80, 650, 1],
  echoFeedback: [0, 75, 1],
  autotuneKey: [0, 11, 1],
  chipmunkPitch: [3, 12, 1],
  monsterPitch: [-12, -3, 1],
  robotRate: [20, 90, 1],
  chorusRate: [0.15, 1.5, 0.05],
  trapSpeed: [6, 60, 1],
  inputGain: [0, 200, 1],
  outputVolume: [0, 100, 1],
  musicVolume: [0, 100, 1],
};

export function normalizePatch(patch) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;

  if (typeof patch.effect === 'string' && EFFECTS.includes(patch.effect)) {
    out.effect = patch.effect;
  }
  if (patch.autotuneScale === 'major' || patch.autotuneScale === 'minor') {
    out.autotuneScale = patch.autotuneScale;
  }
  if (typeof patch.muted === 'boolean') out.muted = patch.muted;
  if (typeof patch.multiMic === 'boolean') out.multiMic = patch.multiMic;
  if (typeof patch.perMicFx === 'boolean') out.perMicFx = patch.perMicFx;
  for (const [key, [min, max, step]] of Object.entries(NUMERIC_RULES)) {
    if (patch[key] === undefined || patch[key] === null) continue;
    const num = Number(patch[key]);
    if (!Number.isFinite(num)) continue;
    const clamped = Math.min(max, Math.max(min, num));
    const rounded = Math.round(clamped / step) * step;
    out[key] = Number(rounded.toFixed(2));
  }
  return out;
}

export function sanitizeName(value) {
  const raw = String(value || '').replace(/[^\p{L}\p{N} ._\-()]/gu, '').trim().slice(0, 32);
  if (!raw) return 'Celular';
  return raw;
}
