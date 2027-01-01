/* ==========================================================================
   VozTV · Pantalla principal (Mac / TV)
   --------------------------------------------------------------------------
   - Muestra el efecto activo, el QR para conectar el celular y un visualizador.
   - Se conecta al servidor local por WebSocket como "host".
   - Reproduce el PCM del micrófono remoto con el motor VozHostAudio.
   - Sincroniza efectos y ajustes con el control remoto; atajos de teclado.
   ========================================================================== */
(function () {
  'use strict';

  const FX = window.VozFx;
  const Engine = window.VozHostAudio;
  if (!FX || !Engine) {
    console.error('[VozTV] Faltan módulos compartidos (effects.js / host-audio.js).');
    return;
  }

  const SAMPLE_RATE = 48000;
  const KEY_TO_EFFECT = {
    '1': 'original', '2': 'autotune', '3': 'reverb', '4': 'echo', '5': 'robot',
    '6': 'chipmunk', '7': 'monster', '8': 'chorus', '9': 'megaphone', '0': 'telephone',
    'd': 'distortion', '-': 'distortion',
    't': 'trap', 'o': 'octavas', 'e': 'estadio', 'l': 'lofi',
  };
  const EFFECT_KEY_LABEL = {
    original: '1', autotune: '2', reverb: '3', echo: '4', robot: '5', chipmunk: '6',
    monster: '7', chorus: '8', megaphone: '9', telephone: '0', distortion: 'D',
    trap: 'T', octavas: 'O', estadio: 'E', lofi: 'L',
  };

  const DEFAULT_STATE = {
    effect: 'original', intensity: 70, reverbSize: 55, echoTime: 280, echoFeedback: 38,
    autotuneKey: 0, autotuneScale: 'major', chipmunkPitch: 7, monsterPitch: -6,
    robotRate: 45, chorusRate: 0.45, trapSpeed: 14, inputGain: 100, outputVolume: 85,
    musicVolume: 80,
    muted: false, multiMic: false, perMicFx: false,
  };

  const $ = (id) => document.getElementById(id);
  const el = {
    canvas: $('stageCanvas'),
    livePill: $('livePill'), liveText: $('liveText'),
    muteBtn: $('muteBtn'), fsBtn: $('fsBtn'), multiBtn: $('multiBtn'),
    hero: $('hero'), fxEmoji: $('fxEmoji'), fxTagline: $('fxTagline'),
    fxTitle: $('fxTitle'), fxDesc: $('fxDesc'),
    fxMeters: $('fxMeters'), intensityLabel: $('intensityLabel'),
    intensityValue: $('intensityValue'), intensityFill: $('intensityFill'),
    fxParams: $('fxParams'), fxOriginalNote: $('fxOriginalNote'),
    qrPanel: $('qrPanel'), qrBox: $('qrBox'), qrUrl: $('qrUrl'),
    statMic: $('statMic'), statCount: $('statCount'),
    fxDock: $('fxDock'),
    audioGate: $('audioGate'), gateSub: $('gateSub'), gateBtn: $('gateBtn'),
    gateBtnText: $('gateBtnText'), gateError: $('gateError'),
    musicDock: $('musicDock'), musicBtn: $('musicBtn'), musicHeadTitle: $('musicHeadTitle'),
    musicMinBtn: $('musicMinBtn'), musicCloseBtn: $('musicCloseBtn'),
    musicForm: $('musicForm'), musicQuery: $('musicQuery'), musicSearchBtn: $('musicSearchBtn'),
    musicStatus: $('musicStatus'), musicResults: $('musicResults'),
    musicPlayer: $('musicPlayer'), ytPlayerHost: $('ytPlayerHost'),
    ytFrameFallback: $('ytFrameFallback'), musicFallback: $('musicFallback'),
    musicFallbackText: $('musicFallbackText'), musicOpenYtBtn: $('musicOpenYtBtn'),
    musicVol: $('musicVol'), musicQuality: $('musicQuality'), musicBigBtn: $('musicBigBtn'),
    musicNowTitle: $('musicNowTitle'), musicStopBtn: $('musicStopBtn'),
    perMicBtn: $('perMicBtn'), micFxRow: $('micFxRow'),
    mixBtn: $('mixBtn'), mixerDock: $('mixerDock'), mixerCloseBtn: $('mixerCloseBtn'),
    mixVoice: $('mixVoice'), mixVoiceVal: $('mixVoiceVal'),
    mixTrack: $('mixTrack'), mixTrackVal: $('mixTrackVal'),
    toast: $('toast'),
  };

  // -------------------------------------------------------------------------
  // Estado local
  // -------------------------------------------------------------------------
  let ws = null;
  let wsConnected = false;
  let everConnected = false;
  let reconnectTimer = null;
  let reconnectDelay = 500;

  let myId = null;
  let hostOnline = false;
  let activeRemoteId = null;
  let activeName = null;
  let remoteCount = 0;
  let mics = [];              // Estado de los micrófonos (llega en presence/welcome)
  const remoteRates = new Map(); // remoteId -> frecuencia PCM negociada (Hz)
  let pcmIgnoreUntil = 0;     // Ignora audio un instante al cambiar de modo (framing)
  let state = { ...DEFAULT_STATE };

  let engine = null;
  let audioReady = false;
  let audioStarting = false;
  let audioStartPromise = null;
  let streamWanted = false;
  let streamRunning = false;
  let localMuted = false;

  // --- Audio directo celular -> pantalla (WebRTC DataChannel) ---
  // En la misma red (Wi-Fi/hotspot) el PCM viaja directo y evita el relé por
  // Internet (en la nube puede añadir 100–400 ms). El WebSocket sigue siendo
  // el respaldo y el canal de control/señalización.
  const rtcPeers = new Map();      // remoteId -> { remoteId, pc, dc, seq, open, disconnectTimer }
  const rtcDirectIds = new Set();  // remotos que avisaron que envían por DataChannel
  let rtcPackets = 0;              // diagnóstico: paquetes PCM recibidos por WebRTC

  let renderedEffect = null;
  let lastParamsSig = '';
  let toastTimer = null;
  let themeTimer = null;
  let qrInfo = null;
  let qrFailed = false;

  // Visualizador
  let viewW = 0, viewH = 0, viewDpr = 1;
  let freqData = null;
  let waveData = null;
  let barSmooth = new Float32Array(0);
  const theme = { c1: '#1ee3ff', c2: '#4f7cff', accent: '#63e6ff' };
  let visualActive = false;

  const GATE_SUB_DEFAULT = 'Toca el botón para activar el audio de esta pantalla. Después escanea el QR con tu celular.';
  const GATE_SUB_DEFAULT_TV = 'Pulsa OK en el control de la TV para activar el audio de esta pantalla. Después escanea el QR con tu celular.';

  // -------------------------------------------------------------------------
  // Utilidades
  // -------------------------------------------------------------------------
  function clamp(v, lo, hi) {
    v = Number(v);
    if (!Number.isFinite(v)) return lo;
    return v < lo ? lo : v > hi ? hi : v;
  }

  function normalizeState(raw) {
    const s = { ...DEFAULT_STATE };
    if (raw && typeof raw === 'object') {
      Object.keys(DEFAULT_STATE).forEach((k) => {
        if (raw[k] !== undefined && raw[k] !== null) s[k] = raw[k];
      });
    }
    if (!FX.BY_ID[s.effect]) s.effect = 'original';
    return s;
  }

  function validPcmRate(v) {
    const n = Number(v);
    return Number.isFinite(n) && n >= 8000 && n <= 96000 ? Math.round(n) : 0;
  }

  function noteRemoteRate(id, rate) {
    if (id === null || id === undefined) return;
    const r = validPcmRate(rate);
    if (r) remoteRates.set(Number(id), r);
  }

  function rememberRatesFromMics(list) {
    if (!Array.isArray(list)) return;
    for (const m of list) {
      if (m && m.id !== undefined) noteRemoteRate(m.id, m.pcmRate);
    }
  }

  function wsOpen() {
    return !!(ws && ws.readyState === WebSocket.OPEN);
  }

  function toast(text, ms) {
    el.toast.textContent = text;
    el.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('show'), ms || 2200);
  }

  // -------------------------------------------------------------------------
  // WebSocket (rol host)
  // -------------------------------------------------------------------------
  function connect() {
    clearTimeout(reconnectTimer);
    let sock;
    try {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      sock = new WebSocket(`${proto}//${location.host}/ws?role=host`);
    } catch (_) {
      scheduleReconnect();
      return;
    }
    sock.binaryType = 'arraybuffer';
    ws = sock;

    sock.onopen = () => {
      if (ws !== sock) return;
      wsConnected = true;
      everConnected = true;
      reconnectDelay = 500;
      updateLiveUi();
    };

    sock.onmessage = (ev) => {
      if (ws !== sock) return;
      if (typeof ev.data === 'string') {
        let msg;
        try { msg = JSON.parse(ev.data); } catch (_) { return; }
        if (msg && typeof msg === 'object') handleMessage(msg);
        return;
      }
      // Audio PCM del micrófono remoto
      if (ev.data instanceof ArrayBuffer) handlePcm(ev.data);
    };

    sock.onclose = () => {
      if (ws !== sock) return;
      ws = null;
      wsConnected = false;
      // Sin servidor no llega audio: detenemos la reproducción y reintentamos.
      streamWanted = false;
      streamRunning = false;
      if (engine) engine.stopStream();
      activeRemoteId = null;
      activeName = null;
      remoteCount = 0;
      closeAllRtcPeers();
      updateLiveUi();
      scheduleReconnect();
    };

    sock.onerror = () => {
      try { sock.close(); } catch (_) { /* ignorar */ }
    };
  }

  function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      reconnectDelay = Math.min(Math.round(reconnectDelay * 1.6), 4000);
      connect();
    }, reconnectDelay);
  }

  function handleMessage(msg) {
    switch (msg.type) {
      case 'welcome': {
        myId = msg.id;
        state = normalizeState(msg.state);
        hostOnline = Boolean(msg.hostOnline);
        remoteCount = Number(msg.remoteCount) || 0;
        activeRemoteId = msg.activeRemoteId !== undefined ? msg.activeRemoteId : null;
        activeName = msg.activeName || null;
        mics = Array.isArray(msg.mics) ? msg.mics : [];
        rememberRatesFromMics(mics);
        pruneRtcPeers();
        applyMicFxToEngine();
        renderedEffect = null;
        // Si ya hay un micrófono activo (p. ej. la pantalla se recargó o se
        // reconectó mientras el celular transmitía), seguimos recibiendo su audio.
        streamWanted = state.multiMic ? liveMics().length > 0 : activeRemoteId !== null;
        if (streamWanted) {
          if (audioReady && engine && !streamRunning) {
            engine.startStream();
            streamRunning = true;
          }
        } else {
          streamRunning = false;
          if (engine) engine.stopStream();
        }
        renderState();
        break;
      }

      case 'presence': {
        hostOnline = Boolean(msg.hostOnline);
        remoteCount = Number(msg.remoteCount) || 0;
        activeRemoteId = msg.activeRemoteId !== undefined ? msg.activeRemoteId : null;
        activeName = msg.activeName || null;
        mics = Array.isArray(msg.mics) ? msg.mics : [];
        rememberRatesFromMics(mics);
        pruneRtcPeers();
        if (state.multiMic) {
          reconcileMulti();
        } else if (activeRemoteId === null && streamWanted) {
          streamWanted = false;
          streamRunning = false;
          if (engine) engine.stopStream();
        }
        applyMicFxToEngine();
        updateLiveUi();
        break;
      }

      case 'state': {
        const wasMulti = state.multiMic;
        state = normalizeState(msg.state);
        if (state.multiMic !== wasMulti) {
          // El framing de los paquetes cambia (etiquetados/sin etiquetar):
          // ignoramos el audio un instante para no interpretar basura.
          pcmIgnoreUntil = performance.now() + 300;
        }
        if (engine) engine.setPerMicFx(state.perMicFx);
        applyMicFxToEngine();
        renderState();
        if (state.multiMic) reconcileMulti();
        break;
      }

      case 'stream': {
        if (msg.status === 'started') {
          if (msg.remoteId !== undefined && msg.remoteId !== null) {
            noteRemoteRate(msg.remoteId, msg.pcmRate);
          }
          if (msg.multi) {
            // Modo "varios micros": el motor crea el buffer de cada celular con
            // su primer paquete; solo asegúrate de que la reproducción corre.
            streamWanted = true;
            if (audioReady && engine && !streamRunning) {
              engine.startStream();
              streamRunning = true;
            }
            updateLiveUi();
            if (msg.joined && liveMics().length > 1) {
              toast(`🎙️ ${msg.name || 'Celular'} se sumó a la mezcla`, 2200);
            }
            break;
          }
          const wasWanted = streamWanted;
          streamWanted = true;
          if (msg.remoteId !== undefined && msg.remoteId !== null) activeRemoteId = msg.remoteId;
          if (msg.name) activeName = msg.name;
          if (audioReady && engine) {
            engine.startStream();
            streamRunning = true;
          }
          updateLiveUi();
          const name = activeName || 'Celular';
          if (msg.takeover) toast(`🎙️ ${name} tomó el micrófono`, 2600);
          else if (!wasWanted) toast(`🎙️ ${name} conectado. ¡Habla!`, 2600);
        } else if (msg.status === 'stopped') {
          if (msg.multi && msg.remoteId !== undefined && msg.remoteId !== null) {
            // Un celular salió de la mezcla; los demás siguen.
            if (engine) engine.removeSource(msg.remoteId);
            if (engine && engine.sourceIds.length === 0) {
              streamWanted = false;
              streamRunning = false;
              engine.stopStream();
            }
            updateLiveUi();
            break;
          }
          const had = streamWanted || streamRunning;
          streamWanted = false;
          streamRunning = false;
          activeRemoteId = null;
          activeName = null;
          if (engine) engine.stopStream();
          updateLiveUi();
          if (had) toast('Micrófono desconectado', 2000);
        }
        break;
      }

      case 'tvctl': {
        handleTvCtl(msg);
        break;
      }

      case 'rtc': {
        handleRtcOffer(msg);
        break;
      }

      case 'rtc-mode': {
        handleRtcMode(msg);
        break;
      }

      case 'pong':
      default:
        break;
    }
  }

  function handlePcm(buffer) {
    if (!streamRunning || !engine || !audioReady) return;
    if (pcmIgnoreUntil && performance.now() < pcmIgnoreUntil) return;
    if (state.multiMic && buffer.byteLength > 4) {
      // Trama con ID del remitente en los primeros 4 bytes (varios micros).
      const id = new DataView(buffer).getUint32(0, true);
      if (rtcDirectIds.has(id)) return; // ese micrófono ya va por DataChannel
      engine.enqueuePcm(id, buffer.slice(4), remoteRates.get(id) || 24000);
    } else {
      if (activeRemoteId !== null && rtcDirectIds.has(activeRemoteId)) return;
      engine.enqueuePcm(buffer, undefined, remoteRates.get(activeRemoteId) || 24000);
    }
  }

  // -------------------------------------------------------------------------
  // Audio directo por WebRTC (señalización por el WebSocket)
  // -------------------------------------------------------------------------
  function closeRtcPeer(remoteId) {
    rtcDirectIds.delete(remoteId);
    const peer = rtcPeers.get(remoteId);
    if (!peer) return;
    rtcPeers.delete(remoteId);
    clearTimeout(peer.disconnectTimer);
    try {
      if (peer.dc) {
        peer.dc.onmessage = peer.dc.onopen = peer.dc.onclose = null;
        peer.dc.close();
      }
    } catch (_) { /* ignorar */ }
    try {
      if (peer.pc) {
        peer.pc.ondatachannel = peer.pc.onconnectionstatechange = null;
        peer.pc.close();
      }
    } catch (_) { /* ignorar */ }
  }

  function closeAllRtcPeers() {
    for (const id of Array.from(rtcPeers.keys())) closeRtcPeer(id);
    rtcDirectIds.clear();
  }

  function pruneRtcPeers() {
    if (!rtcPeers.size && !rtcDirectIds.size) return;
    const ids = new Set(mics.map((m) => m && m.id));
    for (const id of Array.from(rtcPeers.keys())) if (!ids.has(id)) closeRtcPeer(id);
    for (const id of Array.from(rtcDirectIds)) if (!ids.has(id)) rtcDirectIds.delete(id);
  }

  function waitRtcIce(pc, ms) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        try { pc.removeEventListener('icegatheringstatechange', onChange); } catch (_) { /* ignorar */ }
        clearTimeout(timer);
        resolve();
      };
      const onChange = () => { if (pc.iceGatheringState === 'complete') finish(); };
      const timer = setTimeout(finish, ms);
      try { pc.addEventListener('icegatheringstatechange', onChange); } catch (_) { finish(); }
    });
  }

  /** Oferta del celular -> respuesta de la pantalla (SDP por el WebSocket). */
  async function handleRtcOffer(msg) {
    const from = Number(msg.from);
    const data = msg.data;
    if (!Number.isInteger(from) || !data || data.kind !== 'offer') return;
    if (typeof data.sdp !== 'string' || data.sdp.length > 20000) return;
    const seq = Number(data.seq);
    if (!Number.isFinite(seq)) return;
    const Ctor = window.RTCPeerConnection || window.webkitRTCPeerConnection;
    if (typeof Ctor !== 'function') return;

    const prev = rtcPeers.get(from);
    if (prev && prev.seq >= seq) return;
    closeRtcPeer(from);

    const peer = { remoteId: from, pc: null, dc: null, seq, open: false, disconnectTimer: null };
    rtcPeers.set(from, peer);
    let pc;
    let answer;
    let sdp;
    try {
      pc = new Ctor({ iceServers: [] });
      peer.pc = pc;
      pc.ondatachannel = (ev) => {
        if (rtcPeers.get(from) !== peer) return;
        const dc = ev.channel;
        peer.dc = dc;
        try { dc.binaryType = 'arraybuffer'; } catch (_) { /* ignorar */ }
        dc.onopen = () => {
          if (rtcPeers.get(from) === peer) peer.open = true;
        };
        dc.onmessage = (e) => {
          if (rtcPeers.get(from) !== peer) return;
          if (e.data instanceof ArrayBuffer) {
            handleRtcPcm(from, e.data);
          } else if (e.data && typeof e.data.arrayBuffer === 'function') {
            e.data.arrayBuffer().then((buf) => {
              if (rtcPeers.get(from) === peer) handleRtcPcm(from, buf);
            }).catch(() => {});
          }
        };
        dc.onclose = () => {
          if (rtcPeers.get(from) === peer) closeRtcPeer(from);
        };
      };
      pc.onconnectionstatechange = () => {
        if (rtcPeers.get(from) !== peer) return;
        const s = pc.connectionState;
        if (s === 'failed' || s === 'closed') {
          closeRtcPeer(from);
        } else if (s === 'disconnected') {
          clearTimeout(peer.disconnectTimer);
          peer.disconnectTimer = setTimeout(() => {
            if (rtcPeers.get(from) === peer && pc.connectionState === 'disconnected') closeRtcPeer(from);
          }, 1500);
        } else if (s === 'connected' || s === 'completed') {
          clearTimeout(peer.disconnectTimer);
        }
      };
      await pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
      if (rtcPeers.get(from) !== peer) return;
      answer = await pc.createAnswer();
      if (rtcPeers.get(from) !== peer) return;
      await pc.setLocalDescription(answer);
      await waitRtcIce(pc, 900);
      if (rtcPeers.get(from) !== peer) return;
      sdp = pc.localDescription && pc.localDescription.sdp;
      if (!sdp || !wsOpen()) return;
      ws.send(JSON.stringify({ type: 'rtc', to: from, data: { kind: 'answer', sdp, seq } }));
    } catch (_) {
      if (rtcPeers.get(from) === peer) closeRtcPeer(from);
    }
  }

  /** Paquetes PCM recibidos por DataChannel (directo del celular). */
  function handleRtcPcm(remoteId, buffer) {
    if (!streamRunning || !engine || !audioReady) return;
    if (pcmIgnoreUntil && performance.now() < pcmIgnoreUntil) return;
    if (!buffer || !buffer.byteLength) return;
    let bufId;
    if (state.multiMic) {
      const m = mics.find((x) => x && x.id === remoteId);
      if (!m || !m.on || m.muted) return;
      bufId = remoteId;
    } else {
      if (remoteId !== activeRemoteId || state.muted) return;
      bufId = 0;
    }
    if (!rtcDirectIds.has(remoteId)) {
      // Primer paquete directo: activar de inmediato sin esperar el aviso por
      // WebSocket (en la nube ese aviso puede tardar 100–400 ms). Así suena
      // al instante y se descarta lo que quedara del camino WebSocket.
      rtcDirectIds.add(remoteId);
      engine.resetSourceBuffer(bufId);
    }
    rtcPackets++;
    const pcmRate = remoteRates.get(remoteId) || 24000;
    if (state.multiMic) engine.enqueuePcm(remoteId, buffer, pcmRate);
    else engine.enqueuePcm(buffer, undefined, pcmRate);
  }

  /** El celular avisa que empieza/deja de enviar por DataChannel. */
  function handleRtcMode(msg) {
    const from = Number(msg.from);
    if (!Number.isInteger(from)) return;
    noteRemoteRate(from, msg.pcmRate);
    const on = Boolean(msg.on);
    if (rtcDirectIds.has(from) === on) return; // sin cambio: no tocar el audio
    if (on) rtcDirectIds.add(from);
    else rtcDirectIds.delete(from);
    if (!engine) return;
    if (state.multiMic) engine.resetSourceBuffer(from);
    else if (from === activeRemoteId) engine.resetSourceBuffer(0);
  }

  function liveMics() {
    return mics.filter((m) => m && m.on && !m.muted);
  }

  /** Sincroniza la reproducción con la lista de celulares de la mezcla. */
  function reconcileMulti() {
    if (!engine || !audioReady) return;
    const wantIds = new Set(liveMics().map((m) => m.id));
    // Olvida los micrófonos que salieron de la mezcla.
    for (const id of engine.sourceIds) {
      if (!wantIds.has(id)) engine.removeSource(id);
    }
    if (wantIds.size > 0) {
      streamWanted = true;
      if (!streamRunning) {
        engine.startStream();
        streamRunning = true;
      }
    } else if (streamRunning) {
      streamWanted = false;
      streamRunning = false;
      engine.stopStream();
    }
  }

  function toggleMultiMic() {
    const next = !state.multiMic;
    if (!sendPatch({ multiMic: next })) return;
    state.multiMic = next;
    pcmIgnoreUntil = performance.now() + 300;
    toast(next
      ? '🎤 Varios micros: todas las voces se mezclan'
      : '🎙️ Modo un micrófono', 2400);
    updateLiveUi();
  }

  // -------------------------------------------------------------------------
  // Modo "cada micrófono elige su efecto" (perMicFx)
  // -------------------------------------------------------------------------

  /** Lleva los efectos por micrófono (llegan en presence) a las cadenas del motor. */
  function applyMicFxToEngine() {
    if (!engine || !audioReady || !state.perMicFx) return;
    for (const m of liveMics()) {
      if (m.fx) engine.setChannelFx(m.id, m.fx);
    }
    if (!state.multiMic) {
      // En solo el audio llega por el canal 0: le mapeamos el efecto del micrófono activo.
      const act = liveMics()[0];
      if (act && act.fx) engine.setChannelFx(0, act.fx);
    }
  }

  function togglePerMicFx() {
    const next = !state.perMicFx;
    if (!sendPatch({ perMicFx: next })) return;
    state.perMicFx = next;
    if (engine) engine.setPerMicFx(next);
    applyMicFxToEngine();
    toast(next
      ? '🎛️ Cada celular elige su propio efecto'
      : '🎛️ Efecto global para todos los celulares', 2400);
    renderState();
  }

  // -------------------------------------------------------------------------
  // Mezclador de volumen (voz / pista) — tecla V
  // -------------------------------------------------------------------------
  function setMixerOpen(open) {
    const active = document.activeElement;
    const wasInside = !!(active && el.mixerDock.contains(active));
    el.mixerDock.hidden = !open;
    if (el.mixBtn) el.mixBtn.setAttribute('aria-pressed', open ? 'true' : 'false');
    if (open) {
      syncMixerUi();
      // Si el modo música (full/big) o la portada tienen el foco, no se lo robamos.
      if (TV_MODE && !gateIsOpen() && !music.big && (el.musicDock.hidden || music.mode !== 'full')) {
        tvFocusNode(el.mixVoice || el.mixTrack || el.mixerCloseBtn);
      }
    } else if (TV_MODE && wasInside) {
      tvFocusNode(el.mixBtn);
    }
  }

  function toggleMixer() {
    setMixerOpen(el.mixerDock.hidden);
  }

  function applyTrackVolumeTo(v) {
    try {
      if (music.api && music.api.setVolume) music.api.setVolume(Math.round(clamp(v, 0, 100)));
    } catch (_) { /* ignorar */ }
  }

  function applyTrackVolume() {
    applyTrackVolumeTo(state.musicVolume);
  }

  /** Sincroniza los faders del mezclador con el estado global. */
  function syncMixerUi() {
    if (!el.mixerDock) return;
    const voice = Math.round(clamp(state.outputVolume, 0, 100));
    const track = Math.round(clamp(state.musicVolume, 0, 100));
    if (document.activeElement !== el.mixVoice) el.mixVoice.value = String(voice);
    el.mixVoiceVal.textContent = `${voice}%`;
    if (document.activeElement !== el.mixTrack) el.mixTrack.value = String(track);
    el.mixTrackVal.textContent = `${track}%`;
    if (el.musicVol && document.activeElement !== el.musicVol) el.musicVol.value = String(track);
    if (music.api) applyTrackVolume();
  }

  // -------------------------------------------------------------------------
  // Modo música (YouTube): buscador de canciones y reproductor para karaoke
  // -------------------------------------------------------------------------
  const music = { mode: 'off', playing: null, searching: false, big: false, api: null, usingApi: false };

  function setMusicMode(mode) {
    const prev = music.mode;
    if (mode === 'off') music.big = false;
    music.mode = mode;
    el.musicDock.hidden = mode === 'off';
    el.musicDock.dataset.mode = mode;
    el.musicDock.dataset.big = music.big ? 'true' : 'false';
    if (el.musicBtn) el.musicBtn.setAttribute('aria-pressed', mode !== 'off' ? 'true' : 'false');
    tvOnMusicModeChange(prev, mode);
  }

  /** Reproductor ampliado ("teatro") para leer las letras; Esc vuelve atrás. */
  function toggleMusicBig() {
    if (!music.playing) return;
    music.big = !music.big;
    el.musicDock.dataset.big = music.big ? 'true' : 'false';
    if (TV_MODE) {
      const active = document.activeElement;
      if (active && el.musicDock.contains(active)) {
        tvScrollTo(active);
        setTimeout(() => { if (document.activeElement === active) tvScrollTo(active); }, 150);
      }
    }
  }

  function closeMusicDock() {
    // Si hay música sonando, se minimiza al reproductor pequeño (el audio
    // sigue); si no, se cierra del todo.
    setMusicMode(music.playing ? 'mini' : 'off');
  }

  function toggleMusicDock() {
    if (music.mode === 'off') setMusicMode('full');
    else if (music.mode === 'full') setMusicMode(music.playing ? 'mini' : 'off');
    else setMusicMode('full');
  }

  function renderMusicResults(items) {
    el.musicResults.textContent = '';
    items.forEach((it) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'music-item';
      if (it.thumb) {
        const img = document.createElement('img');
        img.src = it.thumb;
        img.alt = '';
        img.loading = 'lazy';
        b.appendChild(img);
      }
      const col = document.createElement('span');
      col.className = 'mi-col';
      const t = document.createElement('span');
      t.className = 'mi-title';
      t.textContent = it.title || 'Sin título';
      const meta = document.createElement('span');
      meta.className = 'mi-meta';
      meta.textContent = [it.author, it.duration].filter(Boolean).join(' · ');
      col.append(t, meta);
      b.appendChild(col);
      b.addEventListener('click', () => musicPlay(it));
      el.musicResults.appendChild(b);
    });
  }

  async function musicDoSearch(q) {
    if (music.searching) return;
    music.searching = true;
    el.musicSearchBtn.disabled = true;
    el.musicStatus.textContent = 'Buscando en YouTube…';
    el.musicResults.textContent = '';
    try {
      const res = await fetch(`/api/yt-search?q=${encodeURIComponent(q)}`, { cache: 'no-store' });
      const data = await res.json();
      if (!data || !data.ok) throw new Error((data && data.error) || 'Búsqueda fallida');
      renderMusicResults(data.items || []);
      el.musicStatus.textContent = (data.items && data.items.length)
        ? (TV_MODE ? 'Elige una canción con OK.' : 'Toca una canción para reproducirla.')
        : 'Sin resultados. Prueba con otro nombre.';
      if (TV_MODE && !gateIsOpen()) {
        const first = el.musicResults.querySelector('.music-item');
        tvFocusNode(first || el.musicQuery);
      }
    } catch (_) {
      el.musicStatus.textContent = 'No se pudo buscar en YouTube. ¿Tiene internet la pantalla?';
      if (TV_MODE && !gateIsOpen()) tvFocusNode(el.musicQuery);
    } finally {
      music.searching = false;
      el.musicSearchBtn.disabled = false;
    }
  }

  // --- YouTube IFrame API oficial (con fallback a iframe simple) ---
  let ytApiPromise = null;
  function loadYtApi() {
    if (window.YT && window.YT.Player) return Promise.resolve(true);
    if (ytApiPromise) return ytApiPromise;
    ytApiPromise = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 8000);
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        try { if (typeof prev === 'function') prev(); } catch (_) { /* ignorar */ }
        clearTimeout(timer);
        resolve(Boolean(window.YT && window.YT.Player));
      };
      const s = document.createElement('script');
      s.src = 'https://www.youtube.com/iframe_api';
      s.onerror = () => { clearTimeout(timer); resolve(false); };
      document.head.appendChild(s);
    });
    return ytApiPromise;
  }

  /** Error del reproductor (p. ej. 153/101/150/100): mensaje + plan B. */
  function musicPlayError(code) {
    const id = music.playing ? music.playing.id : '';
    let msg = `YouTube no pudo reproducir este video aquí${code ? ` (error ${code})` : ''}.`;
    if (code === 101 || code === 150) msg = 'El dueño del video no permite reproducirlo fuera de YouTube.';
    else if (code === 100) msg = 'El video no está disponible (privado o eliminado).';
    else if (code === 153) msg = 'Este video no permite reproducción embebida (error 153). Ábrelo en YouTube para ver las letras a pantalla completa.';
    if (el.musicFallbackText) el.musicFallbackText.textContent = msg;
    if (el.musicOpenYtBtn) el.musicOpenYtBtn.hidden = !id;
    if (el.musicFallback) el.musicFallback.hidden = false;
  }

  /** Fija la calidad del video (menos calidad = menos ancho de banda para el micro). */
  function musicApplyQuality(player) {
    try {
      if (!player || !el.musicQuality) return;
      const v = el.musicQuality.value;
      if (v === 'auto') return;
      if (typeof player.setPlaybackQualityRange === 'function') player.setPlaybackQualityRange(v, v);
      if (typeof player.setPlaybackQuality === 'function') player.setPlaybackQuality(v);
    } catch (_) { /* YouTube puede ignorarlo */ }
  }

  async function musicPlay(item) {
    if (!item || !item.id) return;
    music.playing = item;
    if (el.musicFallback) el.musicFallback.hidden = true;
    if (el.musicNowTitle) el.musicNowTitle.textContent = item.title || '';
    if (el.musicHeadTitle) el.musicHeadTitle.textContent = 'Reproduciendo';
    el.musicPlayer.hidden = false;
    setMusicMode('full');
    // Modo suave: con video sonando, el colchón se amplía para absorber la
    // contienda de red/CPU y no haya cortes en la voz.
    if (engine) engine.setSmoothMode(true);
    // En TV, tras elegir canción el foco pasa al reproductor (para ampliar con OK).
    if (TV_MODE) tvFocusNode(el.musicBigBtn || el.musicStopBtn);

    const okApi = await loadYtApi();
    if (music.playing !== item) return; // cambiaron de canción mientras cargaba

    if (okApi) {
      try {
        const vars = {
          autoplay: 1, playsinline: 1, rel: 0, modestbranding: 1,
          fs: 1, iv_load_policy: 3, hl: 'es',
        };
        if (music.api && typeof music.api.loadVideoById === 'function') {
          music.api.loadVideoById(item.id);
        } else {
          music.api = new window.YT.Player('ytPlayerHost', {
            videoId: item.id,
            playerVars: vars,
            events: {
              onReady: (ev) => {
                applyTrackVolumeTo(state.musicVolume);
                try { ev.target.setVolume(Math.round(clamp(state.musicVolume, 0, 100))); } catch (_) { /* ignorar */ }
                musicApplyQuality(ev.target);
              },
              onError: (ev) => musicPlayError(ev && ev.data),
            },
          });
        }
        music.usingApi = true;
        if (el.ytPlayerHost) el.ytPlayerHost.hidden = false;
        if (el.ytFrameFallback) el.ytFrameFallback.hidden = true;
        if (el.musicQuality) el.musicQuality.disabled = false;
        applyTrackVolume();
        musicApplyQuality(music.api);
        return;
      } catch (_) {
        music.api = null; // seguimos con el iframe simple
      }
    }

    // Fallback: iframe simple (no detecta errores, pero reproduce)
    music.usingApi = false;
    music.api = null;
    if (el.musicQuality) el.musicQuality.disabled = true;
    if (el.ytPlayerHost) el.ytPlayerHost.hidden = true;
    if (el.ytFrameFallback) {
      el.ytFrameFallback.hidden = false;
      el.ytFrameFallback.src = `https://www.youtube.com/embed/${encodeURIComponent(item.id)}?autoplay=1&playsinline=1&rel=0&modestbranding=1&hl=es`;
    }
  }

  function musicStop() {
    music.playing = null;
    music.big = false;
    if (engine) engine.setSmoothMode(false);
    try { if (music.api && music.api.stopVideo) music.api.stopVideo(); } catch (_) { /* ignorar */ }
    if (el.ytFrameFallback) {
      try { el.ytFrameFallback.src = 'about:blank'; } catch (_) { /* ignorar */ }
    }
    if (el.musicFallback) el.musicFallback.hidden = true;
    el.musicPlayer.hidden = true;
    if (el.musicNowTitle) el.musicNowTitle.textContent = '';
    if (el.musicHeadTitle) el.musicHeadTitle.textContent = 'Busca una canción';
    setMusicMode('off');
  }

  function sendPatch(patch) {
    if (!wsOpen()) {
      toast('Sin conexión con el servidor. Reintentando…', 1800);
      return false;
    }
    try {
      ws.send(JSON.stringify({ type: 'state', patch }));
      return true;
    } catch (_) {
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Audio del host
  // -------------------------------------------------------------------------
  function showGateError(text) {
    el.gateError.textContent = text || '';
    el.gateError.hidden = !text;
  }

  function updateGateUi() {
    const hasMics = state.multiMic ? liveMics().length > 0 : activeRemoteId !== null;
    const pending = hasMics && streamWanted && !audioReady;
    el.audioGate.classList.toggle('is-pending', pending && !audioStarting);
    if (audioStarting) {
      el.gateBtnText.textContent = 'Activando audio…';
    } else if (pending) {
      el.gateBtnText.textContent = 'Activar y escuchar';
    } else {
      el.gateBtnText.textContent = 'Activar audio';
    }
    el.gateBtn.disabled = audioStarting;
    if (pending && !audioStarting) {
      const n = state.multiMic ? liveMics().length : 1;
      if (TV_MODE) {
        el.gateSub.textContent = n > 1
          ? `${n} celulares ya están conectados. Pulsa OK para activar el audio y escucharlos en esta pantalla.`
          : `${activeName || 'Un celular'} ya está conectado. Pulsa OK para activar el audio y escucharlo en esta pantalla.`;
      } else {
        el.gateSub.textContent = n > 1
          ? `${n} celulares ya están conectados. Toca el botón para activar el audio y escucharlos en esta pantalla.`
          : `${activeName || 'Un celular'} ya está conectado. Toca el botón para activar el audio y escucharlo en esta pantalla.`;
      }
    } else if (!audioStarting) {
      el.gateSub.textContent = TV_MODE ? GATE_SUB_DEFAULT_TV : GATE_SUB_DEFAULT;
    }
  }

  function resumeCtx(eng, ms) {
    if (!eng || !eng.ctx || eng.ctx.state === 'running') return Promise.resolve();
    let p;
    try { p = eng.ctx.resume(); } catch (_) { return Promise.resolve(); }
    return Promise.race([
      Promise.resolve(p).catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, ms || 350)),
    ]);
  }

  async function initAudio() {
    if (audioReady) {
      if (engine && engine.ctx.state === 'suspended') {
        await resumeCtx(engine, 300);
      }
      return;
    }
    if (audioStartPromise) return audioStartPromise;

    audioStarting = true;
    showGateError('');
    updateGateUi();
    updateLiveUi();

    audioStartPromise = (async () => {
      const eng = await Engine.create(state);
      await resumeCtx(eng, 300);
      eng.setLocalMuted(localMuted);
      engine = eng;
      audioReady = true;
      audioStarting = false;
      audioStartPromise = null;
      if (streamWanted) {
        eng.startStream();
        streamRunning = true;
      }
      if (state.multiMic) reconcileMulti();
      eng.setSmoothMode(Boolean(music.playing));
      if (engine) engine.setPerMicFx(state.perMicFx);
      applyMicFxToEngine();
      el.audioGate.classList.add('is-hidden');
      setTimeout(() => {
        if (audioReady) el.audioGate.hidden = true;
      }, 650);
      if (TV_MODE) tvEnsureFocus();
      renderState();
      updateGateUi();
      updateLiveUi();
      toast('🔊 Audio activado', 1700);
    })().catch((err) => {
      console.error('[VozTV] No se pudo iniciar el audio:', err);
      audioReady = false;
      audioStarting = false;
      audioStartPromise = null;
      engine = null;
      streamRunning = false;
      showGateError((err && err.message) || 'No se pudo activar el audio. Inténtalo de nuevo.');
      updateGateUi();
      updateLiveUi();
    });

    return audioStartPromise;
  }

  function resumeAudioIfNeeded() {
    if (engine && engine.ctx.state === 'suspended') {
      engine.ctx.resume().catch(() => {});
    }
  }

  // -------------------------------------------------------------------------
  // Acciones de estado (dock, teclado)
  // -------------------------------------------------------------------------
  function changeEffect(id) {
    if (state.perMicFx) {
      toast('Cada micrófono elige su efecto en su celular (tecla P para volver a lo global)', 2200);
      return;
    }
    if (!FX.BY_ID[id] || state.effect === id) return;
    state.effect = id;
    renderState();
    sendPatch({ effect: id });
  }

  function adjustIntensity(delta) {
    if (state.perMicFx) {
      toast('La intensidad se ajusta en cada celular (efecto por micrófono)', 1800);
      return;
    }
    if (state.effect === 'original') {
      toast('Elige un efecto con las teclas 2–0 para ajustar la intensidad', 1800);
      return;
    }
    const next = clamp(Math.round(Number(state.intensity) || 0) + delta, 0, 100);
    if (next === state.intensity) return;
    state.intensity = next;
    renderState();
    sendPatch({ intensity: next });
  }

  function cycleEffect(dir) {
    const list = FX.EFFECTS;
    let idx = list.findIndex((fx) => fx.id === state.effect);
    if (idx < 0) idx = 0;
    const next = list[(idx + dir + list.length) % list.length];
    changeEffect(next.id);
  }

  function updateMuteUi() {
    el.muteBtn.setAttribute('aria-pressed', localMuted ? 'true' : 'false');
    el.muteBtn.setAttribute('aria-label', localMuted ? 'Activar salida de audio' : 'Silenciar salida de audio');
    el.muteBtn.title = localMuted ? 'Activar salida (M)' : 'Silenciar salida (M)';
  }

  function toggleLocalMute() {
    localMuted = !localMuted;
    if (engine) engine.setLocalMuted(localMuted);
    updateMuteUi();
    updateLiveUi();
    toast(localMuted ? '🔇 Salida silenciada solo en esta pantalla' : '🔊 Salida activada', 1700);
  }

  function toggleFullscreen() {
    const doc = document;
    const root = document.documentElement;
    const fsEl = doc.fullscreenElement || doc.webkitFullscreenElement;
    try {
      if (fsEl) {
        const exit = doc.exitFullscreen || doc.webkitExitFullscreen;
        if (exit) {
          const p = exit.call(doc);
          if (p && p.catch) p.catch(() => {});
        }
      } else {
        const req = root.requestFullscreen || root.webkitRequestFullscreen;
        if (!req) {
          toast('Este navegador no permite pantalla completa', 1800);
          return;
        }
        const p = req.call(root);
        if (p && p.catch) p.catch(() => toast('No se pudo activar pantalla completa', 1800));
      }
    } catch (_) {
      toast('No se pudo cambiar a pantalla completa', 1800);
    }
  }

  function updateFullscreenUi() {
    const on = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
    el.fsBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    el.fsBtn.setAttribute('aria-label', on ? 'Salir de pantalla completa' : 'Pantalla completa');
    el.fsBtn.title = on ? 'Salir de pantalla completa (F)' : 'Pantalla completa (F)';
  }

  // -------------------------------------------------------------------------
  // Render de la interfaz
  // -------------------------------------------------------------------------
  function applyTheme(fx) {
    const root = document.documentElement.style;
    root.setProperty('--c1', fx.c1);
    root.setProperty('--c2', fx.c2);
    root.setProperty('--accent', fx.accent);
    document.body.dataset.effect = fx.id;
    theme.c1 = fx.c1;
    theme.c2 = fx.c2;
    theme.accent = fx.accent;
  }

  function buildDock() {
    const frag = document.createDocumentFragment();
    FX.EFFECTS.forEach((fx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'dock-item';
      btn.dataset.effect = fx.id;
      btn.style.setProperty('--d1', fx.c1);
      btn.style.setProperty('--d2', fx.c2);
      btn.setAttribute('aria-pressed', 'false');
      btn.setAttribute('aria-label', `${fx.name}: ${fx.tagline}`);
      btn.title = `${fx.name} · tecla ${EFFECT_KEY_LABEL[fx.id] || ''}`;

      const emoji = document.createElement('span');
      emoji.className = 'dock-emoji';
      emoji.setAttribute('aria-hidden', 'true');
      emoji.textContent = fx.emoji;

      const name = document.createElement('span');
      name.className = 'dock-name';
      name.textContent = fx.name;

      const key = document.createElement('span');
      key.className = 'dock-key';
      key.setAttribute('aria-hidden', 'true');
      key.textContent = EFFECT_KEY_LABEL[fx.id] || '';

      btn.append(emoji, name, key);
      btn.addEventListener('click', () => {
        changeEffect(fx.id);
      });
      frag.appendChild(btn);
    });
    el.fxDock.appendChild(frag);
  }

  function markDockActive(id) {
    el.fxDock.querySelectorAll('.dock-item').forEach((btn) => {
      const on = btn.dataset.effect === id;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function popTheme() {
    el.hero.classList.remove('theme-pop');
    // Forzar reinicio de la animación
    void el.hero.offsetWidth;
    el.hero.classList.add('theme-pop');
    clearTimeout(themeTimer);
    themeTimer = setTimeout(() => el.hero.classList.remove('theme-pop'), 620);
  }

  function computeParams(fx) {
    const items = [];
    switch (fx.id) {
      case 'autotune': {
        const note = FX.NOTES[Math.round(clamp(state.autotuneKey, 0, 11))] || 'Do';
        const scale = state.autotuneScale === 'minor' ? 'menor' : 'mayor';
        items.push({ label: 'Tonalidad', value: `${note} ${scale}` });
        items.push({ label: 'Corrección', value: `${Math.round(clamp(state.intensity, 0, 100))}%` });
        break;
      }
      case 'reverb':
        items.push({ label: 'Tamaño de sala', value: `${Math.round(state.reverbSize)}%` });
        break;
      case 'echo':
        items.push({ label: 'Tiempo', value: `${Math.round(state.echoTime)} ms` });
        items.push({ label: 'Repeticiones', value: `${Math.round(state.echoFeedback)}%` });
        break;
      case 'trap': {
        const note = FX.NOTES[Math.round(clamp(state.autotuneKey, 0, 11))] || 'Do';
        const scale = state.autotuneScale === 'minor' ? 'menor' : 'mayor';
        items.push({ label: 'Tonalidad', value: `${note} ${scale}` });
        items.push({ label: 'Retune', value: `${Math.round(clamp(state.trapSpeed, 6, 60))} ms` });
        items.push({ label: 'Dureza', value: `${Math.round(clamp(state.intensity, 0, 100))}%` });
        break;
      }
      case 'estadio':
        items.push({ label: 'Sala', value: 'Estadio' });
        items.push({ label: 'Eco', value: '340 ms' });
        break;
      case 'robot':
        items.push({ label: 'Frecuencia', value: `${Math.round(state.robotRate)} Hz` });
        break;
      case 'octavas':
        items.push({ label: 'Sombra', value: '−12 st' });
        break;
      case 'chipmunk':
        items.push({ label: 'Tono', value: `+${Math.round(state.chipmunkPitch)} st` });
        break;
      case 'monster':
        items.push({ label: 'Tono', value: `${Math.round(state.monsterPitch)} st` });
        break;
      case 'chorus':
        items.push({ label: 'Movimiento', value: `${Number(state.chorusRate).toFixed(2)} Hz` });
        break;
      case 'lofi':
        items.push({ label: 'Cinta', value: 'Cálida' });
        items.push({ label: 'Wow', value: '0.28 Hz' });
        break;
      default:
        break;
    }
    return items;
  }

  function renderParams(fx) {
    const items = computeParams(fx);
    const sig = `${fx.id}|${JSON.stringify(items)}`;
    if (sig === lastParamsSig) return;
    lastParamsSig = sig;
    el.fxParams.textContent = '';
    items.forEach((item, idx) => {
      const chip = document.createElement('div');
      chip.className = 'param-chip';
      chip.style.animationDelay = `${idx * 45}ms`;
      const label = document.createElement('span');
      label.className = 'p-label';
      label.textContent = item.label;
      const value = document.createElement('span');
      value.className = 'p-value';
      value.textContent = item.value;
      chip.append(label, value);
      el.fxParams.appendChild(chip);
    });
  }

  function renderState() {
    const fx = FX.getEffect(state.effect);
    const changed = fx.id !== renderedEffect;

    if (changed) {
      renderedEffect = fx.id;
      applyTheme(fx);
      markDockActive(fx.id);
      el.fxEmoji.textContent = fx.emoji;
      el.intensityLabel.textContent = fx.intensityLabel;
      if (elementVisible(el.audioGate) === false) popTheme();
    }

    el.fxTitle.textContent = fx.name;
    el.fxTagline.textContent = fx.tagline;
    el.fxDesc.textContent = fx.desc;
    document.title = `${fx.name} · VozTV`;

    const isOriginal = fx.id === 'original';
    el.fxMeters.hidden = isOriginal;
    el.fxOriginalNote.hidden = !isOriginal;

    if (!isOriginal) {
      const intensity = clamp(state.intensity, 0, 100);
      el.intensityValue.textContent = `${Math.round(intensity)}%`;
      el.intensityFill.style.width = `${intensity}%`;
      renderParams(fx);
    } else {
      lastParamsSig = '';
      el.fxParams.textContent = '';
    }

    if (el.fxDock) el.fxDock.classList.toggle('is-locked', Boolean(state.perMicFx));
    syncMixerUi();

    if (audioReady && engine) engine.syncState(state);
    updateLiveUi();
    if (TV_MODE) tvEnsureFocus();
  }

  /** Chips con el efecto que elige cada micrófono (modo perMicFx). */
  function renderMicFxRow() {
    if (!el.micFxRow) return;
    const show = state.perMicFx && wsConnected;
    el.micFxRow.hidden = !show;
    if (!show) return;
    const live = liveMics();
    el.micFxRow.textContent = '';
    if (!live.length) {
      const chip = document.createElement('span');
      chip.className = 'mic-fx-chip';
      chip.textContent = '🎤 Esperando micrófonos…';
      el.micFxRow.appendChild(chip);
      return;
    }
    live.forEach((m) => {
      const fx = FX.getEffect(m.fx && m.fx.effect);
      const chip = document.createElement('span');
      chip.className = 'mic-fx-chip';
      chip.textContent = `${m.name || 'Celular'} · ${fx.emoji} ${fx.name}`;
      el.micFxRow.appendChild(chip);
    });
  }

  function elementVisible(node) {
    return !!(node && !node.hidden && !node.classList.contains('is-hidden'));
  }

  function updateLiveUi() {
    const multi = state.multiMic;
    const live = multi ? liveMics() : null;
    const multiWho = live && live.length === 1
      ? (live[0].name || 'Celular')
      : live && live.length > 1 ? `${live.length} mics` : 'micrófono';
    const active = multi
      ? (live && live.length ? multiWho : null)
      : (activeName || (activeRemoteId !== null ? 'Celular' : null));
    let pillState = 'waiting';
    let pillText = 'Esperando micrófono';

    if (!wsConnected) {
      pillState = 'offline';
      pillText = everConnected ? 'Reconectando…' : 'Conectando…';
    } else if (multi) {
      const n = live ? live.length : 0;
      if (n === 0) {
        pillState = 'waiting';
        pillText = 'Esperando micrófono';
      } else if (!audioReady) {
        pillState = 'pending';
        pillText = `${multiWho} · activa el audio`;
      } else if (localMuted) {
        pillState = 'muted';
        pillText = `${multiWho} · salida silenciada`;
      } else if (state.muted) {
        pillState = 'muted';
        pillText = `${multiWho} · micrófono en silencio`;
      } else {
        pillState = 'live';
        pillText = `EN VIVO · ${multiWho}`;
      }
    } else if (activeRemoteId === null) {
      pillState = 'waiting';
      pillText = 'Esperando micrófono';
    } else if (streamWanted && !audioReady) {
      pillState = 'pending';
      pillText = `${active} · activa el audio`;
    } else if (!streamWanted) {
      pillState = 'pending';
      pillText = `${active} · conectando…`;
    } else if (localMuted) {
      pillState = 'muted';
      pillText = `${active} · salida silenciada`;
    } else if (state.muted) {
      pillState = 'muted';
      pillText = `${active} · micrófono en silencio`;
    } else {
      pillState = 'live';
      pillText = `EN VIVO · ${active}`;
    }

    el.livePill.dataset.state = pillState;
    el.liveText.textContent = pillText;
    el.qrPanel.classList.toggle('is-live', pillState === 'live' || pillState === 'pending' || pillState === 'muted');

    if (multi) {
      const n = live ? live.length : 0;
      el.statMic.textContent = n === 0 ? 'Ninguno' : (n === 1 && live[0].name ? live[0].name : `${n} activos`);
    } else {
      el.statMic.textContent = active || 'Ninguno';
    }
    el.statCount.textContent = remoteCount === 1 ? '1 conectado' : `${remoteCount} conectados`;

    if (el.multiBtn) {
      el.multiBtn.setAttribute('aria-pressed', multi ? 'true' : 'false');
      el.multiBtn.title = multi
        ? 'Varios micros: ON — todas las voces se mezclan (K)'
        : 'Varios micros: OFF — un solo micrófono a la vez (K)';
    }

    if (el.perMicBtn) {
      el.perMicBtn.setAttribute('aria-pressed', state.perMicFx ? 'true' : 'false');
      el.perMicBtn.title = state.perMicFx
        ? 'Efecto por micrófono: ON — cada celular elige el suyo (P)'
        : 'Efecto por micrófono: OFF — todos comparten el efecto (P)';
    }

    const streamVisible = streamWanted && streamRunning && !localMuted && audioReady;
    visualActive = streamVisible && wsConnected;

    renderMicFxRow();
    updateGateUi();
  }

  // -------------------------------------------------------------------------
  // Código QR
  // -------------------------------------------------------------------------
  let infoLoading = false;

  async function loadInfo() {
    if (infoLoading) return;
    infoLoading = true;
    try {
      const res = await fetch('/api/info', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const info = await res.json();
      if (!info || !info.remoteUrl || !info.qrSvg) throw new Error('Respuesta inválida');
      if (!qrInfo || qrInfo.remoteUrl !== info.remoteUrl) {
        qrInfo = info;
        qrFailed = false;
        el.qrBox.innerHTML = info.qrSvg;
        el.qrUrl.textContent = info.remoteUrl;
        el.qrUrl.title = info.remoteUrl;
      }
    } catch (err) {
      console.warn('[VozTV] No se pudo obtener /api/info:', err);
      if (!qrInfo) {
        qrFailed = true;
        el.qrBox.textContent = '';
        const box = document.createElement('div');
        box.className = 'qr-loading';
        box.textContent = 'No se pudo cargar el QR. Reintentando…';
        el.qrBox.appendChild(box);
        el.qrUrl.textContent = 'Sin conexión con el servidor';
      }
    } finally {
      infoLoading = false;
    }
  }

  // -------------------------------------------------------------------------
  // Visualizador (canvas a pantalla completa, detrás de la interfaz)
  // -------------------------------------------------------------------------
  const vctx = el.canvas ? el.canvas.getContext('2d') : null;

  function barCountFor(width) {
    if (width < 640) return 44;
    if (width < 1100) return 64;
    if (width < 1600) return 84;
    return 104;
  }

  function resizeCanvas() {
    if (!el.canvas || !vctx) return;
    const rect = el.canvas.getBoundingClientRect();
    viewW = Math.max(1, rect.width);
    viewH = Math.max(1, rect.height);
    viewDpr = Math.min(window.devicePixelRatio || 1, 2);
    const pw = Math.max(1, Math.round(viewW * viewDpr));
    const ph = Math.max(1, Math.round(viewH * viewDpr));
    if (el.canvas.width !== pw || el.canvas.height !== ph) {
      el.canvas.width = pw;
      el.canvas.height = ph;
    }
    vctx.setTransform(viewDpr, 0, 0, viewDpr, 0, 0);
    freqData = null;
    waveData = null;
    const bars = barCountFor(viewW);
    if (barSmooth.length !== bars) barSmooth = new Float32Array(bars);
  }

  function drawVisualizer(now) {
    requestAnimationFrame(drawVisualizer);
    if (!vctx || viewW < 2 || viewH < 2) return;

    const t = (now || performance.now()) / 1000;
    vctx.setTransform(viewDpr, 0, 0, viewDpr, 0, 0);
    vctx.clearRect(0, 0, viewW, viewH);

    const hasAnalyser = Boolean(engine && engine.analyser && audioReady);
    if (hasAnalyser) {
      const an = engine.analyser;
      if (!freqData || freqData.length !== an.frequencyBinCount) {
        freqData = new Uint8Array(an.frequencyBinCount);
      }
      if (!waveData || waveData.length !== an.fftSize) {
        waveData = new Uint8Array(an.fftSize);
      }
      an.getByteFrequencyData(freqData);
      an.getByteTimeDomainData(waveData);
    }

    const sigLive = hasAnalyser && visualActive;
    const dim = (localMuted || state.muted) ? 0.5 : 1;

    // --- Barras de espectro (crecen desde el borde inferior) ---
    const bars = barSmooth.length;
    if (bars > 0) {
      const margin = viewW * 0.03;
      const usable = Math.max(10, viewW - margin * 2);
      const gap = Math.max(2, usable / (bars * 4.4));
      const bw = Math.max(1.5, (usable - gap * (bars - 1)) / bars);
      const maxH = Math.min(viewH * 0.24, 230);
      const ctxRate = (engine && engine.ctx && engine.ctx.sampleRate) || SAMPLE_RATE;
      const nyquist = ctxRate / 2;
      const binHz = nyquist / (freqData ? freqData.length : 512);
      const minF = 42;
      const maxF = 8200;
      const ratio = maxF / minF;

      const grad = vctx.createLinearGradient(margin, 0, margin + usable, 0);
      grad.addColorStop(0, theme.c1);
      grad.addColorStop(0.5, theme.accent);
      grad.addColorStop(1, theme.c2);
      vctx.fillStyle = grad;

      for (let i = 0; i < bars; i++) {
        const phase = i * 0.36;
        const idle = 0.03
          + 0.022 * (0.5 + 0.5 * Math.sin(t * 1.05 + phase))
          + 0.012 * (0.5 + 0.5 * Math.sin(t * 0.62 + i * 0.81));
        let target;
        if (sigLive && freqData) {
          const f0 = minF * Math.pow(ratio, i / bars);
          const f1 = minF * Math.pow(ratio, (i + 1) / bars);
          let b0 = Math.max(1, Math.floor(f0 / binHz));
          let b1 = Math.max(b0 + 1, Math.ceil(f1 / binHz));
          b0 = Math.min(b0, freqData.length - 1);
          b1 = Math.min(b1, freqData.length);
          let peak = 0;
          let sum = 0;
          for (let b = b0; b < b1; b++) {
            const val = freqData[b];
            sum += val;
            if (val > peak) peak = val;
          }
          const avg = sum / Math.max(1, b1 - b0);
          const energy = Math.min(1, (avg * 0.55 + peak * 0.45) / 230);
          let v = Math.pow(energy, 1.45) * (0.78 + 0.48 * (i / bars));
          v = Math.min(1, v);
          target = Math.max(v, idle * 0.72);
        } else {
          target = idle * (sigLive ? 0.72 : 1);
        }

        const prev = barSmooth[i];
        const next = prev + (target - prev) * (target > prev ? 0.5 : 0.085);
        barSmooth[i] = next;
        const v = clamp(next, 0, 1);
        const h = 2 + v * maxH * dim;
        const x = margin + i * (bw + gap);
        const y = viewH - h - 1;
        const r = Math.min(bw / 2, 4, h / 2);

        vctx.globalAlpha = (0.13 + v * 0.5) * (0.7 + dim * 0.3);
        vctx.beginPath();
        vctx.moveTo(x, viewH);
        vctx.lineTo(x, y + r);
        vctx.quadraticCurveTo(x, y, x + r, y);
        vctx.lineTo(x + bw - r, y);
        vctx.quadraticCurveTo(x + bw, y, x + bw, y + r);
        vctx.lineTo(x + bw, viewH);
        vctx.closePath();
        vctx.fill();
      }
      vctx.globalAlpha = 1;
    }

    // --- Onda luminosa ---
    if (viewH > 260) {
      const baseY = viewH * 0.77;
      const amp = Math.min(viewH * 0.074, 60) * (sigLive ? 1 : 0.52) * (0.55 + dim * 0.45);
      const points = 190;
      vctx.beginPath();
      for (let i = 0; i <= points; i++) {
        const u = i / points;
        const x = -10 + (viewW + 20) * u;
        let yv;
        if (sigLive && waveData) {
          const idx = Math.min(waveData.length - 1, Math.floor(u * (waveData.length - 1)));
          const raw = (waveData[idx] - 128) / 128;
          yv = raw * 1.2 + Math.sin(t * 1.3 + u * 8) * 0.028;
        } else {
          yv = Math.sin(t * 1.2 + u * 7.2) * 0.42 + Math.sin(t * 0.78 - u * 11.5) * 0.22;
        }
        const y = baseY + clamp(yv, -1.6, 1.6) * amp;
        if (i === 0) vctx.moveTo(x, y);
        else vctx.lineTo(x, y);
      }

      const lineGrad = vctx.createLinearGradient(0, 0, viewW, 0);
      lineGrad.addColorStop(0, theme.c1);
      lineGrad.addColorStop(0.5, '#ffffff');
      lineGrad.addColorStop(1, theme.c2);
      vctx.strokeStyle = lineGrad;
      vctx.lineJoin = 'round';
      vctx.lineCap = 'round';

      // Halo
      vctx.globalAlpha = sigLive ? 0.14 : 0.075;
      vctx.lineWidth = 10;
      vctx.stroke();
      // Trazo
      vctx.globalAlpha = sigLive ? 0.64 : 0.32;
      vctx.lineWidth = sigLive ? 2.3 : 1.5;
      vctx.stroke();
      vctx.globalAlpha = 1;
    }
  }

  // -------------------------------------------------------------------------
  // Modo TV: navegación con control remoto básico (flechas + OK + Atrás)
  // -------------------------------------------------------------------------
  // Se activa en /tv, con ?tv=1 o al detectar un navegador de Smart TV;
  // ?tv=0 lo desactiva aunque la ruta sea /tv.
  const TV_UA_RE = /smarttv|smart-tv|smart tv|tizen|web0s|webos|netcast|hbbtv|android tv|googletv|google tv|bravia|aft[mbd]|firetv|fire tv|crkey|opera tv|viera|aquos|hisense|vidaa|coocaa|mibox|mitv|tv bro/i;
  const tvParams = new URLSearchParams(location.search);
  const tvUa = navigator.userAgent || '';
  const TV_MODE = tvParams.get('tv') === '1'
    || (tvParams.get('tv') !== '0' && (
      /\/tv\/?$/.test(location.pathname)
      || TV_UA_RE.test(tvUa)
      || (/Android/i.test(tvUa) && !/Mobile/i.test(tvUa))
    ));
  const TV_NAV_SELECTOR = 'button, input, select, a[href], [tabindex]';
  // Acciones que envía la pestaña "Control remoto" del celular.
  const TV_REMOTE_KEYS = {
    up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
    ok: 'Enter', back: 'Escape',
  };

  if (TV_MODE) {
    document.body.classList.add('tv-mode');
    document.documentElement.classList.add('tv-mode');
  }

  /** Traduce la tecla del control (webOS, Tizen, Android TV…) a una acción. */
  function tvKeyName(e) {
    const k = e.key || '';
    const code = e.keyCode || e.which || 0;
    if (k === 'ArrowLeft' || k === 'Left' || code === 37) return 'left';
    if (k === 'ArrowRight' || k === 'Right' || code === 39) return 'right';
    if (k === 'ArrowUp' || k === 'Up' || code === 38) return 'up';
    if (k === 'ArrowDown' || k === 'Down' || code === 40) return 'down';
    if (k === 'Enter' || k === 'Select' || k === 'Accept' || code === 13) return 'ok';
    if (k === ' ' || k === 'Spacebar' || k === 'Space' || code === 32) return 'space';
    if (k === 'Escape' || k === 'Esc' || k === 'GoBack' || k === 'BrowserBack' || k === 'Back' ||
      code === 27 || code === 461 || code === 10009 || code === 4) return 'back';
    if (k === 'Backspace' || code === 8) return 'backspace';
    if (!k || k === 'Unidentified' || k === 'Process') {
      // Teclas D-pad de Android TV (19–23) y Atrás (4) cuando el navegador no
      // traduce el nombre de la tecla.
      if (code === 21) return 'left';
      if (code === 22) return 'right';
      if (code === 19) return 'up';
      if (code === 20) return 'down';
      if (code === 23) return 'ok';
    }
    return null;
  }

  function tvIsTextEntry(node) {
    if (!node) return false;
    if (node.isContentEditable) return true;
    const tag = node.tagName;
    if (tag === 'TEXTAREA') return true;
    if (tag !== 'INPUT') return false;
    const t = String(node.type || 'text').toLowerCase();
    return t !== 'range' && t !== 'button' && t !== 'submit' && t !== 'checkbox' && t !== 'radio';
  }

  /**
   * Zona navegable actual: la portada, el panel de música abierto, el mezclador
   * o la pantalla principal. Así el control no se pierde detrás de un panel.
   */
  function tvScopeRoot() {
    if (gateIsOpen()) return el.audioGate;
    if (music.big) return el.musicDock;
    if (!el.musicDock.hidden && music.mode === 'full') return el.musicDock;
    if (!el.mixerDock.hidden) return el.mixerDock;
    return document;
  }

  function tvFocusables(root) {
    const scope = root || tvScopeRoot();
    const nodes = scope.querySelectorAll(TV_NAV_SELECTOR);
    const gateOpen = gateIsOpen();
    const out = [];
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i];
      if (n.disabled) continue;
      if (n.tabIndex < 0) continue;
      if (n.getAttribute('aria-hidden') === 'true') continue;
      if (n.closest('[hidden]')) continue;
      // La portada se desvanece con transition:visibility; mientras tanto sus
      // botones no deben ser navegables ni robar el foco.
      if (gateOpen) {
        if (n !== el.gateBtn) continue;
      } else if (el.audioGate.contains(n)) {
        continue;
      }
      const r = n.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      const cs = window.getComputedStyle(n);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      out.push(n);
    }
    return out;
  }

  function tvScrollTo(node) {
    try {
      node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } catch (_) {
      try { node.scrollIntoView(false); } catch (_) { /* ignorar */ }
    }
  }

  function tvFocusNode(node) {
    if (!node) return false;
    try {
      node.focus({ preventScroll: true });
    } catch (_) {
      try { node.focus(); } catch (_) { return false; }
    }
    tvScrollTo(node);
    // El panel de música crece después de enfocar (iframe de YouTube,
    // miniaturas): si el foco sigue ahí, lo volvemos a dejar a la vista.
    setTimeout(() => { if (document.activeElement === node) tvScrollTo(node); }, 180);
    setTimeout(() => { if (document.activeElement === node) tvScrollTo(node); }, 700);
    return document.activeElement === node;
  }

  /** Primer control útil según el contexto (portada, música, mezclador o dock). */
  function tvDefaultTarget() {
    if (gateIsOpen()) return el.gateBtn;
    const scope = tvScopeRoot();
    if (scope !== document) {
      const list = tvFocusables(scope);
      if (scope === el.musicDock) {
        if (music.big) return el.musicBigBtn || el.musicStopBtn || list[0] || null;
        if (music.mode === 'full') {
          const firstResult = el.musicResults.querySelector('.music-item');
          if (firstResult) return firstResult;
          if (el.musicQuery) return el.musicQuery;
        }
      }
      if (scope === el.mixerDock) return el.mixVoice || list[0] || null;
      return list[0] || null;
    }
    const activeFx = el.fxDock && el.fxDock.querySelector('.dock-item.is-active');
    if (activeFx) return activeFx;
    const list = tvFocusables(document);
    return list[0] || null;
  }

  /** Si el foco se perdió (elemento oculto o cerrado), lo devuelve a un sitio visible. */
  function tvEnsureFocus() {
    if (!TV_MODE) return;
    const active = document.activeElement;
    if (active && active !== document.body && tvFocusables().indexOf(active) !== -1) return;
    const target = tvDefaultTarget();
    if (target) tvFocusNode(target);
  }

  /** Navegación espacial: busca el control visible más cercano en esa dirección. */
  function tvMoveFocus(dir) {
    const list = tvFocusables();
    if (!list.length) return;
    const cur = document.activeElement;
    if (!cur || list.indexOf(cur) === -1) {
      const target = tvDefaultTarget();
      if (target && target !== cur) tvFocusNode(target);
      return;
    }
    const cr = cur.getBoundingClientRect();
    const cx = cr.left + cr.width / 2;
    const cy = cr.top + cr.height / 2;
    let best = null;
    let bestScore = Infinity;
    for (let i = 0; i < list.length; i += 1) {
      const n = list[i];
      if (n === cur) continue;
      const r = n.getBoundingClientRect();
      const nx = r.left + r.width / 2;
      const ny = r.top + r.height / 2;
      const dx = nx - cx;
      const dy = ny - cy;
      let primary = 0;
      let perp = 0;
      let overlap = 0;
      if (dir === 'left') {
        primary = -dx; perp = Math.abs(dy);
        overlap = Math.min(cr.bottom, r.bottom) - Math.max(cr.top, r.top);
      } else if (dir === 'right') {
        primary = dx; perp = Math.abs(dy);
        overlap = Math.min(cr.bottom, r.bottom) - Math.max(cr.top, r.top);
      } else if (dir === 'up') {
        primary = -dy; perp = Math.abs(dx);
        overlap = Math.min(cr.right, r.right) - Math.max(cr.left, r.left);
      } else {
        primary = dy; perp = Math.abs(dx);
        overlap = Math.min(cr.right, r.right) - Math.max(cr.left, r.left);
      }
      if (primary < 4) continue;
      // Si se solapan en el eje perpendicular (misma fila/columna) es el
      // candidato natural; si no, penalizamos la desviación lateral.
      const perpGap = overlap > 0 ? 0 : perp;
      const score = primary + perpGap * 2.2 + (overlap > 0 ? perp * 0.2 : 0);
      if (score < bestScore) {
        bestScore = score;
        best = n;
      }
    }
    if (best) tvFocusNode(best);
  }

  function tvAdjustRange(input, delta) {
    const min = Number(input.min === '' ? 0 : input.min);
    const max = Number(input.max === '' ? 100 : input.max);
    const step = Number(input.step) || 1;
    const cur = Number(input.value) || 0;
    const next = Math.min(max, Math.max(min, cur + delta * step * 5));
    if (next === cur) return;
    input.value = String(next);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function tvCycleSelect(select, dir) {
    const opts = Array.from(select.options).filter((o) => !o.disabled);
    if (!opts.length) return;
    let idx = opts.findIndex((o) => o.index === select.selectedIndex);
    if (idx < 0) idx = 0;
    const next = opts[(idx + dir + opts.length) % opts.length];
    select.selectedIndex = next.index;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  /** Atrás: cierra el panel o capa superior y devuelve el foco. */
  function tvHandleBack() {
    if (gateIsOpen()) return false;
    const active = document.activeElement;
    const inMusic = !!(active && el.musicDock.contains(active));
    const inMixer = !!(active && el.mixerDock.contains(active));

    if (music.big) {
      toggleMusicBig();
      tvFocusNode(el.musicBigBtn || el.musicStopBtn);
      return true;
    }
    if (!el.mixerDock.hidden && (inMixer || el.musicDock.hidden || music.mode !== 'full')) {
      setMixerOpen(false);
      return true;
    }
    if (!el.musicDock.hidden && music.mode === 'full') {
      closeMusicDock();
      return true;
    }
    if (!el.musicDock.hidden && inMusic) {
      tvFocusNode(el.musicBtn);
      return true;
    }
    if (!el.mixerDock.hidden) {
      setMixerOpen(false);
      return true;
    }
    return false;
  }

  /** Al abrir/cerrar/minimizar el modo música, reubica el foco en TV. */
  function tvOnMusicModeChange(prev, mode) {
    if (!TV_MODE || prev === mode) return;
    const active = document.activeElement;
    const wasInside = !!(active && el.musicDock.contains(active));
    if (mode === 'off') {
      if (wasInside || prev === 'full' || prev === 'mini') tvFocusNode(el.musicBtn);
      return;
    }
    if (mode === 'full') {
      const list = tvFocusables();
      if (list.indexOf(document.activeElement) === -1) {
        const target = tvDefaultTarget();
        if (target) tvFocusNode(target);
      }
      return;
    }
    if (mode === 'mini') {
      const list = tvFocusables();
      if (wasInside && list.indexOf(document.activeElement) === -1) tvFocusNode(el.musicBtn);
    }
  }

  function tvHandleKey(e) {
    const key = tvKeyName(e);
    if (!key) return;
    const target = document.activeElement && document.activeElement !== document.body
      ? document.activeElement : null;
    const textEntry = tvIsTextEntry(target);
    const isRange = !!target && target.tagName === 'INPUT' && String(target.type).toLowerCase() === 'range';
    const isSelect = !!target && target.tagName === 'SELECT';

    if (gateIsOpen()) {
      if (key === 'ok' || key === 'space') {
        e.preventDefault();
        if (!el.gateBtn.disabled) el.gateBtn.click();
      }
      return;
    }

    if (key === 'left' || key === 'right' || key === 'up' || key === 'down') {
      if (textEntry) {
        // Izquierda/derecha mueven el cursor dentro del texto; arriba/abajo salen.
        if (key === 'left' || key === 'right') return;
        e.preventDefault();
        tvMoveFocus(key);
        return;
      }
      if (isRange) {
        if (key === 'left' || key === 'right') {
          e.preventDefault();
          tvAdjustRange(target, key === 'right' ? 1 : -1);
          return;
        }
        e.preventDefault();
        tvMoveFocus(key);
        return;
      }
      if (isSelect) {
        if (key === 'left' || key === 'right') {
          e.preventDefault();
          tvCycleSelect(target, key === 'right' ? 1 : -1);
          return;
        }
        e.preventDefault();
        tvMoveFocus(key);
        return;
      }
      e.preventDefault();
      tvMoveFocus(key);
      return;
    }

    if (key === 'ok' || key === 'space') {
      if (textEntry) {
        // OK en el buscador lanza la búsqueda; en el resto, comportamiento nativo.
        if (key === 'ok' && target === el.musicQuery) {
          e.preventDefault();
          if (el.musicSearchBtn && !el.musicSearchBtn.disabled) el.musicSearchBtn.click();
        }
        return;
      }
      if (isRange) return;
      if (isSelect) {
        e.preventDefault();
        tvCycleSelect(target, 1);
        return;
      }
      e.preventDefault();
      if (target && typeof target.click === 'function') {
        target.click();
      } else {
        const def = tvDefaultTarget();
        if (def) tvFocusNode(def);
      }
      return;
    }

    if (key === 'back' || (key === 'backspace' && !textEntry)) {
      if (tvHandleBack()) e.preventDefault();
    }
  }

  // -------------------------------------------------------------------------
  // Control remoto desde el celular (pestaña "Control remoto")
  // -------------------------------------------------------------------------
  function tvRemoteText(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, 120);
  }

  /** Flechas, OK y Atrás enviados desde el celular: misma lógica que el control de TV. */
  function tvRemoteKey(action) {
    const key = TV_REMOTE_KEYS[action];
    if (!key) return false;
    const list = tvFocusables();
    if (action !== 'back' && list.length && list.indexOf(document.activeElement) === -1) {
      const def = tvDefaultTarget();
      if (def) tvFocusNode(def);
      if (action !== 'ok') return true;
    }
    tvHandleKey({ key, code: key, preventDefault() {} });
    return true;
  }

  /** Rellena el campo de texto activo o abre el buscador de música con el texto. */
  function tvRemoteType(text) {
    const value = tvRemoteText(text);
    if (!value) return false;
    let target = document.activeElement;
    const usable = tvIsTextEntry(target) && !target.disabled && !target.readOnly;
    if (!usable) {
      if (!el.mixerDock.hidden) setMixerOpen(false);
      if (music.big) {
        music.big = false;
        el.musicDock.dataset.big = 'false';
      }
      if (el.musicDock.hidden || music.mode !== 'full') setMusicMode('full');
      target = el.musicQuery;
      if (!gateIsOpen()) tvFocusNode(target);
    }
    if (!target) return false;
    if (target.isContentEditable) {
      target.textContent = value;
    } else {
      target.value = value;
      try { target.setSelectionRange(value.length, value.length); } catch (_) { /* ignorar */ }
    }
    target.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }

  /** Abre el modo música, escribe la búsqueda y la lanza en YouTube. */
  async function tvRemoteSearch(text) {
    const q = tvRemoteText(text);
    if (!q) return false;
    if (!el.mixerDock.hidden) setMixerOpen(false);
    if (music.big) {
      music.big = false;
      el.musicDock.dataset.big = 'false';
    }
    if (el.musicDock.hidden || music.mode !== 'full') setMusicMode('full');
    el.musicQuery.value = q;
    el.musicQuery.dispatchEvent(new Event('input', { bubbles: true }));
    if (!gateIsOpen()) tvFocusNode(el.musicQuery);
    await musicDoSearch(q);
    if (!gateIsOpen()) {
      const first = el.musicResults.querySelector('.music-item');
      tvFocusNode(first || el.musicQuery);
    }
    return true;
  }

  /** Atajo Música: abre el panel (o la lista) y enfoca lo primero útil. */
  function tvRemoteMusic() {
    if (!el.mixerDock.hidden) setMixerOpen(false);
    if (music.big) {
      music.big = false;
      el.musicDock.dataset.big = 'false';
    }
    if (el.musicDock.hidden || music.mode !== 'full') setMusicMode('full');
    if (!gateIsOpen()) {
      const first = el.musicResults.querySelector('.music-item');
      const target = music.playing
        ? (el.musicBigBtn || el.musicStopBtn)
        : (first || el.musicQuery);
      tvFocusNode(target);
    }
  }

  /** Atajo Mezclador: lo abre y enfoca Voz (minimiza música si estaba abierta). */
  function tvRemoteMixer() {
    if (!el.musicDock.hidden && music.mode === 'full') {
      if (music.big) {
        music.big = false;
        el.musicDock.dataset.big = 'false';
      }
      setMusicMode(music.playing ? 'mini' : 'off');
    }
    if (el.mixerDock.hidden) setMixerOpen(true);
    if (!gateIsOpen()) tvFocusNode(el.mixVoice || el.mixTrack || el.mixerCloseBtn);
  }

  function handleTvCtl(msg) {
    const action = String(msg.action || '');
    if (action === 'type') { tvRemoteType(msg.text); return; }
    if (action === 'search') { tvRemoteSearch(msg.text).catch(() => {}); return; }
    if (action === 'music') { tvRemoteMusic(); return; }
    if (action === 'mixer') { tvRemoteMixer(); return; }
    if (TV_REMOTE_KEYS[action]) tvRemoteKey(action);
  }

  // -------------------------------------------------------------------------
  // Atajos de teclado y eventos globales
  // -------------------------------------------------------------------------
  function gateIsOpen() {
    return elementVisible(el.audioGate);
  }

  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    // En modo TV el control remoto manda: flechas mueven el foco, OK activa
    // y Atrás cierra. Los atajos de teclado quedan para Mac/PC.
    if (TV_MODE) { tvHandleKey(e); return; }
    const target = e.target;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' || target.isContentEditable)) return;

    if (gateIsOpen()) {
      if ((e.key === 'Enter' || e.key === ' ') && document.activeElement !== el.gateBtn) {
        e.preventDefault();
        el.gateBtn.click();
      }
      return;
    }

    const raw = e.key;
    const key = raw.length === 1 ? raw.toLowerCase() : raw;

    if (raw === 'Escape') {
      if (music.big) { e.preventDefault(); toggleMusicBig(); return; }
      if (music.mode !== 'off') { e.preventDefault(); closeMusicDock(); return; }
    }

    if (KEY_TO_EFFECT[key]) {
      e.preventDefault();
      changeEffect(KEY_TO_EFFECT[key]);
      return;
    }
    switch (raw) {
      case 'ArrowLeft':
        e.preventDefault();
        adjustIntensity(-5);
        break;
      case 'ArrowRight':
        e.preventDefault();
        adjustIntensity(5);
        break;
      case 'ArrowUp':
        e.preventDefault();
        cycleEffect(-1);
        break;
      case 'ArrowDown':
        e.preventDefault();
        cycleEffect(1);
        break;
      default:
        break;
    }
    if (key === 'm') {
      e.preventDefault();
      toggleLocalMute();
    } else if (key === 'f') {
      e.preventDefault();
      toggleFullscreen();
    } else if (key === 'k') {
      e.preventDefault();
      toggleMultiMic();
    } else if (key === 's') {
      e.preventDefault();
      toggleMusicDock();
    } else if (key === 'p') {
      e.preventDefault();
      togglePerMicFx();
    } else if (key === 'v') {
      e.preventDefault();
      toggleMixer();
    }
  });

  el.gateBtn.addEventListener('click', () => { initAudio(); });
  el.muteBtn.addEventListener('click', toggleLocalMute);
  el.fsBtn.addEventListener('click', toggleFullscreen);
  if (el.multiBtn) el.multiBtn.addEventListener('click', toggleMultiMic);
  if (el.musicBtn) el.musicBtn.addEventListener('click', toggleMusicDock);
  if (el.musicForm) el.musicForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const q = String(el.musicQuery.value || '').trim();
    if (!q) { el.musicStatus.textContent = 'Escribe el nombre de una canción.'; return; }
    musicDoSearch(q);
  });
  if (el.musicStopBtn) el.musicStopBtn.addEventListener('click', musicStop);
  if (el.musicVol) el.musicVol.addEventListener('input', () => {
    const v = Number(el.musicVol.value);
    if (el.mixTrack) el.mixTrack.value = String(v);
    if (el.mixTrackVal) el.mixTrackVal.textContent = `${v}%`;
    applyTrackVolumeTo(v);
    sendPatch({ musicVolume: v });
  });
  if (el.mixBtn) el.mixBtn.addEventListener('click', toggleMixer);
  if (el.mixerCloseBtn) el.mixerCloseBtn.addEventListener('click', () => setMixerOpen(false));
  if (el.mixVoice) el.mixVoice.addEventListener('input', () => {
    const v = Number(el.mixVoice.value);
    el.mixVoiceVal.textContent = `${v}%`;
    sendPatch({ outputVolume: v });
  });
  if (el.mixTrack) el.mixTrack.addEventListener('input', () => {
    const v = Number(el.mixTrack.value);
    el.mixTrackVal.textContent = `${v}%`;
    if (el.musicVol) el.musicVol.value = String(v);
    applyTrackVolumeTo(v);
    sendPatch({ musicVolume: v });
  });
  if (el.musicQuality) el.musicQuality.addEventListener('change', () => musicApplyQuality(music.api));
  if (el.musicBigBtn) el.musicBigBtn.addEventListener('click', toggleMusicBig);
  if (el.musicOpenYtBtn) el.musicOpenYtBtn.addEventListener('click', () => {
    const id = music.playing && music.playing.id;
    if (id) window.open(`https://www.youtube.com/watch?v=${encodeURIComponent(id)}`, '_blank', 'noopener');
  });
  if (el.perMicBtn) el.perMicBtn.addEventListener('click', togglePerMicFx);
  if (el.musicMinBtn) el.musicMinBtn.addEventListener('click', () => setMusicMode(music.playing ? 'mini' : 'off'));
  if (el.musicCloseBtn) el.musicCloseBtn.addEventListener('click', closeMusicDock);

  document.addEventListener('fullscreenchange', updateFullscreenUi);
  document.addEventListener('webkitfullscreenchange', updateFullscreenUi);

  // Cualquier toque reanuda el AudioContext si el navegador lo suspendió.
  document.addEventListener('pointerdown', resumeAudioIfNeeded, { passive: true });
  document.addEventListener('keydown', resumeAudioIfNeeded);

  window.addEventListener('resize', resizeCanvas);
  window.addEventListener('orientationchange', () => setTimeout(resizeCanvas, 220));
  window.addEventListener('pageshow', () => {
    resizeCanvas();
    resumeAudioIfNeeded();
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      resizeCanvas();
      resumeAudioIfNeeded();
      loadInfo();
      if (!ws && !reconnectTimer) connect();
    }
  });

  // -------------------------------------------------------------------------
  // Arranque
  // -------------------------------------------------------------------------
  // Al cerrar/recargar la pantalla, cerrar los canales directos para que los
  // celulares pasen al respaldo WebSocket y vuelvan a negociar al instante.
  window.addEventListener('pagehide', closeAllRtcPeers);
  buildDock();
  updateMuteUi();
  updateFullscreenUi();
  loadInfo();
  resizeCanvas();
  renderState();
  requestAnimationFrame(drawVisualizer);
  connect();

  // Gancho de diagnóstico (solo con ?debug=1 en la URL): inspección desde consola.
  if (new URLSearchParams(location.search).has('debug')) {
    window.__vozHost = {
      get engine() { return engine; },
      get state() { return state; },
      get audioReady() { return audioReady; },
      get streamWanted() { return streamWanted; },
      get streamRunning() { return streamRunning; },
      get activeRemoteId() { return activeRemoteId; },
      get activeName() { return activeName; },
      get remoteCount() { return remoteCount; },
      get mics() { return mics; },
      get music() { return { mode: music.mode, playing: music.playing, big: music.big, usingApi: music.usingApi }; },
      get mixerOpen() { return el.mixerDock ? !el.mixerDock.hidden : false; },
      get wsConnected() { return wsConnected; },
      get localMuted() { return localMuted; },
      get rtcPeers() {
        return Array.from(rtcPeers.values()).map((p) => ({
          id: p.remoteId, seq: p.seq, open: p.open,
          pc: p.pc ? p.pc.connectionState : null,
          dc: p.dc ? p.dc.readyState : null,
        }));
      },
      get rtcDirectIds() { return Array.from(rtcDirectIds); },
      get rtcPackets() { return rtcPackets; },
      get remoteRates() { return Object.fromEntries(remoteRates); },
      get tvMode() { return TV_MODE; },
      get focusId() {
        const a = document.activeElement;
        if (!a || a === document.body) return null;
        return a.id || a.dataset.effect || a.className || a.tagName;
      },
    };
  }

  // Reintento periódico del QR (por si cambia la IP local) y foco en el botón.
  setInterval(() => { if (!document.hidden) loadInfo(); }, 25000);
  setTimeout(() => {
    if (gateIsOpen()) {
      try { el.gateBtn.focus({ preventScroll: true }); } catch (_) { /* ignorar */ }
    }
  }, 120);
})();
