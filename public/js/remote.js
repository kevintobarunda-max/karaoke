/* ==========================================================================
   VozTV · Control remoto del celular
   - Captura el micrófono y envía PCM Int16 mono a 48 kHz por WebSocket/WebRTC.
   - Controla efectos/ajustes de la pantalla grande en tiempo real.
   ========================================================================== */
(function () {
  'use strict';

  const FX = window.VozFx;
  const PCM_RATE = 48000;
  // Bloques de 256 muestras a 48 kHz = 5,33 ms: la misma latencia de
  // captura que antes pero con el doble de fidelidad (banda hasta 24 kHz).
  // Son ~188 paquetes/s de 512 bytes.
  const CHUNK = 256;
  const TARGET_RATE = PCM_RATE; // alias heredado
  const WAVE_COLS = 44;
  // Columnas que avanzamos por cada 1024 muestras recibidas: mantiene la misma
  // velocidad de scroll aunque cambie el tamaño de bloque (CHUNK).
  const WAVE_PUSH = 6;
  // Cola de envío acotada para no acumular retardo: si el Wi-Fi se congestiona
  // (bufferedAmount alto en el WS), solo se retienen unos pocos bloques y, al
  // superar el tope, se descarta el audio más viejo. Antes se retenía hasta
  // ~1,7 s (64 KB + 192 bloques), lo que se oía como un desfase enorme cuando
  // la red iba justa; para monitoreo en vivo es mejor saltar un bloque que
  // arrastrar audio atrasado.
  const SENDQ_MAX = 4;
  // 12 KB ≈ 125 ms de audio a 48 kHz: deja colchón al TCP para absorber
  // ráfagas sin descartar bloques (antes se tiraban bloques con solo 32 ms).
  const WS_BACKPRESSURE = 12288;
  // DataChannel fiable y ordenado: SCTP reintenta los bloques perdidos en
  // pocos ms (LAN) y nunca llegan desordenados, así no hay huecos metálicos.
  const DC_BACKPRESSURE = 32768;
  // En la nube (Cloudflare) el servidor pide agrupar varios bloques en un solo
  // mensaje WebSocket (menos mensajes = menos cuota del Durable Object y menos
  // sobrecarga). En local llega batchBlocks=1 y se envía cada bloque al instante.
  let sendBatch = 1;
  let pendingPcm = [];

  const DEFAULT_STATE = {
    effect: 'original', intensity: 70, reverbSize: 55, echoTime: 280, echoFeedback: 38,
    autotuneKey: 0, autotuneScale: 'major', chipmunkPitch: 7, monsterPitch: -6,
    robotRate: 45, chorusRate: 0.45, trapSpeed: 14, inputGain: 100, outputVolume: 85,
    musicVolume: 80,
    muted: false, multiMic: false, perMicFx: false,
  };

  // Claves del "modo de voz" que este celular elige para sí mismo (perMicFx).
  const FX_UI_KEYS = [
    'effect', 'intensity', 'reverbSize', 'echoTime', 'echoFeedback',
    'autotuneKey', 'autotuneScale', 'chipmunkPitch', 'monsterPitch',
    'robotRate', 'chorusRate', 'trapSpeed',
  ];

  function pickFx(s) {
    const out = {};
    for (const k of FX_UI_KEYS) if (s && s[k] !== undefined) out[k] = s[k];
    return out;
  }

  const CHIPS = {
    original: 'Sin efecto', autotune: 'Afinación', reverb: 'Espacio', echo: 'Repetición',
    robot: 'Metálico', chipmunk: 'Agudo', monster: 'Grave', chorus: 'Multi-voz',
    megaphone: 'Saturado', telephone: 'Lo-fi', distortion: 'Overdrive',
  };

  const $ = (id) => document.getElementById(id);
  const el = {
    connChip: $('connChip'), connText: $('connText'),
    effectTitle: $('effectTitle'), effectTagline: $('effectTagline'),
    micToggle: $('micToggle'), liveBadge: $('liveBadge'), liveText: $('liveText'),
    wave: $('remoteWave'), levelReadout: $('levelReadout'),
    startCard: $('startCard'), enableBtn: $('enableBtn'), enableBtnText: $('enableBtnText'),
    startStatus: $('startStatus'), micError: $('micError'),
    controls: $('controls'), fxGrid: $('fxGrid'),
    noParams: $('noParams'), paramList: $('paramList'), fxParams: $('fxParams'),
    paramsIcon: $('paramsIcon'), paramsTitle: $('paramsTitle'), paramsChip: $('paramsChip'),
    intensityLabel: $('intensityLabel'), intensityValue: $('intensityValue'),
    intensity: $('intensity'), extraControls: $('extraControls'),
    moreSettings: $('moreSettings'), resetBtn: $('resetBtn'),
    footMode: $('footMode'), modeChip: $('modeChip'),
    overlay: $('takeoverOverlay'), reclaimBtn: $('reclaimBtn'), dismissOverlayBtn: $('dismissOverlayBtn'),
    toast: $('toast'),
    tabMicBtn: $('tabMicBtn'), tabControlBtn: $('tabControlBtn'),
    panelMic: $('panelMic'), panelControl: $('panelControl'),
    rcStatus: $('rcStatus'), rcStatusText: $('rcStatusText'),
    rcText: $('rcText'), rcTypeForm: $('rcTypeForm'),
    rcTypeBtn: $('rcTypeBtn'), rcSearchBtn: $('rcSearchBtn'),
    brandSub: $('brandSub'),
  };

  // -------------------------------------------------------------------------
  // Estado local
  // -------------------------------------------------------------------------
  let ws = null;
  let wsConnected = false;
  let reconnectTimer = null;
  let reconnectDelay = 500;
  let myId = null;
  let everConnected = false;
  let hostOnline = false;
  let activeRemoteId = null;
  let activeName = null;
  let remoteCount = 0;
  let state = { ...DEFAULT_STATE };

  let micEnabled = false;
  let wantStream = false;
  let enabling = false;
  let claimPendingUntil = 0;
  let claimTimer = null;
  let lastMicError = '';
  let pausedByTakeover = false;
  let myMicOn = false;     // Este celular está en la mezcla (modo "varios micros")
  let micMuted = false;    // Silencio individual de este celular (modo karaoke)
  let renderedEffect = null;
  let activeParam = null;
  let activeParamTimer = null;
  let activeTab = 'mic';

  const audio = {
    ctx: null, stream: null, source: null, node: null, sink: null, track: null,
    usingWorklet: false, starting: false,
  };

  // --- Audio directo por WebRTC (DataChannel) ---
  // Si el celular y la pantalla están en la misma red, el PCM va directo por
  // aquí (~1 ms) en vez de dar la vuelta por Internet (~100–400 ms en la
  // nube). El WebSocket queda como respaldo y para la señalización/control.
  const rtc = {
    allowed: false,      // el servidor anunció soporte en el welcome
    pc: null,
    dc: null,
    state: 'off',        // off | connecting | connected
    active: false,       // el audio va por DataChannel (si no, por WebSocket)
    seq: 0,
    attempt: 0,
    sent: 0,             // diagnóstico: bloques PCM enviados por DataChannel
    retryTimer: null,
    answerTimer: null,
    disconnectTimer: null,
  };

  // Visualización
  const waveData = new Float32Array(WAVE_COLS);
  const waveShow = new Float32Array(WAVE_COLS);
  let waveAcc = 0;
  const sendQ = [];       // Bloques PCM en espera por congestión de la red
  let wakeLock = null;    // Mantiene la pantalla despierta mientras se canta
  let lastLevel = 0;
  let levelSmooth = 0;
  let idlePhase = 0;
  let lastLevelDraw = 0;
  let themeColors = { g1: '#1ee3ff', g2: '#4f7cff', accent: '#63e6ff' };
  let canvasW = 0, canvasH = 0, canvasDpr = 1;
  let toastTimer = null;

  // -------------------------------------------------------------------------
  // Utilidades
  // -------------------------------------------------------------------------
  function normalizeState(raw) {
    const s = { ...DEFAULT_STATE };
    if (raw && typeof raw === 'object') {
      Object.keys(DEFAULT_STATE).forEach((k) => {
        if (raw[k] !== undefined && raw[k] !== null) s[k] = raw[k];
      });
    }
    if (!FX.getEffect(s.effect) || !FX.BY_ID[s.effect]) s.effect = 'original';
    return s;
  }

  function deviceName() {
    const ua = navigator.userAgent || '';
    if (/iPhone/i.test(ua)) return 'iPhone';
    if (/iPad/i.test(ua)) return 'iPad';
    if (/Android/i.test(ua)) {
      const m = ua.match(/Android[^;]*;\s*([^;)]+?)(?:\s+Build|\))/i);
      const model = m && m[1] ? m[1].trim() : '';
      if (model && model.length >= 2 && model.length <= 18 && !/^[a-z]{2}-/i.test(model)) return 'Android ' + model;
      return 'Android';
    }
    if (/Macintosh/i.test(ua)) return 'Mac';
    return 'Celular';
  }

  function toast(text, ms) {
    el.toast.textContent = text;
    el.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('show'), ms || 2600);
  }

  function buzz(ms) {
    try {
      if (!navigator.vibrate) return;
      // En Android, vibrate solo se permite tras un toque real del usuario;
      // si la página aún no tuvo interacción, ni siquiera lo intentamos.
      if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
      navigator.vibrate(ms || 8);
    } catch (_) { /* sin vibración */ }
  }

  function wsOpen() {
    return !!(ws && ws.readyState === WebSocket.OPEN);
  }

  function claimPending() {
    return Date.now() < claimPendingUntil;
  }

  function flags() {
    const connected = wsConnected && wsOpen();
    const pending = claimPending();
    if (state.multiMic) {
      // Modo karaoke: quien activa su micrófono se suma a la mezcla y se
      // queda, aunque haya otros celulares cantando a la vez.
      const healthy = micEnabled && wantStream && connected && hostOnline;
      const isLive = healthy && myMicOn && !micMuted;
      const isPendingClaim = healthy && !myMicOn && pending;
      return { connected, pending, healthy, isLive, isPendingClaim, lostMic: false };
    }
    const healthy = micEnabled && wantStream && !state.muted && connected && hostOnline;
    const isLive = healthy && activeRemoteId === myId;
    const isPendingClaim = healthy && activeRemoteId !== myId && pending;
    const lostMic = healthy && activeRemoteId !== myId && !pending;
    return { connected, pending, healthy, isLive, isPendingClaim, lostMic };
  }

  function isLiveNow() {
    return flags().isLive;
  }

  // -------------------------------------------------------------------------
  // WebSocket
  // -------------------------------------------------------------------------
  function connect() {
    clearTimeout(reconnectTimer);
    updateConnUi();
    let sock;
    try {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      sock = new WebSocket(`${proto}//${location.host}/ws?role=remote&name=${encodeURIComponent(deviceName())}&pcm=${PCM_RATE}`);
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
      sendQ.length = 0;   // La conexión nueva parte limpia
      pendingPcm = [];
      updateUi();
    };
    sock.onmessage = (ev) => {
      if (ws !== sock) return;
      if (typeof ev.data !== 'string') return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (msg && typeof msg === 'object') handleMessage(msg);
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      ws = null;
      wsConnected = false;
      activeRemoteId = null;
      pendingPcm = [];
      stopRtc(false);
      claimPendingUntil = 0;
      clearTimeout(claimTimer);
      scheduleReconnect();
      updateUi();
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

  function sendJson(obj) {
    if (!wsOpen()) return false;
    try { ws.send(JSON.stringify(obj)); return true; } catch (_) { return false; }
  }

  /** Lee el estado del micrófono de este celular en la lista del servidor. */
  function applyMicsInfo(list) {
    if (!Array.isArray(list)) return;
    const me = list.find((m) => m && m.id === myId);
    myMicOn = Boolean(me && me.on);
    micMuted = Boolean(me && me.muted);
    if (me && me.fx && state.perMicFx) {
      // En modo "cada micrófono elige", el efecto que se muestra es el mío.
      Object.assign(state, pickFx(me.fx));
    }
  }

  function handleMessage(msg) {
    switch (msg.type) {
      case 'welcome': {
        myId = msg.id;
        sendBatch = Math.max(1, Math.min(8, Math.round(Number(msg.batchBlocks) || 1)));
        pendingPcm = [];
        rtc.allowed = msg.rtc === true && !!rtcCtor();
        state = normalizeState(msg.state);
        hostOnline = Boolean(msg.hostOnline);
        remoteCount = Number(msg.remoteCount) || 0;
        activeRemoteId = msg.activeRemoteId;
        activeName = msg.activeName || null;
        applyMicsInfo(msg.mics);
        claimPendingUntil = 0;
        clearTimeout(claimTimer);
        renderState();
        // Tras una reconexión, si el usuario quería transmitir, reclamamos.
        const mutedNow = state.multiMic ? micMuted : state.muted;
        if (micEnabled && wantStream && !mutedNow && hostOnline) {
          sendClaim();
          updateUi();
        }
        // Tras conectar (o reconectar) el WebSocket, preparar el audio directo.
        if (!hostOnline) {
          stopRtc(false);
        } else if (micEnabled) {
          rtc.attempt = 0;
          ensureRtc();
        }
        break;
      }
      case 'presence': {
        const prevActive = activeRemoteId;
        const wasHostOnline = hostOnline;
        hostOnline = Boolean(msg.hostOnline);
        remoteCount = Number(msg.remoteCount) || 0;
        activeRemoteId = msg.activeRemoteId;
        activeName = msg.activeName || null;
        applyMicsInfo(msg.mics);
        if (!hostOnline) {
          if (wasHostOnline || rtc.pc) stopRtc(false);
        } else if (micEnabled && (!wasHostOnline || (!rtc.pc && !rtc.retryTimer))) {
          if (!wasHostOnline) rtc.attempt = 0;
          ensureRtc();
        }
        // Si la pantalla vuelve a conectarse después que este celular,
        // reclamamos el micrófono que el usuario ya tenía activo.
        if (!wasHostOnline && hostOnline && micEnabled && wantStream && !claimPending()) {
          if (state.multiMic) {
            if (!micMuted && !myMicOn) sendClaim();
          } else if (!state.muted && activeRemoteId !== myId) {
            sendClaim();
          }
        }
        renderState();

        if (state.multiMic) {
          // Modo karaoke: no hay "toma de micrófono". Si ya no estamos en la
          // mezcla (p. ej. la pantalla volvió a un solo micrófono), paramos
          // con calma y avisamos.
          if (pausedByTakeover) {
            pausedByTakeover = false;
            hideOverlay();
          }
          if (!myMicOn && micEnabled && wantStream && !claimPending()) {
            wantStream = false;
            toast('La pantalla ya no mezcla este micrófono. Toca el orbe para volver a unirte.');
          }
        } else if (activeRemoteId === myId) {
          claimPendingUntil = 0;
          clearTimeout(claimTimer);
          if (pausedByTakeover) {
            pausedByTakeover = false;
            hideOverlay();
          }
        } else if (
          micEnabled && wantStream && !state.muted && hostOnline &&
          prevActive === myId && !claimPending()
        ) {
          // Otro dispositivo reclamó el micrófono: pausamos y avisamos.
          wantStream = false;
          pausedByTakeover = true;
          showOverlay();
        }
        updateUi();
        break;
      }
      case 'state': {
        const wasMulti = state.multiMic;
        const keepFx = state.perMicFx ? pickFx(state) : null;
        state = normalizeState(msg.state);
        // En modo por-micrófono el efecto global no nos pisa: mandamos el nuestro.
        if (keepFx) Object.assign(state, keepFx);
        if (state.multiMic && !wasMulti && pausedByTakeover) {
          // Pasó a modo varios micros: ya no hay nadie que "tomó" el micro.
          pausedByTakeover = false;
          hideOverlay();
          toast('Modo varios micros: toca el orbe para sumarte al mix');
        }
        if (activeRemoteId === myId) {
          claimPendingUntil = 0;
          clearTimeout(claimTimer);
        }
        renderState();
        break;
      }
      case 'rtc': {
        const d = msg.data;
        if (!d || d.kind !== 'answer' || typeof d.sdp !== 'string') break;
        if (Number(d.seq) !== rtc.seq) break; // respuesta de una conexión anterior
        const pc = rtc.pc;
        if (!pc || rtc.state === 'connected') break;
        pc.setRemoteDescription({ type: 'answer', sdp: d.sdp }).catch(() => {
          if (rtc.pc === pc) rtcDown();
        });
        break;
      }
      case 'pong':
      default:
        break;
    }
  }

  function sendClaim() {
    if (!wsOpen()) return false;
    claimPendingUntil = Date.now() + 2000;
    clearTimeout(claimTimer);
    claimTimer = setTimeout(onClaimTimeout, 2150);
    const ok = sendJson({ type: 'claim', pcmRate: PCM_RATE });
    if (ok) updateUi();
    return ok;
  }

  function onClaimTimeout() {
    claimPendingUntil = 0;
    updateUi();
    const f = flags();
    if (micEnabled && wantStream && !state.muted && f.connected && hostOnline && activeRemoteId !== myId) {
      toast('No se pudo tomar el micrófono. Toca el botón para reintentar.');
    }
  }

  function sendPatch(patch) {
    if (!wsOpen()) { toast('Sin conexión con la pantalla. Reintentando…'); return false; }
    return sendJson({ type: 'state', patch });
  }

  // -------------------------------------------------------------------------
  // Pestaña "Control remoto": flechas, OK, Atrás, atajos y teclado
  // -------------------------------------------------------------------------
  function sendControl(action, text) {
    if (!wsOpen()) { toast('Sin conexión con la pantalla. Reintentando…'); return false; }
    if (!hostOnline) { toast('Abre VozTV en la TV o la Mac. La pantalla no está conectada.'); return false; }
    const msg = { type: 'tvctl', action };
    if (text !== undefined) msg.text = text;
    const ok = sendJson(msg);
    if (ok) buzz(action === 'ok' ? 9 : 5);
    else toast('No se pudo enviar el control. Reintentando…');
    return ok;
  }

  function setTab(name) {
    activeTab = name === 'control' ? 'control' : 'mic';
    const isControl = activeTab === 'control';
    if (el.panelMic && el.panelControl) {
      el.panelMic.hidden = isControl;
      el.panelControl.hidden = !isControl;
      el.tabMicBtn.classList.toggle('is-active', !isControl);
      el.tabControlBtn.classList.toggle('is-active', isControl);
      el.tabMicBtn.setAttribute('aria-selected', isControl ? 'false' : 'true');
      el.tabControlBtn.setAttribute('aria-selected', isControl ? 'true' : 'false');
      el.tabMicBtn.tabIndex = isControl ? -1 : 0;
      el.tabControlBtn.tabIndex = isControl ? 0 : -1;
    }
    if (el.brandSub) el.brandSub.textContent = isControl ? 'CONTROL REMOTO' : 'MICRÓFONO';
    if (!isControl) requestAnimationFrame(resizeCanvas);
    window.scrollTo(0, 0);
  }

  function updateRcUi() {
    if (!el.rcStatus || !el.rcStatusText) return;
    let stateName = 'online';
    let text = 'Pantalla conectada. Usa las flechas o escribe abajo.';
    if (!wsConnected) {
      stateName = 'offline';
      text = 'Reconectando con la pantalla…';
    } else if (!hostOnline) {
      stateName = 'waiting';
      text = 'Abre VozTV en la TV o la Mac. Este control se conectará solo.';
    }
    el.rcStatus.dataset.state = stateName;
    el.rcStatusText.textContent = text;
  }

  // -------------------------------------------------------------------------
  // Micrófono: permiso, AudioContext, captura
  // -------------------------------------------------------------------------
  function describeMicError(err) {
    const name = (err && err.name) || '';
    switch (name) {
      case 'NotAllowedError':
      case 'PermissionDeniedError':
      case 'SecurityError':
        return 'Permiso de micrófono denegado. Toca el candado o "aA" junto a la dirección, permite el Micrófono y vuelve a intentarlo.';
      case 'NotFoundError':
      case 'DevicesNotFoundError':
        return 'No se encontró un micrófono en este dispositivo.';
      case 'NotReadableError':
      case 'TrackStartError':
        return 'El micrófono está ocupado por otra aplicación o no se pudo iniciar. Ciérrala e inténtalo de nuevo.';
      case 'OverconstrainedError':
        return 'Tu micrófono no admite la configuración solicitada. Recarga la página e inténtalo otra vez.';
      case 'AbortError':
        return 'La activación del micrófono se interrumpió. Inténtalo de nuevo.';
      default:
        return 'No se pudo activar el micrófono. Revisa el permiso del navegador e inténtalo de nuevo.' + (name ? ` (${name})` : '');
    }
  }

  function setMicError(text) {
    lastMicError = text || '';
    el.micError.textContent = lastMicError;
    el.micError.hidden = !lastMicError;
  }

  function newAudioContext() {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) throw new Error('AudioContext no disponible');
    try {
      return new Ctor({ sampleRate: PCM_RATE, latencyHint: 'interactive' });
    } catch (_) {
      return new Ctor();
    }
  }

  /** Reanuda un AudioContext sin bloquearse si el navegador deja la promesa pendiente. */
  function resumeBounded(ctx, ms) {
    if (!ctx || ctx.state === 'running') return Promise.resolve();
    let p;
    try { p = ctx.resume(); } catch (_) { return Promise.resolve(); }
    return Promise.race([
      Promise.resolve(p).catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, ms || 400)),
    ]);
  }

  async function enableMic() {
    if (enabling || micEnabled) return;

    if (!window.isSecureContext) {
      setMicError('Esta página no se abrió como conexión segura (HTTPS). Vuelve a escanear el QR y acepta el aviso del certificado para habilitar el micrófono.');
      updateUi();
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setMicError('Este navegador no permite usar el micrófono desde la web. Prueba con Safari, Chrome o Firefox actualizados.');
      updateUi();
      return;
    }
    if (!wsOpen() || !hostOnline) {
      toast('Abre primero la pantalla de VozTV en tu Mac o TV.');
      updateUi();
      return;
    }

    enabling = true;
    setMicError('');
    // Aprovechar el tiempo del permiso de micrófono para negociar el canal
    // directo: cuando el usuario concede el permiso, el audio ya va por LAN.
    rtc.attempt = 0;
    ensureRtc();
    let ctx = null;
    let stream = null;
    try {
      // Crear/reanudar el AudioContext dentro del gesto del usuario mejora la
      // compatibilidad con iOS cuando luego se muestra el permiso.
      ctx = newAudioContext();
      await resumeBounded(ctx, 300);
      updateUi();

      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1,
          sampleRate: { ideal: PCM_RATE },
        },
        video: false,
      });

      await startAudioPipeline(stream, ctx);

      micEnabled = true;
      wantStream = true;
      pausedByTakeover = false;
      hideOverlay();
      enabling = false;
      sendClaim();
      rtc.attempt = 0;
      ensureRtc();
      renderState();
      updateUi();
    } catch (err) {
      enabling = false;
      stopRtc(true);
      if (audio.ctx) cleanupAudio();
      else if (ctx) { try { ctx.close(); } catch (_) { /* ignorar */ } }
      if (stream) { try { stream.getTracks().forEach((t) => t.stop()); } catch (_) { /* ignorar */ } }
      console.warn('[VozTV] Error al activar micrófono:', err);
      setMicError(describeMicError(err));
      updateUi();
    }
  }

  async function startAudioPipeline(stream, ctx) {
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error('No hay pista de audio');

    audio.ctx = ctx;
    audio.stream = stream;
    audio.track = track;
    audio.source = ctx.createMediaStreamSource(stream);
    audio.sink = ctx.createGain();
    audio.sink.gain.value = 0;
    audio.sink.connect(ctx.destination);

    let node = null;
    let usingWorklet = false;
    if (ctx.audioWorklet && window.AudioWorkletNode) {
      try {
        await ctx.audioWorklet.addModule('/worklets/capture.js?v=2');
        node = new AudioWorkletNode(ctx, 'voz-capture', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          channelCount: 1,
          channelCountMode: 'explicit',
          channelInterpretation: 'speakers',
          processorOptions: { targetRate: PCM_RATE, chunk: CHUNK },
        });
        node.port.onmessage = (ev) => {
          const d = ev.data;
          if (d && d.type === 'pcm' && d.buffer) handlePcmBuffer(d.buffer);
        };
        audio.source.connect(node);
        node.connect(audio.sink);
        usingWorklet = true;
      } catch (err) {
        console.warn('[VozTV] AudioWorklet no disponible; usando ScriptProcessor:', err);
        usingWorklet = false;
        node = null;
      }
    }

    if (!node) {
      node = createScriptCapture(ctx, handlePcmBuffer);
      audio.source.connect(node);
      node.connect(audio.sink);
    }

    audio.node = node;
    audio.usingWorklet = usingWorklet;

    track.onended = () => {
      if (!micEnabled) return;
      stopMicPipeline();
      micEnabled = false;
      wantStream = false;
      pausedByTakeover = false;
      hideOverlay();
      setMicError('Se perdió el acceso al micrófono. Pulsa "Activar micrófono" para reintentar.');
      renderState();
    };

    if (ctx.state === 'suspended') {
      await resumeBounded(ctx, 500);
    }
  }

  /** Respaldo para navegadores sin AudioWorklet: remuestrea y arma bloques PCM. */
  function createScriptCapture(ctx, onPcm) {
    const proc = ctx.createScriptProcessor(512, 1, 1);
    const step = ctx.sampleRate / PCM_RATE;
    let time = 0;
    let nextOut = 0;
    let prev = 0;
    let hasPrev = false;
    let out = new Int16Array(CHUNK);
    let outPos = 0;

    function emit(sample) {
      let s = sample;
      if (!(s === s)) s = 0;
      if (s > 1) s = 1;
      else if (s < -1) s = -1;
      out[outPos++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (outPos >= CHUNK) {
        const buffer = out.buffer;
        out = new Int16Array(CHUNK);
        outPos = 0;
        onPcm(buffer);
      }
    }

    proc.onaudioprocess = (e) => {
      if (!micEnabled) return;
      const ch = e.inputBuffer.getChannelData(0);
      for (let i = 0; i < ch.length; i++) {
        const x = ch[i];
        if (!hasPrev) {
          hasPrev = true;
          prev = x;
          emit(x);
          nextOut += step;
          time += 1;
          continue;
        }
        while (nextOut <= time) {
          const frac = nextOut - (time - 1);
          emit(prev + (x - prev) * frac);
          nextOut += step;
        }
        prev = x;
        time += 1;
      }
    };
    return proc;
  }

  function cleanupAudio() {
    stopRtc(true);
    const a = audio;
    audio.ctx = null; audio.stream = null; audio.source = null; audio.node = null;
    audio.sink = null; audio.track = null; audio.usingWorklet = false;
    try { if (a.track) a.track.onended = null; } catch (_) { /* ignorar */ }
    try { if (a.stream) a.stream.getTracks().forEach((t) => t.stop()); } catch (_) { /* ignorar */ }
    try { if (a.source) a.source.disconnect(); } catch (_) { /* ignorar */ }
    try { if (a.node) a.node.disconnect(); } catch (_) { /* ignorar */ }
    try { if (a.sink) a.sink.disconnect(); } catch (_) { /* ignorar */ }
    try { if (a.ctx && a.ctx.state !== 'closed') a.ctx.close().catch(() => {}); } catch (_) { /* ignorar */ }
    waveData.fill(0);
    waveAcc = 0;
    sendQ.length = 0;
    pendingPcm = [];
    lastLevel = 0;
  }

  function stopMicPipeline() {
    cleanupAudio();
  }

  // Mantiene la pantalla del celular despierta mientras se canta: evita que
  // el sistema suspenda el micrófono y corte el audio (Android; iOS 16.4+).
  async function keepAwake(on) {
    try {
      if (on) {
        if ('wakeLock' in navigator && !wakeLock && micEnabled) {
          wakeLock = await navigator.wakeLock.request('screen');
          wakeLock.addEventListener('release', () => { wakeLock = null; });
        }
      } else if (wakeLock) {
        await wakeLock.release();
        wakeLock = null;
      }
    } catch (_) {
      wakeLock = null; // No compatible o denegado: no afecta el audio
    }
  }

  function applyTrackEnabled() {
    const f = flags();
    keepAwake(f.isLive);
    const track = audio.track;
    if (!track) return;
    const shouldCapture = f.isLive || f.isPendingClaim;
    if (track.enabled !== shouldCapture) {
      try { track.enabled = shouldCapture; } catch (_) { /* ignorar */ }
    }
  }

  function pauseForMute() {
    if (!micEnabled) return;
    if (!wsOpen()) { toast('Sin conexión con la pantalla. Reintentando…'); return; }
    sendQ.length = 0;
    pendingPcm = [];
    if (state.multiMic) {
      // Silencio individual: solo este celular sale de la mezcla.
      micMuted = true;
      renderState();
      sendJson({ type: 'micmute', muted: true });
      waveData.fill(0);
      waveAcc = 0;
      return;
    }
    state.muted = true;
    renderState();
    sendPatch({ muted: true });
    waveData.fill(0);
    waveAcc = 0;
  }

  function resumeMic() {
    if (!micEnabled) { enableMic(); return; }
    if (!wsOpen()) { toast('Reconectando con la pantalla…'); return; }
    if (!hostOnline) { toast('La pantalla no está conectada. Esperando…'); return; }
    pausedByTakeover = false;
    hideOverlay();
    wantStream = true;
    if (state.multiMic) micMuted = false;   // El servidor nos des-silencia al reclamar
    else state.muted = false;
    setMicError('');
    beforeClaimUi();
    sendClaim();
    renderState();
    if (audio.ctx && audio.ctx.state === 'suspended') audio.ctx.resume().catch(() => {});
    buzz(8);
  }

  function beforeClaimUi() {
    // Se actualiza el botón inmediatamente como "conectando…"
    updateUi();
  }

  // -------------------------------------------------------------------------
  // Audio directo por WebRTC (DataChannel): conexión y respaldo
  // -------------------------------------------------------------------------
  function rtcCtor() {
    return window.RTCPeerConnection || window.webkitRTCPeerConnection || null;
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

  function stopRtc(notifyHost) {
    clearTimeout(rtc.retryTimer); rtc.retryTimer = null;
    clearTimeout(rtc.answerTimer); rtc.answerTimer = null;
    clearTimeout(rtc.disconnectTimer); rtc.disconnectTimer = null;
    const wasActive = rtc.active;
    rtc.active = false;
    rtc.state = 'off';
    const dc = rtc.dc; rtc.dc = null;
    const pc = rtc.pc; rtc.pc = null;
    try {
      if (dc) {
        dc.onopen = dc.onclose = dc.onerror = dc.onmessage = null;
        dc.close();
      }
    } catch (_) { /* ignorar */ }
    try {
      if (pc) {
        pc.onconnectionstatechange = pc.oniceconnectionstatechange = pc.ondatachannel = null;
        pc.close();
      }
    } catch (_) { /* ignorar */ }
    pendingPcm = [];
    if (notifyHost && wasActive && wsOpen()) {
      // La pantalla debe volver al audio por WebSocket y reiniciar su colchón.
      try { sendJson({ type: 'rtc-mode', on: false }); } catch (_) { /* ignorar */ }
    }
  }

  function scheduleRtcRetry() {
    clearTimeout(rtc.retryTimer);
    rtc.retryTimer = null;
    if ((!micEnabled && !enabling) || !hostOnline || !wsOpen() || !rtc.allowed) return;
    const delay = Math.min(15000, Math.round(1200 * Math.pow(1.7, Math.min(6, rtc.attempt))));
    rtc.attempt += 1;
    rtc.retryTimer = setTimeout(() => {
      rtc.retryTimer = null;
      ensureRtc();
    }, delay);
  }

  function rtcDown() {
    if (!rtc.pc && !rtc.active) return;
    stopRtc(true);
    scheduleRtcRetry();
  }

  function ensureRtc() {
    if ((!micEnabled && !enabling) || !hostOnline || !wsOpen() || !rtc.allowed) return;
    const Ctor = rtcCtor();
    if (!Ctor) return;
    if (rtc.pc) return; // ya conectando o conectado
    clearTimeout(rtc.retryTimer);
    rtc.retryTimer = null;
    let pc = null;
    let dc = null;
    try {
      pc = new Ctor({ iceServers: [] });
      // Fiable y ordenado: sin pérdidas ni reordenación de bloques (la causa
      // principal del sonido entrecortado/metálico en el canal directo).
      dc = pc.createDataChannel('voz', { ordered: true });
      dc.binaryType = 'arraybuffer';
    } catch (_) {
      try { if (pc) pc.close(); } catch (__) { /* ignorar */ }
      rtc.attempt += 1;
      scheduleRtcRetry();
      return;
    }
    const seq = ++rtc.seq;
    rtc.pc = pc;
    rtc.dc = dc;
    rtc.state = 'connecting';

    dc.onopen = () => {
      if (rtc.pc !== pc || rtc.dc !== dc) return;
      if (!wsOpen() || (!micEnabled && !enabling)) { rtcDown(); return; }
      rtc.state = 'connected';
      rtc.active = true;
      rtc.attempt = 0;
      clearTimeout(rtc.answerTimer);
      rtc.answerTimer = null;
      pendingPcm = [];
      // Avisar a la pantalla: a partir de ahora el PCM va por este canal y
      // los paquetes que lleguen antes de este aviso se ignoran.
      sendJson({ type: 'rtc-mode', on: true });
    };
    dc.onclose = () => {
      if (rtc.pc !== pc || rtc.dc !== dc) return;
      rtcDown();
    };
    dc.onerror = () => {
      if (rtc.pc !== pc || rtc.dc !== dc) return;
      rtcDown();
    };
    pc.onconnectionstatechange = () => {
      if (rtc.pc !== pc) return;
      const s = pc.connectionState;
      if (s === 'failed' || s === 'closed') {
        rtcDown();
      } else if (s === 'disconnected') {
        clearTimeout(rtc.disconnectTimer);
        rtc.disconnectTimer = setTimeout(() => {
          if (rtc.pc === pc && pc.connectionState === 'disconnected') rtcDown();
        }, 2000);
      } else if (s === 'connected') {
        clearTimeout(rtc.disconnectTimer);
      }
    };
    pc.oniceconnectionstatechange = () => {
      if (rtc.pc !== pc) return;
      const s = pc.iceConnectionState;
      if (s === 'failed' || s === 'closed') rtcDown();
    };

    (async () => {
      try {
        const offer = await pc.createOffer();
        if (rtc.pc !== pc) return;
        await pc.setLocalDescription(offer);
        await waitRtcIce(pc, 900);
        if (rtc.pc !== pc || !wsOpen() || !hostOnline) return;
        const sdp = pc.localDescription && pc.localDescription.sdp;
        if (!sdp) return;
        if (!sendJson({ type: 'rtc', data: { kind: 'offer', sdp, seq } })) return;
        clearTimeout(rtc.answerTimer);
        rtc.answerTimer = setTimeout(() => {
          rtc.answerTimer = null;
          if (rtc.pc === pc && rtc.state !== 'connected') rtcDown();
        }, 4500);
      } catch (_) {
        if (rtc.pc === pc) rtcDown();
      }
    })();
  }

  // -------------------------------------------------------------------------
  // Audio recibido del worklet / ScriptProcessor
  // -------------------------------------------------------------------------
  /** Envía un bloque PCM en vivo por DataChannel directo o por WebSocket. */
  function sendLiveBlock(buffer, samples) {
    if (rtc.active) {
      const dc = rtc.dc;
      if (dc && dc.readyState === 'open') {
        try {
          // Solo si el canal se atasca de verdad (≈340 ms de audio) se omite
          // el bloque actual para no acumular retardo; con SCTP fiable en LAN
          // no debería ocurrir.
          if (dc.bufferedAmount <= DC_BACKPRESSURE) {
            dc.send(buffer);
            rtc.sent += 1;
          }
          return;
        } catch (_) { /* cae al respaldo WebSocket */ }
      }
      rtcDown();
    }
    if (!wsOpen()) return;
    if (sendBatch > 1) {
      // Modo nube (respaldo por WebSocket): juntar `sendBatch` bloques.
      pendingPcm.push(samples.slice());
      if (pendingPcm.length >= sendBatch) {
        let total = 0;
        for (const part of pendingPcm) total += part.length;
        const merged = new Int16Array(total);
        let off = 0;
        for (const part of pendingPcm) { merged.set(part, off); off += part.length; }
        pendingPcm = [];
        sendPcm(merged.buffer);
      }
    } else {
      sendPcm(buffer);
    }
  }

  /** Encola un bloque PCM respetando la contrapresión del WebSocket. */
  function sendPcm(pcm) {
    if (!wsOpen()) return;
    if (ws.bufferedAmount >= WS_BACKPRESSURE) {
      sendQ.push(pcm);
      if (sendQ.length > SENDQ_MAX) sendQ.splice(0, sendQ.length - SENDQ_MAX);
      return;
    }
    while (sendQ.length && ws.bufferedAmount < WS_BACKPRESSURE) {
      const queued = sendQ.shift();
      try { ws.send(queued); } catch (_) { sendQ.unshift(queued); break; }
    }
    try { ws.send(pcm); } catch (_) { sendQ.push(pcm); }
  }

  function handlePcmBuffer(buffer) {
    let samples;
    try { samples = new Int16Array(buffer); } catch (_) { return; }
    const n = samples.length;
    if (!n) return;

    // RMS + nivel
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const v = samples[i] / 32768;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / n);
    const f = flags();
    const live = f.isLive;
    lastLevel = live ? rms : 0;

    if (live) {
      // Enviar PCM solo si el servidor ya nos marcó como micrófono activo.
      // Preferimos el DataChannel directo (misma red, ~1 ms) y si no está
      // disponible usamos el WebSocket con cola acotada para no acumular retardo.
      sendLiveBlock(buffer, samples);

      // Empujar columnas al visualizador (scroll constante en el tiempo:
      // 6 columnas por cada 1024 muestras, aunque el bloque sea de 128).
      waveAcc += n * WAVE_PUSH / 1024;
      const segs = Math.min(WAVE_COLS, Math.floor(waveAcc));
      if (segs >= 1) {
        waveAcc -= segs;
        const segLen = Math.max(1, Math.floor(n / segs));
        waveData.copyWithin(0, segs);
        for (let s = 0; s < segs; s++) {
          let acc = 0;
          const start = s * segLen;
          const end = s === segs - 1 ? n : start + segLen;
          for (let i = start; i < end; i++) {
            const v = samples[i] / 32768;
            acc += v * v;
          }
          const r = Math.sqrt(acc / Math.max(1, end - start));
          waveData[WAVE_COLS - segs + s] = Math.min(1, Math.pow(r, 0.5) * 2.35);
        }
      }
    } else {
      pendingPcm = [];
    }
  }

  // -------------------------------------------------------------------------
  // Render de estado / controles
  // -------------------------------------------------------------------------
  function applyTheme(effectId) {
    const fx = FX.getEffect(effectId);
    const root = document.documentElement.style;
    root.setProperty('--g1', fx.c1);
    root.setProperty('--g2', fx.c2);
    root.setProperty('--accent', fx.accent);
    document.body.dataset.effect = fx.id;
    themeColors = { g1: fx.c1, g2: fx.c2, accent: fx.accent };
  }

  function buildGrid() {
    const frag = document.createDocumentFragment();
    FX.EFFECTS.forEach((fx) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fx-tile';
      b.dataset.effect = fx.id;
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', 'false');
      b.setAttribute('aria-label', `${fx.name}: ${fx.tagline}`);
      b.style.setProperty('--c1', fx.c1);
      b.style.setProperty('--c2', fx.c2);
      const emoji = document.createElement('span');
      emoji.className = 'fx-emoji';
      emoji.setAttribute('aria-hidden', 'true');
      emoji.textContent = fx.emoji;
      const name = document.createElement('span');
      name.className = 'fx-name';
      name.textContent = fx.name;
      b.append(emoji, name);
      b.addEventListener('click', () => changeEffect(fx.id));
      frag.appendChild(b);
    });
    el.fxGrid.appendChild(frag);
  }

  function makeSliderControl(spec) {
    const wrap = document.createElement('label');
    wrap.className = 'slider-row';
    const top = document.createElement('div');
    top.className = 'slider-top';
    const name = document.createElement('span');
    name.textContent = spec.label;
    const out = document.createElement('output');
    out.dataset.output = spec.param;
    out.textContent = FX.formatParam(spec.param, state[spec.param]);
    top.append(name, out);
    const input = document.createElement('input');
    input.type = 'range';
    input.className = 'range';
    input.min = String(spec.min);
    input.max = String(spec.max);
    input.step = String(spec.step);
    input.value = String(state[spec.param]);
    input.dataset.param = spec.param;
    input.dataset.kind = 'num';
    input.setAttribute('aria-label', spec.label);
    const ends = document.createElement('div');
    ends.className = 'range-ends';
    const minL = document.createElement('span');
    const maxL = document.createElement('span');
    minL.textContent = spec.minLabel || '';
    maxL.textContent = spec.maxLabel || '';
    ends.append(minL, maxL);
    wrap.append(top, input, ends);
    return wrap;
  }

  function makeSelectField(labelText, param, kind, options) {
    const field = document.createElement('label');
    field.className = 'field';
    const lab = document.createElement('span');
    lab.className = 'field-label';
    lab.textContent = labelText;
    const wrap = document.createElement('div');
    wrap.className = 'select-wrap';
    const sel = document.createElement('select');
    sel.className = 'select';
    sel.dataset.param = param;
    sel.dataset.kind = kind;
    sel.setAttribute('aria-label', labelText);
    options.forEach((o) => {
      const opt = document.createElement('option');
      opt.value = String(o.value);
      opt.textContent = o.label;
      sel.appendChild(opt);
    });
    wrap.appendChild(sel);
    field.append(lab, wrap);
    return field;
  }

  function buildExtras(fx) {
    el.extraControls.textContent = '';
    if (fx.id === 'autotune') {
      const grid = document.createElement('div');
      grid.className = 'field-grid';
      grid.appendChild(makeSelectField('Tonalidad', 'autotuneKey', 'num', FX.NOTES.map((n, i) => ({ value: i, label: n }))));
      grid.appendChild(makeSelectField('Escala', 'autotuneScale', 'str', [
        { value: 'major', label: 'Mayor' }, { value: 'minor', label: 'Menor' },
      ]));
      const hint = document.createElement('p');
      hint.className = 'field-hint';
      hint.textContent = 'Elige la tonalidad de la canción. La voz se acerca a la nota más cercana de esa escala.';
      el.extraControls.append(grid, hint);
    } else if (FX.EXTRA_CONTROLS[fx.id]) {
      FX.EXTRA_CONTROLS[fx.id].forEach((spec) => el.extraControls.appendChild(makeSliderControl(spec)));
    }
    // Sincronizar valores recién creados
    el.extraControls.querySelectorAll('[data-param]').forEach((input) => syncControl(input.dataset.param, true));
  }

  function setRangeFill(input) {
    const min = Number(input.min);
    const max = Number(input.max);
    const val = Number(input.value);
    const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
    input.style.setProperty('--fill', Math.max(0, Math.min(100, pct)).toFixed(1) + '%');
  }

  function updateOutputs(param) {
    const value = state[param];
    const text = FX.formatParam(param, value);
    el.fxParams.querySelectorAll(`[data-output="${param}"]`).forEach((out) => { out.textContent = text; });
    el.controls.querySelectorAll(`[data-output="${param}"]`).forEach((out) => { out.textContent = text; });
  }

  /** Sincroniza un control (input/select) con state. skipActive evita saltos al arrastrar. */
  function syncControl(param, force) {
    if (!force && activeParam === param) return;
    const value = state[param];
    el.controls.querySelectorAll(`[data-param="${param}"]`).forEach((input) => {
      if (input.tagName === 'SELECT') {
        input.value = String(value);
      } else if (input.type === 'range') {
        input.value = String(value);
        setRangeFill(input);
      }
    });
    updateOutputs(param);
  }

  function syncAllControls() {
    ['intensity', 'reverbSize', 'echoTime', 'echoFeedback', 'autotuneKey', 'autotuneScale',
      'chipmunkPitch', 'monsterPitch', 'robotRate', 'chorusRate', 'inputGain', 'outputVolume',
      'musicVolume']
      .forEach((p) => syncControl(p, false));
  }

  function renderState() {
    const fx = FX.getEffect(state.effect);

    if (state.effect !== renderedEffect) {
      renderedEffect = state.effect;
      applyTheme(state.effect);
      el.fxGrid.querySelectorAll('.fx-tile').forEach((b) => {
        const on = b.dataset.effect === state.effect;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
      });
      el.paramsIcon.textContent = fx.emoji;
      el.paramsTitle.textContent = fx.name;
      el.paramsChip.textContent = CHIPS[fx.id] || 'Efecto';
      el.intensityLabel.textContent = fx.intensityLabel;
      el.noParams.hidden = fx.id !== 'original';
      el.paramList.hidden = fx.id === 'original';
      el.extraControls.textContent = '';
      activeParam = null;
      buildExtras(fx);
      document.title = `${fx.name} · VozTV Micrófono`;
    }

    el.effectTitle.textContent = fx.name;
    el.effectTagline.textContent = fx.tagline;

    if (fx.id !== 'original') {
      syncControl('intensity', false);
      if (FX.EXTRA_CONTROLS[fx.id]) FX.EXTRA_CONTROLS[fx.id].forEach((s) => syncControl(s.param, false));
      if (fx.id === 'autotune') { syncControl('autotuneKey', false); syncControl('autotuneScale', false); }
    }
    syncControl('inputGain', false);
    syncControl('outputVolume', false);

    updateUi();
  }

  // -------------------------------------------------------------------------
  // Acciones de controles
  // -------------------------------------------------------------------------
  function changeEffect(id) {
    if (!FX.BY_ID[id]) return;
    if (state.effect === id) { buzz(4); return; }
    if (!wsOpen()) { toast('Sin conexión con la pantalla. Reintentando…'); return; }
    state.effect = id;
    renderState();
    if (state.perMicFx) sendJson({ type: 'micpatch', patch: { effect: id } });
    else sendPatch({ effect: id });
    buzz(7);
  }

  function sendControlValue(param, value) {
    if (!wsOpen()) {
      toast('Sin conexión con la pantalla. Reintentando…');
      return false;
    }
    if (state.perMicFx && FX_UI_KEYS.includes(param)) {
      return sendJson({ type: 'micpatch', patch: { [param]: value } });
    }
    return sendPatch({ [param]: value });
  }

  document.addEventListener('input', (e) => {
    const t = e.target;
    if (!t || t.tagName !== 'INPUT' || t.type !== 'range' || !t.dataset.param) return;
    const param = t.dataset.param;
    if (!wsOpen()) {
      t.value = String(state[param]);
      setRangeFill(t);
      toast('Sin conexión con la pantalla. Reintentando…');
      return;
    }
    activeParam = param;
    clearTimeout(activeParamTimer);
    activeParamTimer = setTimeout(() => {
      const p = activeParam;
      activeParam = null;
      if (p) syncControl(p, true);
    }, 380);

    const value = Number(t.value);
    state[param] = value;
    setRangeFill(t);
    updateOutputs(param);
    sendControlValue(param, value);
  });

  document.addEventListener('change', (e) => {
    const t = e.target;
    if (!t || t.tagName !== 'SELECT' || !t.dataset.param) return;
    const param = t.dataset.param;
    const value = t.dataset.kind === 'num' ? Number(t.value) : String(t.value);
    if (!wsOpen()) {
      t.value = String(state[param]);
      toast('Sin conexión con la pantalla. Reintentando…');
      return;
    }
    state[param] = value;
    renderState();
    sendControlValue(param, value);
    buzz(5);
  });

  el.micToggle.addEventListener('click', () => {
    if (enabling) return;
    if (!micEnabled) { enableMic(); return; }
    if (!wantStream) { resumeMic(); return; }
    if (!wsOpen()) { toast('Reconectando con la pantalla…'); return; }
    if (!hostOnline) { toast('La pantalla no está conectada. Esperando…'); return; }
    if (state.multiMic) {
      if (micMuted || !myMicOn) { resumeMic(); return; }
      if (audio.ctx && audio.ctx.state === 'suspended') audio.ctx.resume().catch(() => {});
      pauseForMute();
      buzz(8);
      return;
    }
    if (state.muted) { resumeMic(); return; }
    if (activeRemoteId !== myId && !claimPending()) { resumeMic(); return; }
    if (audio.ctx && audio.ctx.state === 'suspended') audio.ctx.resume().catch(() => {});
    pauseForMute();
    buzz(8);
  });

  el.enableBtn.addEventListener('click', () => enableMic());
  el.reclaimBtn.addEventListener('click', () => resumeMic());
  el.dismissOverlayBtn.addEventListener('click', () => {
    pausedByTakeover = false;
    hideOverlay();
    updateUi();
  });

  el.resetBtn.addEventListener('click', () => {
    if (!wsOpen()) { toast('Sin conexión con la pantalla. Reintentando…'); return; }
    // Sin banderas de modo (multiMic/perMicFx): el restablecer no las toca.
    const patch = {
      effect: 'original', intensity: 70, reverbSize: 55, echoTime: 280, echoFeedback: 38,
      autotuneKey: 0, autotuneScale: 'major', chipmunkPitch: 7, monsterPitch: -6,
      robotRate: 45, chorusRate: 0.45, trapSpeed: 14,
      inputGain: 100, outputVolume: 85, musicVolume: 80, muted: state.muted,
    };
    if (state.perMicFx) {
      // En modo por-micrófono, los ajustes de voz son míos; los volúmenes globales.
      const fxPatch = pickFx(patch);
      const globalPatch = { inputGain: patch.inputGain, outputVolume: patch.outputVolume, musicVolume: patch.musicVolume, muted: patch.muted };
      state = { ...state, ...fxPatch };
      activeParam = null;
      renderedEffect = null;
      renderState();
      sendJson({ type: 'micpatch', patch: fxPatch });
      sendPatch(globalPatch);
    } else {
      state = { ...state, ...patch };
      activeParam = null;
      // Forzar reconstrucción de controles extra y estados
      renderedEffect = null;
      renderState();
      sendPatch(patch);
    }
    toast('Ajustes restablecidos');
    buzz(6);
  });

  // Pestañas Micrófono / Control remoto
  if (el.tabMicBtn) el.tabMicBtn.addEventListener('click', () => setTab('mic'));
  if (el.tabControlBtn) el.tabControlBtn.addEventListener('click', () => setTab('control'));
  [el.tabMicBtn, el.tabControlBtn].forEach((tab) => {
    if (!tab) return;
    tab.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const next = activeTab === 'mic' ? 'control' : 'mic';
      setTab(next);
      (next === 'mic' ? el.tabMicBtn : el.tabControlBtn).focus();
    });
  });

  // Botones del control remoto (flechas, OK, Atrás, Música, Mezclador)
  if (el.panelControl) {
    el.panelControl.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-rc]');
      if (!btn || !el.panelControl.contains(btn)) return;
      sendControl(btn.dataset.rc);
    });
  }

  // Teclado: "Buscar música" envía búsqueda; "Escribir en la TV" rellena el campo.
  if (el.rcTypeForm) {
    el.rcTypeForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = String(el.rcText.value || '').trim();
      if (!text) { toast('Escribe primero una canción o artista.'); el.rcText.focus(); return; }
      if (sendControl('search', text)) {
        toast(`Buscando «${text}» en la pantalla…`, 1900);
        el.rcText.blur();
      }
    });
  }
  if (el.rcTypeBtn) {
    el.rcTypeBtn.addEventListener('click', () => {
      const text = String(el.rcText.value || '').trim();
      if (!text) { toast('Escribe el texto que quieres pasar a la pantalla.'); el.rcText.focus(); return; }
      if (sendControl('type', text)) toast('Texto enviado a la pantalla', 1700);
    });
  }

  // -------------------------------------------------------------------------
  // Overlay
  // -------------------------------------------------------------------------
  function showOverlay() {
    el.overlay.hidden = false;
  }
  function hideOverlay() {
    el.overlay.hidden = true;
  }

  // -------------------------------------------------------------------------
  // Interfaz: estado de conexión, botones, badge, orbe
  // -------------------------------------------------------------------------
  function setConnUi(stateName, text) {
    el.connChip.dataset.state = stateName;
    if (text) el.connText.textContent = text;
  }

  function updateConnUi() {
    if (!wsConnected) {
      if (everConnected) setConnUi('offline', 'Reconectando…');
      else setConnUi('connecting', 'Conectando…');
    } else if (!hostOnline) {
      setConnUi('waiting', 'Abre la pantalla');
    } else {
      setConnUi('online', 'Conectado');
    }
    updateRcUi();
  }

  function updateUi() {
    const f = flags();
    updateConnUi();

    // --- Tarjeta de inicio / controles ---
    el.startCard.hidden = micEnabled;
    el.controls.hidden = !micEnabled;
    const secure = window.isSecureContext !== false;
    const canEnable = f.connected && hostOnline && secure;

    el.enableBtn.disabled = enabling || !canEnable;
    el.enableBtn.classList.toggle('is-disabled', enabling || !canEnable);
    if (enabling) el.enableBtnText.textContent = 'Activando micrófono…';
    else if (!secure) el.enableBtnText.textContent = 'Conexión no segura';
    else if (f.connected && hostOnline) el.enableBtnText.textContent = 'Activar micrófono';
    else if (f.connected && !hostOnline) el.enableBtnText.textContent = 'Esperando la pantalla…';
    else el.enableBtnText.textContent = 'Conectando…';

    if (!micEnabled) {
      let status = '';
      if (!secure) {
        status = 'Esta página debe abrirse con HTTPS. Vuelve a escanear el QR y acepta el aviso del certificado.';
      } else if (!f.connected) {
        status = 'Reconectando con la pantalla…';
      } else if (!hostOnline) {
        status = 'Abre la pantalla de VozTV en tu Mac o TV. Esta página se conectará sola.';
      } else if (enabling) {
        status = 'Acepta el permiso de micrófono en el aviso del navegador…';
      } else if (state.multiMic) {
        status = 'Pantalla conectada en modo varios micros: tu voz se mezclará con la de los demás.';
      } else if (remoteCount > 1 && activeRemoteId && activeRemoteId !== myId) {
        status = 'Pantalla conectada. Ya hay otro micrófono activo; al activar el tuyo tomarás el control.';
      } else {
        status = 'Pantalla conectada. Listo para activar tu micrófono.';
      }
      el.startStatus.textContent = status;
      el.startCard.classList.toggle('is-waiting', !hostOnline || !f.connected);
    }

    // --- Orbe del micrófono ---
    const mutedNow = state.multiMic ? micMuted : state.muted;
    let orbState = 'idle';
    if (enabling) orbState = 'busy';
    else if (!micEnabled) orbState = 'idle';
    else if (f.isLive || f.isPendingClaim) orbState = 'live';
    else if (mutedNow && wantStream) orbState = 'muted';
    else orbState = 'paused';

    el.micToggle.dataset.state = orbState;
    el.micToggle.setAttribute('aria-pressed', f.isLive ? 'true' : 'false');
    let orbLabel = 'Activar micrófono';
    if (orbState === 'busy') orbLabel = 'Activando micrófono';
    else if (orbState === 'live') orbLabel = 'Silenciar micrófono';
    else if (orbState === 'muted') orbLabel = 'Reactivar micrófono';
    else if (orbState === 'paused') orbLabel = wantStream ? 'Recuperar micrófono' : 'Reanudar micrófono';
    el.micToggle.setAttribute('aria-label', orbLabel);

    // --- Badge en vivo ---
    let badgeState = 'idle';
    let badgeText = 'MICRÓFONO APAGADO';
    if (enabling) { badgeState = 'connecting'; badgeText = 'CONECTANDO MICRÓFONO'; }
    else if (f.isLive) { badgeState = 'live'; badgeText = state.multiMic ? 'EN VIVO · EN EL MIX' : 'EN VIVO'; }
    else if (f.isPendingClaim) { badgeState = 'connecting'; badgeText = 'CONECTANDO MICRÓFONO'; }
    else if (micEnabled && !f.connected) { badgeState = 'connecting'; badgeText = 'RECONECTANDO…'; }
    else if (micEnabled && wantStream && (state.multiMic ? micMuted : state.muted)) { badgeState = 'muted'; badgeText = 'MICRÓFONO SILENCIADO'; }
    else if (micEnabled && wantStream && !hostOnline) { badgeState = 'paused'; badgeText = 'PANTALLA DESCONECTADA'; }
    else if (micEnabled) { badgeState = 'paused'; badgeText = 'MICRÓFONO EN PAUSA'; }
    el.liveBadge.dataset.state = badgeState;
    el.liveText.textContent = badgeText;

    el.footMode.textContent = audio.usingWorklet ? 'audio en tiempo real · Wi-Fi local' : 'Wi-Fi local';

    if (el.modeChip) {
      const chipOn = state.multiMic || state.perMicFx;
      el.modeChip.hidden = !chipOn;
      if (state.multiMic) {
        el.modeChip.textContent = f.isLive ? '🎤 KARAOKE · tu voz va en el mix' : '🎤 KARAOKE · varias voces';
      } else if (state.perMicFx) {
        el.modeChip.textContent = f.isLive ? '🎛️ TU EFECTO · solo para ti' : '🎛️ MODO LIBRE · elige tu efecto';
      }
    }

    applyTrackEnabled();
  }

  // -------------------------------------------------------------------------
  // Visualizador (canvas)
  // -------------------------------------------------------------------------
  const canvas = el.wave;
  const ctx2d = canvas.getContext('2d');

  function resizeCanvas() {
    if (!ctx2d) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return;
    canvasDpr = Math.min(window.devicePixelRatio || 1, 3);
    const w = Math.round(rect.width * canvasDpr);
    const h = Math.round(rect.height * canvasDpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    canvasW = rect.width;
    canvasH = rect.height;
  }

  function roundRect(c, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    c.beginPath();
    c.moveTo(x + rr, y);
    c.arcTo(x + w, y, x + w, y + h, rr);
    c.arcTo(x + w, y + h, x, y + h, rr);
    c.arcTo(x, y + h, x, y, rr);
    c.arcTo(x, y, x + w, y, rr);
    c.closePath();
  }

  function drawVisualizer() {
    requestAnimationFrame(drawVisualizer);
    if (!ctx2d) return;
    if (canvasW < 2 || canvasH < 2) resizeCanvas();
    if (canvasW < 2 || canvasH < 2) return;

    const live = isLiveNow();
    idlePhase += 0.016;

    if (!live && !(micEnabled && wantStream)) {
      // Sin señal: desplazar ceros suavemente
      waveData.copyWithin(0, 1);
      waveData[WAVE_COLS - 1] = 0;
    } else if (!live) {
      waveData.copyWithin(0, 1);
      waveData[WAVE_COLS - 1] = 0;
    }

    ctx2d.setTransform(canvasDpr, 0, 0, canvasDpr, 0, 0);
    ctx2d.clearRect(0, 0, canvasW, canvasH);

    const gap = 2;
    const cols = WAVE_COLS;
    const bw = Math.max(1.6, (canvasW - gap * (cols - 1)) / cols);
    const totalW = bw * cols + gap * (cols - 1);
    const offsetX = (canvasW - totalW) / 2;
    const cy = canvasH / 2;
    const maxH = canvasH - 6;

    const grad = ctx2d.createLinearGradient(offsetX, 0, offsetX + totalW, 0);
    grad.addColorStop(0, themeColors.g1);
    grad.addColorStop(1, themeColors.g2);
    ctx2d.fillStyle = grad;

    for (let i = 0; i < cols; i++) {
      let target;
      if (live) {
        target = waveData[i];
      } else {
        // Onda dormida muy suave
        const base = micEnabled && wantStream && !state.muted ? 0.05 : 0.025;
        target = base + base * Math.sin(idlePhase * 1.6 + i * 0.42) * 0.8;
      }
      const k = target > waveShow[i] ? 0.55 : 0.22;
      waveShow[i] += (target - waveShow[i]) * k;
      const v = Math.max(0, Math.min(1, waveShow[i]));
      const h = Math.max(2.2, 2.2 + v * maxH);
      const x = offsetX + i * (bw + gap);
      ctx2d.globalAlpha = live ? 0.45 + Math.min(1, v * 1.1) * 0.55 : 0.32;
      roundRect(ctx2d, x, cy - h / 2, bw, h, Math.min(bw / 2, 2.2));
      ctx2d.fill();
    }
    ctx2d.globalAlpha = 1;

    // Nivel suavizado → dB
    const targetLevel = live ? lastLevel : 0;
    levelSmooth += (targetLevel - levelSmooth) * (targetLevel > levelSmooth ? 0.45 : 0.12);
    const now = performance.now();
    if (now - lastLevelDraw > 90) {
      lastLevelDraw = now;
      let text = '−∞ dB';
      if (live && levelSmooth > 0.0004) {
        const db = 20 * Math.log10(levelSmooth);
        if (db > -54) text = `${db >= 0 ? '+' : '−'}${Math.abs(db).toFixed(0)} dB`;
      }
      el.levelReadout.textContent = text;
    }
  }

  // -------------------------------------------------------------------------
  // Eventos globales
  // -------------------------------------------------------------------------
  window.addEventListener('resize', resizeCanvas);
  window.addEventListener('orientationchange', () => setTimeout(resizeCanvas, 250));

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      resizeCanvas();
      if (micEnabled && audio.ctx && audio.ctx.state === 'suspended') {
        audio.ctx.resume().catch(() => {});
      }
      if (!ws && !reconnectTimer) connect();
      updateUi();
    }
  });

  window.addEventListener('pageshow', () => {
    resizeCanvas();
    if (micEnabled && audio.ctx && audio.ctx.state === 'suspended') audio.ctx.resume().catch(() => {});
  });

  document.addEventListener('pointerdown', () => {
    if (micEnabled && audio.ctx && audio.ctx.state === 'suspended') {
      audio.ctx.resume().catch(() => {});
    }
  }, { passive: true });

  window.addEventListener('pagehide', () => {
    if (wantStream && micEnabled && wsOpen()) {
      try { ws.send(JSON.stringify({ type: 'release' })); } catch (_) { /* ignorar */ }
    }
  });

  // Gancho de diagnóstico (solo con ?debug=1 en la URL): inspección desde consola.
  if (new URLSearchParams(location.search).has('debug')) {
    window.__vozRemote = {
      get myId() { return myId; },
      get micEnabled() { return micEnabled; },
      get wantStream() { return wantStream; },
      get myMicOn() { return myMicOn; },
      get micMuted() { return micMuted; },
      get pausedByTakeover() { return pausedByTakeover; },
      get overlayHidden() { return el.overlay.hidden; },
      get multiMic() { return state.multiMic; },
      get liveState() { return el.liveBadge.dataset.state; },
      get liveText() { return el.liveText.textContent; },
      get hostOnline() { return hostOnline; },
      get wsConnected() { return wsConnected; },
      get usingWorklet() { return audio.usingWorklet; },
      get activeTab() { return activeTab; },
      get rtcState() { return rtc.state; },
      get rtcActive() { return rtc.active; },
      get rtcAllowed() { return rtc.allowed; },
      get rtcSent() { return rtc.sent; },
      get pcmRate() { return PCM_RATE; },
    };
  }

  // -------------------------------------------------------------------------
  // Arranque
  // -------------------------------------------------------------------------
  buildGrid();
  applyTheme('original');
  renderState();
  resizeCanvas();
  requestAnimationFrame(drawVisualizer);
  connect();
})();
