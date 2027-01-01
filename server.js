#!/usr/bin/env node
'use strict';

/**
 * VozTV · Servidor local
 * ------------------------------------------------------------------
 *  - Sirve la pantalla grande ("host") y el control remoto del celular.
 *  - Genera un certificado HTTPS local (necesario para usar el micrófono).
 *  - Retransmite el audio PCM del celular a la pantalla por WebSocket.
 *  - Guarda el estado de los efectos y lo sincroniza entre todos.
 *
 *  No requiere internet: todo viaja por la red Wi-Fi local.
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { WebSocketServer, WebSocket } = require('ws');
const QRCode = require('qrcode');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const CERTS_DIR = path.join(ROOT, 'certs');

const HTTPS_PORT = parseInt(process.env.PORT || '3443', 10);
const HTTP_PORT = parseInt(process.env.HTTP_PORT || '3080', 10);
const PUBLIC_URL = process.env.PUBLIC_URL ? String(process.env.PUBLIC_URL).replace(/\/+$/, '') : null;

// ---------------------------------------------------------------------------
// Utilidades de red
// ---------------------------------------------------------------------------

function getLanIps() {
  const nets = os.networkInterfaces();
  const out = [];
  for (const [name, addrs] of Object.entries(nets)) {
    for (const addr of addrs || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (addr.address.startsWith('169.254.')) continue;
      // Preferimos Wi-Fi/Ethernet real sobre VPN o puentes virtuales.
      let score = 50;
      if (/^en\d+$/.test(name)) score = parseInt(name.slice(2), 10) || 0;
      else if (/^(eth|wlan|wi-fi)/i.test(name)) score = 2;
      else if (/^(utun|tun|tap|awdl|llw|bridge|vbox|vmnet|docker|zt)/i.test(name)) score = 90;
      out.push({ name, address: addr.address, score });
    }
  }
  out.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
  const seen = new Set();
  return out.filter((x) => (seen.has(x.address) ? false : (seen.add(x.address), true)));
}

const LAN = getLanIps();
const LAN_IPS = LAN.map((x) => x.address);
const PRIMARY_IP = LAN_IPS[0] || '127.0.0.1';

function portSuffix(port) {
  return Number(port) === 443 ? '' : `:${port}`;
}

const ORIGIN = PUBLIC_URL || `https://${PRIMARY_IP}${portSuffix(HTTPS_PORT)}`;
const REMOTE_URL = `${ORIGIN}/m`;
const HOST_URL = `https://localhost${portSuffix(HTTPS_PORT)}/`;

// ---------------------------------------------------------------------------
// Certificado HTTPS local (autofirmado)
// ---------------------------------------------------------------------------


function ensureCertificate() {
  fs.mkdirSync(CERTS_DIR, { recursive: true });
  const keyPath = path.join(CERTS_DIR, 'key.pem');
  const certPath = path.join(CERTS_DIR, 'cert.pem');
  const metaPath = path.join(CERTS_DIR, 'meta.json');
  const cnfPath = path.join(CERTS_DIR, 'openssl.cnf');

  const wantedIps = Array.from(new Set(['127.0.0.1', ...LAN_IPS])).sort();
  let meta = null;
  try {
    meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch (_) { /* sin metadatos */ }

  const valid =
    meta &&
    fs.existsSync(keyPath) &&
    fs.existsSync(certPath) &&
    JSON.stringify(meta.ips) === JSON.stringify(wantedIps) &&
    typeof meta.expiresAt === 'number' &&
    Date.now() < meta.expiresAt - 7 * 24 * 3600 * 1000;

  if (!valid) {
    const altNames = [
      'DNS.1 = localhost',
      ...wantedIps.map((ip, i) => `IP.${i + 1} = ${ip}`),
    ].join('\n');

    const cnf = `[req]
distinguished_name = dn
x509_extensions = v3_req
prompt = no

[dn]
CN = VozTV Local
O = VozTV

[v3_req]
subjectAltName = @alt_names
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth

[alt_names]
${altNames}
`;
    fs.writeFileSync(cnfPath, cnf, { mode: 0o600 });

    const candidates = [
      process.env.OPENSSL_BIN,
      'openssl',
      '/opt/homebrew/bin/openssl',
      '/usr/local/bin/openssl',
      '/usr/bin/openssl',
    ].filter(Boolean);

    let lastError = null;
    let generated = false;
    for (const bin of candidates) {
      try {
        execFileSync(
          bin,
          [
            'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256',
            '-days', '365',
            '-keyout', keyPath,
            '-out', certPath,
            '-config', cnfPath,
          ],
          { stdio: ['ignore', 'ignore', 'pipe'] }
        );
        generated = true;
        break;
      } catch (err) {
        lastError = err;
      }
    }
    if (!generated) {
      console.error('\n[VozTV] No se pudo generar el certificado HTTPS con OpenSSL.');
      if (lastError && lastError.stderr) console.error(String(lastError.stderr));
      console.error('Instala OpenSSL (por ejemplo: brew install openssl) y vuelve a intentarlo.\n');
      process.exit(1);
    }
    fs.chmodSync(keyPath, 0o600);
    fs.writeFileSync(
      metaPath,
      JSON.stringify({ ips: wantedIps, expiresAt: Date.now() + 365 * 24 * 3600 * 1000 }, null, 2)
    );
    console.log('· Certificado HTTPS local generado para:', wantedIps.join(', '));
  }

  return {
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
  };
}

