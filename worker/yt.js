// Búsqueda en YouTube sin API key: interpreta la página pública de resultados.
// Misma lógica que ytSearch() de server.js, adaptada al runtime de Workers.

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
  if (!node || typeof node !== 'object' || out.length >= 120) return;
  if (Array.isArray(node)) {
    for (const x of node) collectVideoRenderers(x, out);
    return;
  }
  if (node.videoRenderer) out.push(node.videoRenderer);
  for (const key of Object.keys(node)) collectVideoRenderers(node[key], out);
}

export async function ytSearch(query) {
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
