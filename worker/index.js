// Entrada del Worker de Cloudflare para VozTV.
// - Sirve la interfaz estática (carpeta public/) con los Static Assets.
// - /api/info, /api/health, /api/yt-search
// - /ws  -> Durable Object Room (señalización + retransmisión de audio)
// - /m, /remote, /tv -> rutas amigables

import QRCode from 'qrcode-generator';
import { Room } from './room.js';
import { ytSearch } from './yt.js';

export { Room };

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function qrSvgFor(text) {
  const qr = QRCode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 8, margin: 2, scalable: true })
    .replace('fill="white"', 'fill="#ffffff"')
    .replace('<path ', '<path fill="#0d0b1f" ');
}

function roomStub(env) {
  return env.ROOM.get(env.ROOM.idFromName('main'));
}

// Se pide la ruta "limpia" a ASSETS: con html_handling auto-trailing-slash,
// pedir "/remote.html" redirige (307) a "/remote" y causaría un bucle.
const REWRITES = new Map([
  ['/m', '/remote'],
  ['/m/', '/remote'],
  ['/remote', '/remote'],
  ['/remote/', '/remote'],
  ['/tv', '/'],
  ['/tv/', '/'],
]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // --- WebSocket: sala de VozTV -----------------------------------------
    if (pathname === '/ws') {
      if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
        return new Response('Se esperaba una conexión WebSocket', { status: 426 });
      }
      return roomStub(env).fetch(request);
    }

    // --- API ---------------------------------------------------------------
    if (pathname === '/api/info') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return json({ error: 'Método no permitido' }, 405);
      }
      const remoteUrl = `${url.origin}/m`;
      let svg = '';
      try {
        svg = qrSvgFor(remoteUrl);
      } catch (err) {
        return json({ error: 'No se pudo generar el código QR', detail: String(err && err.message) }, 500);
      }
      return json({
        app: 'VozTV',
        version: '1.0.0',
        runtime: 'cloudflare',
        lanIps: [],
        primaryIp: '',
        httpsPort: 443,
        remoteUrl,
        hostUrl: `${url.origin}/`,
        lanUrl: `${url.origin}/`,
        qrSvg: svg,
        publicUrl: true,
        serverTime: Date.now(),
      });
    }

    if (pathname === '/api/health') {
      return roomStub(env).fetch(new Request('https://room.internal/health'));
    }

    if (pathname === '/api/yt-search') {
      const q = (url.searchParams.get('q') || '').trim().slice(0, 120);
      if (!q) return json({ ok: false, error: 'Falta la búsqueda (q)' }, 400);
      try {
        const items = await ytSearch(q);
        return json({ ok: true, query: q, items });
      } catch (err) {
        console.warn('[VozTV] Búsqueda de YouTube falló:', err && err.message);
        return json({ ok: false, error: 'No se pudo buscar en YouTube. ¿Intentas de nuevo?' });
      }
    }

    // --- Rutas amigables -----------------------------------------------------
    if (REWRITES.has(pathname)) {
      const target = new URL(REWRITES.get(pathname), url);
      return env.ASSETS.fetch(new Request(target.toString(), request));
    }
    if (pathname === '/favicon.ico') {
      return Response.redirect(new URL('/favicon.svg', url).toString(), 302);
    }

    // --- Archivos estáticos (fallback; normalmente los sirve ASSETS) --------
    return env.ASSETS.fetch(request);
  },
};