// ---------------------------------------------------------------------------
// Estado compartido de efectos
// ---------------------------------------------------------------------------

const EFFECTS = [
  'original', 'autotune', 'trap', 'reverb', 'echo', 'estadio', 'robot', 'chipmunk',
  'monster', 'octavas', 'chorus', 'megaphone', 'telephone', 'lofi', 'distortion',
];

const DEFAULT_STATE = Object.freeze({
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
const FX_KEYS = [
  'effect', 'intensity', 'reverbSize', 'echoTime', 'echoFeedback',
  'autotuneKey', 'autotuneScale', 'chipmunkPitch', 'monsterPitch',
  'robotRate', 'chorusRate', 'trapSpeed',
];

// Acciones que puede enviar la pestaña "Control remoto" del celular.
const TV_CTL_ACTIONS = new Set(['up', 'down', 'left', 'right', 'ok', 'back', 'music', 'mixer', 'type', 'search']);
function sanitizeCtlText(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function fxDefaults(state) {
  const out = {};
  for (const k of FX_KEYS) out[k] = state[k];
  return out;
}

let state = { ...DEFAULT_STATE };

const NUMERIC_RULES = {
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

function normalizePatch(patch) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;

  if (typeof patch.effect === 'string' && EFFECTS.includes(patch.effect)) {
    out.effect = patch.effect;
  }
  if (patch.autotuneScale === 'major' || patch.autotuneScale === 'minor') {
    out.autotuneScale = patch.autotuneScale;
  }
  if (typeof patch.muted === 'boolean') {
    out.muted = patch.muted;
  }
  if (typeof patch.multiMic === 'boolean') {
    out.multiMic = patch.multiMic;
  }
  if (typeof patch.perMicFx === 'boolean') {
    out.perMicFx = patch.perMicFx;
  }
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

// ---------------------------------------------------------------------------
// Servidor HTTPS + archivos estáticos + API
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

// ---------------------------------------------------------------------------
// Búsqueda en YouTube (modo música): sin API key, interpreta la página
// pública de resultados. Solo se usa cuando la pantalla pide buscar.
// ---------------------------------------------------------------------------

function extractJsonObject(text, marker) {
  const i = text.indexOf(marker);
  if (i < 0) return null;
  const start = text.indexOf('{', i);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let k = start; k < text.length; k++) {
    const ch = text[k];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, k + 1);
    }
  }
  return null;
}

function collectVideoRenderers(node, out) {
  if (!node || typeof node !== 'object' || out.length >= 40) return;
  if (Array.isArray(node)) {
    for (const x of node) collectVideoRenderers(x, out);
    return;
  }
  if (node.videoRenderer) out.push(node.videoRenderer);
  for (const key of Object.keys(node)) collectVideoRenderers(node[key], out);
}

async function ytSearch(query) {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=en`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 9000);
  let html;
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'accept-language': 'en-US,en;q=0.9',
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    html = await res.text();
  } finally {
    clearTimeout(timer);
  }
  const jsonText = extractJsonObject(html, 'ytInitialData =');
  if (!jsonText) throw new Error('Respuesta de YouTube no reconocida');
  let data;
  try {
    data = JSON.parse(jsonText);
  } catch (_) {
    throw new Error('JSON de YouTube inválido');
  }
  const found = [];
  collectVideoRenderers(data, found);
  const seen = new Set();
  const items = [];
  for (const v of found) {
    const id = v && v.videoId;
    if (!id || !/^[\w-]{11}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const thumbList = v.thumbnail && v.thumbnail.thumbnails;
    items.push({
      id,
      title: (v.title && v.title.runs && v.title.runs[0] && v.title.runs[0].text) || 'Sin título',
      author: (v.ownerText && v.ownerText.runs && v.ownerText.runs[0] && v.ownerText.runs[0].text) || '',
      duration: (v.lengthText && v.lengthText.simpleText) || '',
      views: (v.viewText && v.viewText.simpleText) || '',
      thumb: Array.isArray(thumbList) && thumbList.length ? thumbList[thumbList.length - 1].url : '',
    });
    if (items.length >= 15) break;
  }
  return items;
}

let qrCache = { url: null, svg: null };

async function getQrSvg(url) {
  if (qrCache.url === url && qrCache.svg) return qrCache.svg;
  const svg = await QRCode.toString(url, {
    type: 'svg',
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 512,
    color: { dark: '#0d0b1f', light: '#ffffff' },
  });
  qrCache = { url, svg };
  return svg;
}

let httpsServer;

async function handleRequest(req, res) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'https://localhost').pathname);
  } catch (_) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Solicitud inválida');
    return;
  }

  // Cabeceras comunes
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()');

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
    res.end('Método no permitido');
    return;
  }

  if (pathname === '/api/info') {
    try {
      const svg = await getQrSvg(REMOTE_URL);
      sendJson(res, 200, {
        app: 'VozTV',
        version: '1.0.0',
        lanIps: LAN_IPS,
        primaryIp: PRIMARY_IP,
        httpsPort: HTTPS_PORT,
        remoteUrl: REMOTE_URL,
        hostUrl: HOST_URL,
        lanUrl: `https://${PRIMARY_IP}${portSuffix(HTTPS_PORT)}/`,
        qrSvg: svg,
        publicUrl: Boolean(PUBLIC_URL),
        serverTime: Date.now(),
      });
    } catch (err) {
      sendJson(res, 500, { error: 'No se pudo generar el código QR', detail: String(err && err.message) });
    }
    return;
  }

  if (pathname === '/api/health') {
    sendJson(res, 200, { ok: true, hostOnline: countRole('host') > 0, remoteCount: countRole('remote') });
    return;
  }

  if (pathname === '/api/yt-search') {
    let q = '';
    try {
      q = new URL(req.url, 'https://localhost').searchParams.get('q') || '';
    } catch (_) { /* ignorar */ }
    q = q.trim().slice(0, 120);
    if (!q) {
      sendJson(res, 400, { ok: false, error: 'Falta la búsqueda (q)' });
      return;
    }
    try {
      const items = await ytSearch(q);
      sendJson(res, 200, { ok: true, query: q, items });
    } catch (err) {
      console.warn('[VozTV] Búsqueda de YouTube falló:', err && err.message);
      sendJson(res, 200, { ok: false, error: 'No se pudo buscar en YouTube. ¿La Mac tiene internet?' });
    }
    return;
  }

  // Rutas amigables
  let rel = pathname;
  if (rel === '/' || rel === '/index.html' || rel === '/tv' || rel === '/tv/') rel = '/index.html';
  else if (rel === '/m' || rel === '/m/' || rel === '/remote' || rel === '/remote/') rel = '/remote.html';
  else if (rel === '/favicon.ico') rel = '/favicon.svg';

  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Acceso denegado');
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('No encontrado');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const isHtml = ext === '.html';
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': isHtml ? 'no-store' : 'no-cache',
      'Content-Length': data.length,
    });
    if (req.method === 'HEAD') res.end();
    else res.end(data);
  });
}

