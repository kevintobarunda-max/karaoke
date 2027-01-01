// Durable Object "Room": sala única de VozTV.
// Mantiene las conexiones de la pantalla (host) y de los celulares (remote),
// el estado compartido de efectos y retransmite el audio PCM en vivo.
// Es el equivalente en Workers de la parte WebSocket de server.js.

import {
  DEFAULT_STATE, FX_KEYS, fxDefaults, normalizePatch, sanitizeName,
} from './shared.js';

const OPEN = 1; // WebSocket.OPEN

// Acciones que puede enviar la pestaña "Control remoto" del celular.
const TV_CTL_ACTIONS = new Set(['up', 'down', 'left', 'right', 'ok', 'back', 'music', 'mixer', 'type', 'search']);
function sanitizeCtlText(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

/** Frecuencia PCM anunciada por el celular (por defecto 24 kHz, remotos antiguos). */
function pcmRateOf(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 8000 && n <= 96000 ? Math.round(n) : 24000;
}

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.clients = new Map(); // id -> { id, role, name, ws, micMuted, fx }
    this.nextClientId = 1;
    this.activeRemoteId = null;
    this.multiIds = new Set(); // celulares en la mezcla del modo "varios micros"
    this.state = { ...DEFAULT_STATE };

    // Restaura el estado guardado (sobrevive a reinicios del objeto).
    ctx.blockConcurrencyWhile(async () => {
      try {
        const saved = await ctx.storage.get('state');
        if (saved && typeof saved === 'object') {
          this.state = { ...DEFAULT_STATE, ...normalizePatch(saved) };
        }
      } catch (_) { /* sin estado guardado */ }
    });
  }

  // -------------------------------------------------------------------------
  // Utilidades
  // -------------------------------------------------------------------------
  countRole(role) {
    let n = 0;
    for (const c of this.clients.values()) if (c.role === role) n += 1;
    return n;
  }

  sendTo(client, payload) {
    if (!client || !client.ws || client.ws.readyState !== OPEN) return;
    try {
      client.ws.send(JSON.stringify(payload));
    } catch (_) { /* ignorar */ }
  }

  broadcastJson(payload) {
    const raw = JSON.stringify(payload);
    for (const c of this.clients.values()) {
      if (c.ws.readyState !== OPEN) continue;
      try { c.ws.send(raw); } catch (_) { /* ignorar */ }
    }
  }

  broadcastToRole(role, payload) {
    const raw = JSON.stringify(payload);
    for (const c of this.clients.values()) {
      if (c.role !== role || c.ws.readyState !== OPEN) continue;
      try { c.ws.send(raw); } catch (_) { /* ignorar */ }
    }
  }

  nameOf(id) {
    if (id === null || id === undefined) return null;
    const c = this.clients.get(id);
    return c ? c.name : null;
  }

  activeName() {
    return this.nameOf(this.activeRemoteId);
  }

  pcmRateOfId(id) {
    if (id === null || id === undefined) return 24000;
    const c = this.clients.get(id);
    return c && c.pcmRate ? c.pcmRate : 24000;
  }

  micsList() {
    const out = [];
    for (const c of this.clients.values()) {
      if (c.role !== 'remote') continue;
      const on = this.state.multiMic ? this.multiIds.has(c.id) : c.id === this.activeRemoteId;
      out.push({ id: c.id, name: c.name, on, muted: Boolean(c.micMuted), pcmRate: c.pcmRate || 24000, fx: { ...c.fx } });
    }
    return out;
  }

  broadcastPresence() {
    this.broadcastJson({
      type: 'presence',
      hostOnline: this.countRole('host') > 0,
      remoteCount: this.countRole('remote'),
      activeRemoteId: this.activeRemoteId,
      activeName: this.activeName(),
      mics: this.micsList(),
    });
  }

  broadcastState() {
    this.broadcastJson({ type: 'state', state: this.state });
  }

  persistState() {
    try {
      this.ctx.storage.put('state', this.state).catch(() => {});
    } catch (_) { /* ignorar */ }
  }

  stopActiveRemote(reason) {
    if (this.activeRemoteId === null) return;
    this.activeRemoteId = null;
    this.broadcastToRole('host', { type: 'stream', status: 'stopped', reason: reason || 'stopped', name: null });
    this.broadcastPresence();
  }

  /** Alterna entre modo "un micrófono" y modo "varios micros" (karaoke). */
  applyMultiMicMode(on) {
    if (on) {
      if (this.activeRemoteId !== null) this.multiIds.add(this.activeRemoteId);
    } else {
      const keep = this.multiIds.size ? [...this.multiIds][0] : this.activeRemoteId;
      for (const c of this.clients.values()) if (c.role === 'remote') c.micMuted = false;
      for (const id of this.multiIds) {
        this.broadcastToRole('host', { type: 'stream', status: 'stopped', remoteId: id, reason: 'mode', multi: true });
      }
      this.multiIds.clear();
      this.activeRemoteId = keep !== undefined && keep !== null ? keep : null;
      if (this.activeRemoteId !== null) {
        this.broadcastToRole('host', {
          type: 'stream', status: 'started', remoteId: this.activeRemoteId,
          name: this.activeName(), takeover: false,
          pcmRate: this.pcmRateOfId(this.activeRemoteId),
        });
      } else {
        this.broadcastToRole('host', { type: 'stream', status: 'stopped', reason: 'mode', name: null });
      }
    }
    this.broadcastPresence();
  }

  // -------------------------------------------------------------------------
  // HTTP / WebSocket entrante (desde el Worker)
  // -------------------------------------------------------------------------
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return Response.json({
        ok: true,
        hostOnline: this.countRole('host') > 0,
        remoteCount: this.countRole('remote'),
      });
    }

    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      return new Response('Se esperaba una conexión WebSocket', { status: 426 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    try { server.binaryType = 'arraybuffer'; } catch (_) { /* ignorar */ }

    this.handleConnection(server, url);
    return new Response(null, { status: 101, webSocket: client });
  }

  handleConnection(ws, url) {
    const params = url.searchParams;
    const role = params.get('role') === 'host' ? 'host' : 'remote';
    const client = {
      id: this.nextClientId++,
      role,
      name: role === 'host' ? 'Pantalla' : sanitizeName(params.get('name')),
      ws,
      micMuted: false,
      fx: fxDefaults(this.state),
      pcmRate: role === 'remote' ? pcmRateOf(params.get('pcm')) : 24000,
    };
    this.clients.set(client.id, client);

    this.sendTo(client, {
      type: 'welcome',
      id: client.id,
      role,
      state: this.state,
      hostOnline: this.countRole('host') > 0,
      remoteCount: this.countRole('remote'),
      activeRemoteId: this.activeRemoteId,
      activeName: this.activeName(),
      mics: this.micsList(),
      sampleRate: 48000,
      // Modo nube (respaldo por WebSocket): el celular agrupa 2 bloques
      // (256 muestras ≈ 10,7 ms) por mensaje para reducir el retardo de
      // agrupación sin disparar el tráfico como con 1.
      batchBlocks: 2,
      // Marca de soporte del control remoto (la usa la pestaña del celular).
      ctl: true,
      // Audio directo por WebRTC (DataChannel) en la misma red; si no hay
      // conexión directa, el audio sigue por el WebSocket del Durable Object.
      rtc: true,
    });
    this.broadcastPresence();

    // Si un host acaba de entrar y ya hay micrófonos activos, avisarle para
    // que reinicie sus buffers de reproducción.
    if (role === 'host') {
      if (this.state.multiMic) {
        for (const id of this.multiIds) {
          this.sendTo(client, { type: 'stream', status: 'started', remoteId: id, name: this.nameOf(id), multi: true, pcmRate: this.pcmRateOfId(id) });
        }
      } else if (this.activeRemoteId !== null) {
        this.sendTo(client, { type: 'stream', status: 'started', remoteId: this.activeRemoteId, name: this.activeName(), pcmRate: this.pcmRateOfId(this.activeRemoteId) });
      }
    }

    ws.addEventListener('message', (event) => this.handleMessage(client, event.data));
    const cleanup = () => this.cleanup(client);
    ws.addEventListener('close', cleanup);
    ws.addEventListener('error', cleanup);
  }

  cleanup(client) {
    if (!this.clients.has(client.id)) return;
    this.clients.delete(client.id);
    if (client.role === 'remote' && this.state.multiMic && this.multiIds.has(client.id)) {
      this.multiIds.delete(client.id);
      this.broadcastToRole('host', {
        type: 'stream', status: 'stopped', remoteId: client.id, reason: 'disconnected', multi: true,
      });
      this.broadcastPresence();
    } else if (client.role === 'remote' && client.id === this.activeRemoteId) {
      this.stopActiveRemote('disconnected');
    } else {
      this.broadcastPresence();
    }
  }

  // -------------------------------------------------------------------------
  // Mensajes: audio binario y mensajes JSON
  // -------------------------------------------------------------------------
  handleMessage(client, data) {
    // 1) Audio binario: solo los micrófonos activos; se reenvía a las pantallas.
    if (typeof data !== 'string') {
      let bytes = null;
      if (data instanceof ArrayBuffer) bytes = data;
      else if (ArrayBuffer.isView(data)) bytes = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      if (!bytes) return;
      if (client.role !== 'remote') return;
      if (this.state.muted) return;

      if (this.state.multiMic) {
        if (!this.multiIds.has(client.id) || client.micMuted) return;
        // Cabecera de 4 bytes LE con el ID del remitente (igual que server.js).
        const out = new Uint8Array(4 + bytes.byteLength);
        new DataView(out.buffer).setUint32(0, client.id, true);
        out.set(new Uint8Array(bytes), 4);
        for (const c of this.clients.values()) {
          if (c.role === 'host' && c.ws.readyState === OPEN) {
            try { c.ws.send(out); } catch (_) { /* ignorar */ }
          }
        }
      } else {
        if (client.id !== this.activeRemoteId) return;
        for (const c of this.clients.values()) {
          if (c.role === 'host' && c.ws.readyState === OPEN) {
            try { c.ws.send(bytes); } catch (_) { /* ignorar */ }
          }
        }
      }
      return;
    }

    // 2) Mensajes de control (JSON)
    let msg;
    try {
      msg = JSON.parse(data);
    } catch (_) {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'claim': {
        if (client.role !== 'remote') return;
        if (msg.pcmRate !== undefined) client.pcmRate = pcmRateOf(msg.pcmRate);
        if (this.state.multiMic) {
          client.micMuted = false;
          const joined = !this.multiIds.has(client.id);
          this.multiIds.add(client.id);
          this.broadcastToRole('host', {
            type: 'stream', status: 'started', remoteId: client.id, name: client.name,
            multi: true, joined, pcmRate: client.pcmRate,
          });
          this.broadcastPresence();
          break;
        }
        const prevActive = this.activeRemoteId;
        const wasActive = prevActive === client.id;
        this.activeRemoteId = client.id;
        const mutedChanged = this.state.muted === true;
        if (mutedChanged) {
          this.state = { ...this.state, muted: false };
          this.persistState();
          this.broadcastState();
        }
        this.broadcastToRole('host', {
          type: 'stream', status: 'started', remoteId: client.id, name: client.name,
          takeover: Boolean(prevActive && !wasActive), pcmRate: client.pcmRate,
        });
        this.broadcastPresence();
        break;
      }
      case 'release': {
        if (client.role !== 'remote') return;
        if (this.state.multiMic && this.multiIds.has(client.id)) {
          this.multiIds.delete(client.id);
          this.broadcastToRole('host', {
            type: 'stream', status: 'stopped', remoteId: client.id, reason: 'released', multi: true,
          });
          this.broadcastPresence();
          break;
        }
        if (client.id === this.activeRemoteId) this.stopActiveRemote('released');
        break;
      }
      case 'micpatch': {
        if (client.role !== 'remote') return;
        const patch = normalizePatch(msg.patch);
        const fx = {};
        for (const k of FX_KEYS) if (patch[k] !== undefined) fx[k] = patch[k];
        if (Object.keys(fx).length === 0) return;
        client.fx = { ...client.fx, ...fx };
        this.broadcastPresence();
        break;
      }
      case 'micmute': {
        if (client.role !== 'remote') return;
        client.micMuted = Boolean(msg.muted);
        if (!client.micMuted && this.state.multiMic) this.multiIds.add(client.id);
        this.broadcastPresence();
        break;
      }
      case 'state': {
        if (client.role !== 'host' && client.role !== 'remote') return;
        const patch = normalizePatch(msg.patch);
        if (Object.keys(patch).length === 0) return;
        const prevMulti = this.state.multiMic;
        const prevPerMic = this.state.perMicFx;
        this.state = { ...this.state, ...patch };
        if (patch.multiMic !== undefined && patch.multiMic !== prevMulti) {
          this.applyMultiMicMode(Boolean(this.state.multiMic));
        }
        if (patch.perMicFx !== undefined && patch.perMicFx !== Boolean(prevPerMic)) {
          for (const c of this.clients.values()) if (c.role === 'remote') c.fx = fxDefaults(this.state);
          this.broadcastPresence();
        }
        this.persistState();
        this.broadcastState();
        break;
      }
      case 'tvctl': {
        // La pestaña "Control remoto" del celular mueve el foco o escribe en la pantalla.
        if (client.role !== 'remote') return;
        const action = String(msg.action || '');
        if (!TV_CTL_ACTIONS.has(action)) return;
        const payload = { type: 'tvctl', action, from: client.id, fromName: client.name };
        if (action === 'type' || action === 'search') {
          const text = sanitizeCtlText(msg.text);
          if (!text) return;
          payload.text = text;
        }
        this.broadcastToRole('host', payload);
        break;
      }
      case 'rtc': {
        // Señalización WebRTC: el celular manda la oferta y la pantalla la
        // respuesta. El audio en vivo viaja directo por DataChannel si ambos
        // están en la misma red; este relé solo transporta el SDP.
        if (client.role !== 'remote' && client.role !== 'host') return;
        const data = msg.data;
        if (!data || typeof data !== 'object') return;
        const kind = data.kind === 'offer' || data.kind === 'answer' ? data.kind : '';
        const sdp = typeof data.sdp === 'string' ? data.sdp : '';
        const seq = Number(data.seq);
        if (!kind || !sdp || sdp.length > 20000 || !Number.isFinite(seq)) return;
        const payload = { type: 'rtc', from: client.id, data: { kind, sdp, seq } };
        if (kind === 'offer') {
          if (client.role !== 'remote') return;
          this.broadcastToRole('host', payload);
        } else {
          if (client.role !== 'host') return;
          const to = Number(msg.to);
          if (!Number.isInteger(to)) return;
          const target = this.clients.get(to);
          if (!target || target.role !== 'remote') return;
          this.sendTo(target, payload);
        }
        break;
      }
      case 'rtc-mode': {
        // Aviso de cambio de transporte (directo <-> relé) para que la
        // pantalla reinicie el colchón del micrófono sin mezclar caminos.
        if (client.role !== 'remote' || typeof msg.on !== 'boolean') return;
        if (msg.on && msg.pcmRate !== undefined) client.pcmRate = pcmRateOf(msg.pcmRate);
        this.broadcastToRole('host', { type: 'rtc-mode', from: client.id, on: msg.on, pcmRate: client.pcmRate });
        break;
      }
      case 'ping': {
        this.sendTo(client, { type: 'pong', t: msg.t });
        break;
      }
      default:
        break;
    }
  }
}
