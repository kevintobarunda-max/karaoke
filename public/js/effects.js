/* VozTV · Metadatos compartidos de efectos (pantalla + control remoto) */
(function () {
  'use strict';

  const EFFECTS = [
    {
      id: 'original', name: 'Original', emoji: '🎤',
      tagline: 'Tu voz natural',
      desc: 'Tu voz sale tal cual, sin filtros ni efectos. Ideal para cantar limpio o conversar.',
      c1: '#1ee3ff', c2: '#4f7cff', accent: '#63e6ff', intensityLabel: 'Intensidad',
    },
    {
      id: 'autotune', name: 'Autotune', emoji: '✨',
      tagline: 'Afinación perfecta',
      desc: 'Corrige cada nota a la escala y tonalidad que elijas. Canta y suena afinado.',
      c1: '#ffd166', c2: '#ff8a3d', accent: '#ffd166', intensityLabel: 'Fuerza de afinación',
    },
    {
      id: 'trap', name: 'Trap', emoji: '💎',
      tagline: 'Afinación dura',
      desc: 'Autotune rápido y pesado al estilo trap: notas clavaditas con carácter metálico y un pelo de saturación. Ajusta la velocidad de retune.',
      c1: '#c084fc', c2: '#7c3aed', accent: '#d8b4fe', intensityLabel: 'Dureza',
    },
    {
      id: 'reverb', name: 'Reverb', emoji: '🌌',
      tagline: 'Cámara y estadio',
      desc: 'Tu voz se abre en el espacio con una cola luminosa, como en un gran escenario.',
      c1: '#a78bfa', c2: '#5b5bf0', accent: '#b39bff', intensityLabel: 'Mezcla de reverb',
    },
    {
      id: 'echo', name: 'Eco', emoji: '🔁',
      tagline: 'Repeticiones hipnóticas',
      desc: 'Tu voz rebota una y otra vez. Ajusta el tiempo entre ecos y las repeticiones.',
      c1: '#34d399', c2: '#0ea5e9', accent: '#5eead4', intensityLabel: 'Cantidad de eco',
    },
    {
      id: 'estadio', name: 'Estadio', emoji: '🏟️',
      tagline: 'Voz de estadio',
      desc: 'Sala enorme y eco de estadio: suena como en un concierto lleno. Un solo mando: la intensidad.',
      c1: '#60a5fa', c2: '#312e81', accent: '#93c5fd', intensityLabel: 'Mezcla',
    },
    {
      id: 'robot', name: 'Robot', emoji: '🤖',
      tagline: 'Voz metálica',
      desc: 'Modulación metálica que convierte tu voz en un robot de película.',
      c1: '#38bdf8', c2: '#2563eb', accent: '#7dd3fc', intensityLabel: 'Mezcla',
    },
    {
      id: 'chipmunk', name: 'Ardilla', emoji: '🐿️',
      tagline: 'Aguda y divertida',
      desc: 'Sube el tono de tu voz sin acelerar el ritmo. Perfecta para carcajadas.',
      c1: '#fb7185', c2: '#d946ef', accent: '#ff8fab', intensityLabel: 'Mezcla',
    },
    {
      id: 'monster', name: 'Monstruo', emoji: '👹',
      tagline: 'Grave y aterradora',
      desc: 'Baja el tono de tu voz sin hacerla más lenta. Un jefe final en tu sala.',
      c1: '#ef4444', c2: '#7c2d12', accent: '#ff6b6b', intensityLabel: 'Mezcla',
    },
    {
      id: 'octavas', name: 'Octavas', emoji: '🎚️',
      tagline: 'Voz a ocho',
      desc: 'Tu voz con una sombra grave una octava abajo. Perfecta para coros oscuros y efectivos.',
      c1: '#818cf8', c2: '#4338ca', accent: '#a5b4fc', intensityLabel: 'Mezcla',
    },
    {
      id: 'chorus', name: 'Coro', emoji: '🎭',
      tagline: 'Varias voces a la vez',
      desc: 'Multiplica tu voz con pequeñas variaciones para sonar acompañado.',
      c1: '#f0abfc', c2: '#9333ea', accent: '#f0abfc', intensityLabel: 'Mezcla',
    },
    {
      id: 'megaphone', name: 'Megáfono', emoji: '📣',
      tagline: 'Calle y protesta',
      desc: 'Sonido comprimido y saturado con carácter de megáfono.',
      c1: '#fb923c', c2: '#eab308', accent: '#fdba74', intensityLabel: 'Intensidad',
    },
    {
      id: 'telephone', name: 'Teléfono', emoji: '☎️',
      tagline: 'Llamada antigua',
      desc: 'Banda estrecha y saturación suave, como una llamada de otra época.',
      c1: '#4ade80', c2: '#15803d', accent: '#86efac', intensityLabel: 'Intensidad',
    },
    {
      id: 'lofi', name: 'Lo-fi', emoji: '📼',
      tagline: 'Cinta y polvo',
      desc: 'Cálido como una cassette vieja: banda suave, "wow" lento y un poquito de sala.',
      c1: '#e0b080', c2: '#8a5a33', accent: '#f0d0a8', intensityLabel: 'Intensidad',
    },
    {
      id: 'distortion', name: 'Distorsión', emoji: '⚡',
      tagline: 'Rock y garaje',
      desc: 'Saturación potente para gritar como en un concierto.',
      c1: '#f87171', c2: '#b91c1c', accent: '#fca5a5', intensityLabel: 'Distorsión',
    },
  ];

  const BY_ID = {};
  for (const fx of EFFECTS) BY_ID[fx.id] = fx;

  const NOTES = ['Do', 'Do♯', 'Re', 'Re♯', 'Mi', 'Fa', 'Fa♯', 'Sol', 'Sol♯', 'La', 'La♯', 'Si'];

  function getEffect(id) {
    return BY_ID[id] || BY_ID.original;
  }

  function formatParam(name, value) {
    const v = Number(value);
    switch (name) {
      case 'intensity':
      case 'reverbSize':
      case 'echoFeedback':
      case 'inputGain':
      case 'outputVolume':
      case 'musicVolume':
        return `${Math.round(v)}%`;
      case 'echoTime':
      case 'trapSpeed':
        return `${Math.round(v)} ms`;
      case 'robotRate':
        return `${Math.round(v)} Hz`;
      case 'chipmunkPitch':
        return `+${Math.round(v)} st`;
      case 'monsterPitch':
        return `${Math.round(v)} st`;
      case 'chorusRate':
        return `${v.toFixed(2)} Hz`;
      default:
        return String(value);
    }
  }

  /** Etiquetas y rangos de los ajustes extra por efecto. */
  const EXTRA_CONTROLS = {
    trap: [
      { param: 'trapSpeed', label: 'Velocidad de retune', min: 6, max: 60, step: 1, minLabel: 'Hard ⚡', maxLabel: 'Meloso' },
    ],
    reverb: [
      { param: 'reverbSize', label: 'Tamaño de la sala', min: 0, max: 100, step: 1, unit: '%', minLabel: 'Íntima', maxLabel: 'Catedral' },
    ],
    echo: [
      { param: 'echoTime', label: 'Tiempo entre ecos', min: 80, max: 650, step: 5, minLabel: 'Rápido', maxLabel: 'Lento' },
      { param: 'echoFeedback', label: 'Repeticiones', min: 0, max: 75, step: 1, minLabel: 'Pocas', maxLabel: 'Muchas' },
    ],
    robot: [
      { param: 'robotRate', label: 'Frecuencia del robot', min: 20, max: 90, step: 1, minLabel: 'Grave', maxLabel: 'Metálico' },
    ],
    chipmunk: [
      { param: 'chipmunkPitch', label: 'Tono de la voz', min: 3, max: 12, step: 1, minLabel: ' +3 st', maxLabel: '+12 st' },
    ],
    monster: [
      { param: 'monsterPitch', label: 'Tono de la voz', min: -12, max: -3, step: 1, minLabel: '−12 st', maxLabel: '−3 st' },
    ],
    chorus: [
      { param: 'chorusRate', label: 'Movimiento', min: 0.15, max: 1.5, step: 0.05, minLabel: 'Suave', maxLabel: 'Intenso' },
    ],
  };

  window.VozFx = { EFFECTS, BY_ID, NOTES, EXTRA_CONTROLS, getEffect, formatParam };
})();