// ---------------------------------------------------------------------------
// WebSocket: señalización, estado y audio
// ---------------------------------------------------------------------------

const clients = new Set();
let nextClientId = 1;
let activeRemoteId = null;
const multiIds = new Set();   // Celulares en la mezcla del modo "varios micros" (orden de entrada)

function countRole(role) {
  let n = 0;
  for (const c of clients) if (c.role === role) n += 1;
  return n;
}

function sendTo(client, payload) {
  if (client.ws.readyState !== WebSocket.OPEN) return;
  try {
    client.ws.send(JSON.stringify(payload));
  } catch (_) { /* ignorar */ }
}

function broadcastJson(payload) {
  const raw = JSON.stringify(payload);
  for (const c of clients) {
    if (c.ws.readyState === WebSocket.OPEN) {
      try { c.ws.send(raw); } catch (_) { /* ignorar */ }
    }
  }
}

function broadcastToRole(role, payload) {
  const raw = JSON.stringify(payload);
  for (const c of clients) {
    if (c.role === role && c.ws.readyState === WebSocket.OPEN) {
      try { c.ws.send(raw); } catch (_) { /* ignorar */ }
    }
  }
}

function nameOf(id) {
  if (id === null || id === undefined) return null;
  for (const c of clients) if (c.id === id) return c.name;
  return null;
}

