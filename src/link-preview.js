/* Server-side link metadata fetch, shared by the Workers entry point and the
   Pages Function. No third-party service is involved: we request the linked
   site directly and return only a small, sanitised set of fields. */

const MAX_BYTES = 256 * 1024;
const TIMEOUT_MS = 6000;

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'Content-Type': 'application/json;charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
});

function blockedHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host === '::1' || host.startsWith('[')) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a === 169 && b === 254 ||
        a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31) return true;
  }
  return false;
}

function decodeEntities(value = '') {
  return String(value)
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/<[^>]*>/g, '')
    .trim();
}

function attr(tag, name) {
  const match = tag.match(new RegExp(`${name}\\s*=\\s*(["'])(.*?)\\1`, 'i'));
  return match ? decodeEntities(match[2]) : '';
}

function absolute(value, base) {
  if (!value) return '';
  try {
    const url = new URL(value, base);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
  } catch (_) {
    return '';
  }
}

function parseMetadata(html, target) {
  const head = html.slice(0, MAX_BYTES);
  const values = {};
  for (const tag of head.match(/<meta\b[^>]*>/gi) || []) {
    const key = (attr(tag, 'property') || attr(tag, 'name') || '').toLowerCase();
    const content = attr(tag, 'content');
    if (key && content && !values[key]) values[key] = content;
  }
  const titleTag = head.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = values['og:title'] || values['twitter:title'] ||
    (titleTag ? decodeEntities(titleTag[1]) : '');
  const description = values['og:description'] || values['description'] || values['twitter:description'] || '';
  const image = absolute(values['og:image'] || values['twitter:image'] || values['image'], target.href);

  let favicon = absolute(new URL('/favicon.ico', target.origin).href, target.href);
  for (const tag of head.match(/<link\b[^>]*>/gi) || []) {
    if (/rel\s*=\s*["'](?:icon|shortcut icon|apple-touch-icon)/i.test(tag)) {
      const href = absolute(attr(tag, 'href'), target.href);
      if (href) { favicon = href; break; }
    }
  }

  return {
    title: title.slice(0, 200),
    description: description.slice(0, 300),
    image,
    favicon,
    siteName: (values['og:site_name'] || target.hostname).slice(0, 80),
  };
}

export async function handlePreview(request, env, context) {
  const given = new URL(request.url).searchParams.get('url');
  if (!given) return json({ error: 'Missing url parameter' }, 400);

  let target;
  try {
    target = new URL(given);
  } catch (_) {
    return json({ error: 'Invalid URL' }, 400);
  }
  if (!['http:', 'https:'].includes(target.protocol) || blockedHost(target.hostname)) {
    return json({ error: 'Unsupported URL' }, 400);
  }

  const cache = caches.default;
  const cacheKey = new URL(`https://jotpaste.invalid/preview?url=${encodeURIComponent(target.href)}`);
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(target.href, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': 'JotpasteLinkPreview/1.0', Accept: 'text/html,application/xhtml+xml' },
    });
    if (!response.ok) return json({ error: 'Upstream returned an error' }, 502);
    const finalUrl = new URL(response.url);
    if (blockedHost(finalUrl.hostname)) return json({ error: 'Redirect blocked' }, 400);

    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;
    while (received < MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
    }
    try { await reader.cancel(); } catch (_) { /* stream already closed */ }

    const combined = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) { combined.set(chunk, offset); offset += chunk.length; }
    const html = new TextDecoder().decode(combined);
    const result = parseMetadata(html, finalUrl);

    const output = json(result);
    context?.waitUntil?.(cache.put(cacheKey, output.clone()));
    return output;
  } catch (error) {
    return json({ error: 'Preview unavailable' }, 502);
  } finally {
    clearTimeout(timer);
  }
}