function activeName() {
  return nameOf(activeRemoteId);
}

/** Lista de celulares con el estado de su micrófono (para la UI de todos). */
function micsList() {
  const out = [];
  for (const c of clients) {
    if (c.role !== 'remote') continue;
    const on = state.multiMic ? multiIds.has(c.id) : c.id === activeRemoteId;
    out.push({ id: c.id, name: c.name, on, muted: Boolean(c.micMuted), pcmRate: c.pcmRate || 24000, fx: { ...c.fx } });
  }
  return out;
}

function broadcastPresence() {
  const hostOnline = countRole('host') > 0;
  const remoteCount = countRole('remote');
  broadcastJson({
    type: 'presence',
    hostOnline,
    remoteCount,
    activeRemoteId,
    activeName: activeName(),
    mics: micsList(),
  });
}

function broadcastState() {
  broadcastJson({ type: 'state', state });
}

function stopActiveRemote(reason) {
  if (activeRemoteId === null) return;
  activeRemoteId = null;
  broadcastToRole('host', { type: 'stream', status: 'stopped', reason: reason || 'stopped', name: null });
  broadcastPresence();
}

/** Alterna entre modo "un micrófono" y modo "varios micros" (karaoke). */
function applyMultiMicMode(on) {
  if (on) {
    // El celular que estaba activo en modo solo se suma a la mezcla.
    if (activeRemoteId !== null) multiIds.add(activeRemoteId);
  } else {
    // Queda un solo celular: el primero que entró a la mezcla (o el actual).
    const keep = multiIds.size ? [...multiIds][0] : activeRemoteId;
    for (const c of clients) if (c.role === 'remote') c.micMuted = false;
    for (const id of multiIds) {
      broadcastToRole('host', { type: 'stream', status: 'stopped', remoteId: id, reason: 'mode', multi: true });
    }
    multiIds.clear();
    activeRemoteId = keep !== undefined && keep !== null ? keep : null;
    if (activeRemoteId !== null) {
      broadcastToRole('host', {
        type: 'stream', status: 'started', remoteId: activeRemoteId, name: activeName(),
        takeover: false, pcmRate: pcmRateOfId(activeRemoteId),
      });
    } else {
      broadcastToRole('host', { type: 'stream', status: 'stopped', reason: 'mode', name: null });
    }
  }
  broadcastPresence();
}

function sanitizeName(value) {
  const raw = String(value || '').replace(/[^\p{L}\p{N} ._\-()]/gu, '').trim().slice(0, 32);
  if (!raw) return 'Celular';
  return raw;
}

/** Frecuencia PCM anunciada por el celular (por defecto 24 kHz, remotos antiguos). */
function pcmRateOf(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 8000 && n <= 96000 ? Math.round(n) : 24000;
}

function pcmRateOfId(id) {
  for (const c of clients) if (c.id === id) return c.pcmRate || 24000;
  return 24000;
}

function attachWebSocket(server) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 128 * 1024 });

  wss.on('connection', (ws, req) => {
    let params;
    try {
      params = new URL(req.url, 'https://localhost').searchParams;
    } catch (_) {
      ws.close(1008, 'URL inválida');
      return;
    }
    const role = params.get('role') === 'host' ? 'host' : 'remote';
    const client = {
      id: nextClientId++,
      role,
      name: role === 'host' ? 'Pantalla' : sanitizeName(params.get('name')),
      ws,
      alive: true,
      micMuted: false,   // silencio individual (modo "varios micros")
      fx: fxDefaults(state),   // efecto elegido por este celular (modo perMicFx)
      pcmRate: role === 'remote' ? pcmRateOf(params.get('pcm')) : 24000,
    };
    clients.add(client);

    sendTo(client, {
      type: 'welcome',
      id: client.id,
      role,
      state,
      hostOnline: countRole('host') > 0,
      remoteCount: countRole('remote'),
      activeRemoteId,
      activeName: activeName(),
      mics: micsList(),
      sampleRate: 48000,
      // Audio directo por WebRTC (DataChannel) entre celular y pantalla en la
      // misma red; el relé WebSocket sigue disponible como respaldo.
      rtc: true,
    });
    broadcastPresence();

    // Si un host acaba de entrar y ya hay micrófonos activos, avisarle para
    // que reinicie sus buffers de reproducción.
    if (role === 'host') {
      if (state.multiMic) {
        for (const id of multiIds) {
          sendTo(client, { type: 'stream', status: 'started', remoteId: id, name: nameOf(id), multi: true, pcmRate: pcmRateOfId(id) });
        }
      } else if (activeRemoteId !== null) {
        sendTo(client, { type: 'stream', status: 'started', remoteId: activeRemoteId, name: activeName(), pcmRate: pcmRateOfId(activeRemoteId) });
      }
    }

    ws.on('pong', () => { client.alive = true; });

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        // Solo los micrófonos activos envían audio; se reenvía a las pantallas.
        // En modo "varios micros" cada paquete se etiqueta con el ID del
        // remitente (4 bytes) para que la pantalla mezcle todas las voces.
        if (client.role !== 'remote') return;
        if (state.muted) return;
        if (state.multiMic) {
          if (!multiIds.has(client.id) || client.micMuted) return;
          const hdr = Buffer.allocUnsafe(4);
          hdr.writeUInt32LE(client.id, 0);
          const frame = Buffer.concat([hdr, data], 4 + data.length);
          for (const c of clients) {
            if (c.role === 'host' && c.ws.readyState === WebSocket.OPEN) {
              c.ws.send(frame, { binary: true });
            }
          }
        } else {
          if (client.id !== activeRemoteId) return;
          for (const c of clients) {
            if (c.role === 'host' && c.ws.readyState === WebSocket.OPEN) {
              c.ws.send(data, { binary: true });
            }
          }
        }
        return;
      }

      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch (_) {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      switch (msg.type) {
        case 'claim': {
          if (client.role !== 'remote') return;
          if (msg.pcmRate !== undefined) client.pcmRate = pcmRateOf(msg.pcmRate);
          if (state.multiMic) {
            // Modo karaoke: el celular se suma a la mezcla sin cortar a los demás.
            client.micMuted = false;
            const joined = !multiIds.has(client.id);
            multiIds.add(client.id);
            broadcastToRole('host', {
              type: 'stream', status: 'started', remoteId: client.id, name: client.name,
              multi: true, joined, pcmRate: client.pcmRate,
            });
            broadcastPresence();
            break;
          }
          const prevActive = activeRemoteId;
          const wasActive = prevActive === client.id;
          activeRemoteId = client.id;
          const mutedChanged = state.muted === true;
          if (mutedChanged) {
            state = { ...state, muted: false };
            broadcastState();
          }
          // Siempre avisamos "started" para que la pantalla reinicie su buffer.
          // "takeover" solo si otro celular tenía el micrófono antes.
          broadcastToRole('host', {
            type: 'stream', status: 'started', remoteId: client.id, name: client.name,
            takeover: Boolean(prevActive && !wasActive), pcmRate: client.pcmRate,
          });
          broadcastPresence();
          break;
        }
        case 'release': {
          if (client.role !== 'remote') return;
          if (state.multiMic && multiIds.has(client.id)) {
            multiIds.delete(client.id);
            broadcastToRole('host', {
              type: 'stream', status: 'stopped', remoteId: client.id, reason: 'released', multi: true,
            });
            broadcastPresence();
            break;
          }
          if (client.id === activeRemoteId) {
            stopActiveRemote('released');
          }
          break;
        }
        case 'micpatch': {
          // El celular cambia SU propio efecto (modo "cada micrófono elige").
          if (client.role !== 'remote') return;
          const patch = normalizePatch(msg.patch);
          const fx = {};
          for (const k of FX_KEYS) if (patch[k] !== undefined) fx[k] = patch[k];
          if (Object.keys(fx).length === 0) return;
          client.fx = { ...client.fx, ...fx };
          broadcastPresence();
          break;
        }
        case 'micmute': {
          // Silencio individual en modo "varios micros": solo afecta a este celular.
          if (client.role !== 'remote') return;
          client.micMuted = Boolean(msg.muted);
          if (!client.micMuted && state.multiMic) multiIds.add(client.id);
          broadcastPresence();
          break;
        }
        case 'state': {
          if (client.role !== 'host' && client.role !== 'remote') return;
          const patch = normalizePatch(msg.patch);
          if (Object.keys(patch).length === 0) return;
          const prevMulti = state.multiMic;
          const prevPerMic = state.perMicFx;
          state = { ...state, ...patch };
          if (patch.multiMic !== undefined && patch.multiMic !== prevMulti) {
            applyMultiMicMode(Boolean(state.multiMic));
          }
          if (patch.perMicFx !== undefined && patch.perMicFx !== Boolean(prevPerMic)) {
            // Al cambiar el modo, cada celular parte del efecto que estaba
            // en pantalla (o vuelve a él al desactivar).
            for (const c of clients) if (c.role === 'remote') c.fx = fxDefaults(state);
            broadcastPresence();
          }
          broadcastState();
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
          broadcastToRole('host', payload);
          break;
        }
        case 'rtc': {
          // Señalización WebRTC (oferta del celular -> pantalla; respuesta al
          // revés). Solo se reenvía SDP acotado; el audio va por DataChannel.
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
            broadcastToRole('host', payload);
          } else {
            if (client.role !== 'host') return;
            const to = Number(msg.to);
            if (!Number.isInteger(to)) return;
            let target = null;
            for (const c of clients) {
              if (c.id === to && c.role === 'remote') { target = c; break; }
            }
            if (target) sendTo(target, payload);
          }
          break;
        }
        case 'rtc-mode': {
          // El celular avisa que empieza o deja de enviar audio directo.
          if (client.role !== 'remote' || typeof msg.on !== 'boolean') return;
          if (msg.on && msg.pcmRate !== undefined) client.pcmRate = pcmRateOf(msg.pcmRate);
          broadcastToRole('host', { type: 'rtc-mode', from: client.id, on: msg.on, pcmRate: client.pcmRate });
          break;
        }
        case 'ping': {
          sendTo(client, { type: 'pong', t: msg.t });
          break;
        }
        default:
          break;
      }
    });

    const cleanup = () => {
      if (!clients.has(client)) return;
      clients.delete(client);
      if (client.role === 'remote' && state.multiMic && multiIds.has(client.id)) {
        multiIds.delete(client.id);
        broadcastToRole('host', {
          type: 'stream', status: 'stopped', remoteId: client.id, reason: 'disconnected', multi: true,
        });
        broadcastPresence();
      } else if (client.role === 'remote' && client.id === activeRemoteId) {
        stopActiveRemote('disconnected');
      } else {
        broadcastPresence();
      }
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  const heartbeat = setInterval(() => {
    for (const c of clients) {
      if (!c.alive) {
        try { c.ws.terminate(); } catch (_) { /* ignorar */ }
        continue;
      }
      c.alive = false;
      try { c.ws.ping(); } catch (_) { /* ignorar */ }
    }
  }, 15000);
  heartbeat.unref();

  return wss;
}

// ---------------------------------------------------------------------------
// Arranque
// ---------------------------------------------------------------------------

function main() {
  const creds = ensureCertificate();

  httpsServer = https.createServer(
    {
      key: creds.key,
      cert: creds.cert,
      minVersion: 'TLSv1.2',
    },
    (req, res) => {
      handleRequest(req, res).catch((err) => {
        console.error('[VozTV] Error en petición:', err);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Error interno');
        } else {
          res.end();
        }
      });
    }
  );

  attachWebSocket(httpsServer);

  httpsServer.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\n[VozTV] El puerto HTTPS ${HTTPS_PORT} ya está ocupado.`);
      console.error('Cierra la otra instancia o ejecuta: PORT=3444 HTTP_PORT=3081 npm start\n');
    } else {
      console.error('[VozTV] Error del servidor HTTPS:', err);
    }
    process.exit(1);
  });

  httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
    // Redirección HTTP -> HTTPS (cómoda si escribes http://localhost:3080)
    const httpServer = http.createServer((req, res) => {
      const hostHeader = String(req.headers.host || '').split(':')[0];
      const host = hostHeader === 'localhost' || hostHeader === '127.0.0.1' ? 'localhost' : hostHeader || PRIMARY_IP;
      const target = PUBLIC_URL || `https://${host}${portSuffix(HTTPS_PORT)}${req.url || '/'}`;
      res.writeHead(302, { Location: target, 'Cache-Control': 'no-store' });
      res.end();
    });
    httpServer.on('error', (err) => {
      console.warn(`[VozTV] Aviso: no se pudo abrir el redirect HTTP en :${HTTP_PORT} (${err.code}). Lo demás funciona igual.`);
    });
    httpServer.listen(HTTP_PORT, '0.0.0.0', () => {
      printBanner();
    });
  });
}

function printBanner() {
  const line = '─'.repeat(64);
  console.log(`\n┌${line}┐`);
  console.log('  🎤  VozTV · Estudio de voz en vivo — servidor local listo');
  console.log(`└${line}┘\n`);
  console.log('  PANTALLA (abre esto en tu Mac / TV):');
  console.log(`    ${HOST_URL}`);
  console.log(`    https://${PRIMARY_IP}${portSuffix(HTTPS_PORT)}/`);
  console.log('\n  CELULAR (escanea el QR que aparece en la pantalla):');
  console.log(`    ${REMOTE_URL}`);
  if (PUBLIC_URL) console.log('    (usando PUBLIC_URL)');
  console.log('\n  Redes detectadas:');
  for (const net of LAN) console.log(`    · ${net.name.padEnd(8)} ${net.address}`);
  if (LAN.length === 0) {
    console.log('    ⚠️  No se detectó Wi-Fi/Ethernet. Conecta tu Mac a la red local.');
  }
  console.log(`\n  HTTP (solo redirige a HTTPS): http://localhost:${HTTP_PORT}`);
  console.log('\n  Notas:');
  console.log('   · La primera vez el navegador avisará del certificado local: acepta "Continuar / Visitar sitio".');
  console.log('   · El celular y la Mac deben estar en la misma red Wi-Fi.');
  console.log('   · Si macOS pregunta si Node puede aceptar conexiones entrantes, elige "Permitir".');
  console.log('   · Ctrl+C para detener el servidor.\n');
}

process.on('SIGINT', () => {
  console.log('\n[VozTV] Cerrando servidor…');
  for (const c of clients) { try { c.ws.close(1001, 'Servidor detenido'); } catch (_) {} }
  if (httpsServer) httpsServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 400).unref();
});

main();
