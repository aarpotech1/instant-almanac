/* Instant Almanac server: static PWA host + safety beacon API.
 *
 * Pure Node stdlib (no dependencies). Endpoints:
 *   GET  /api/health              -> { ok, emailConfigured }
 *   GET  /api/address?lat&lon     -> { address, components }
 *   POST /api/beacon              -> reverse-geocodes the position and emails
 *                                    the last known address
 *   GET  /*                       -> the static PWA from the repository root
 *
 * Environment:
 *   RESEND_API_KEY  email API key (from https://resend.com/api-keys)
 *   BEACON_FROM     sender, default "Instant Almanac <onboarding@resend.dev>"
 *   BEACON_EMAIL    fallback recipient when the request has no address
 *   PORT            listen port, default 8080
 */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT = Number(process.env.PORT || 8080);
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const BEACON_FROM = process.env.BEACON_FROM || 'Instant Almanac <onboarding@resend.dev>';
const BEACON_EMAIL = process.env.BEACON_EMAIL || '';
const GEOCODE_UA = 'InstantAlmanac/1.0 (location safety beacon)';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(body);
}

function isEmail(value) {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

async function readBody(req, limit = 16 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('request body too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('invalid JSON body');
  }
}

/** Reverse geocode with OpenStreetMap Nominatim (no key needed; UA required). */
async function reverseGeocode(lat, lon) {
  const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=16&addressdetails=1&lat=${lat.toFixed(6)}&lon=${lon.toFixed(6)}`;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': GEOCODE_UA, 'Accept-Language': 'en' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`geocoder HTTP ${res.status}`);
    const data = await res.json();
    const parts = data.address || {};
    const line = [parts.house_number, parts.road].filter(Boolean).join(' ');
    const cityLine = [parts.city || parts.town || parts.village || parts.hamlet, parts.state, parts.postcode]
      .filter(Boolean)
      .join(', ');
    const short = [line, cityLine].filter(Boolean).join(', ');
    return {
      address: short || data.display_name || null,
      full: data.display_name || null,
      components: parts,
    };
  } catch (err) {
    console.warn('[geocode] failed:', err.message);
    return { address: null, full: null, components: {} };
  }
}

function beaconEmail({ lat, lon, accuracy, address, full, sentAt, reason }) {
  const coords = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
  const mapUrl = `https://www.openstreetmap.org/?mlat=${lat.toFixed(5)}&mlon=${lon.toFixed(5)}#map=16/${lat.toFixed(5)}/${lon.toFixed(5)}`;
  const place = address || full || 'Address unavailable';
  const acc = Number.isFinite(accuracy) ? `±${Math.round(accuracy)} m` : 'accuracy unknown';
  const subject = `Instant Almanac beacon — ${place}`;
  const text = [
    'Instant Almanac location beacon',
    '',
    `Last known address: ${place}`,
    full && full !== place ? `Full address: ${full}` : null,
    `Coordinates: ${coords} (${acc})`,
    `Map: ${mapUrl}`,
    `Sent: ${sentAt}`,
    reason ? `Trigger: ${reason}` : null,
    '',
    'This message was sent by the Instant Almanac safety beacon you turned on.',
  ].filter((line) => line !== null).join('\n');
  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.5;color:#101820">
  <h2 style="margin:0 0 12px">Instant Almanac location beacon</h2>
  <p style="margin:0 0 8px"><strong>Last known address:</strong><br>${escapeHtml(place)}${full && full !== place ? `<br><span style="color:#5a6a7a">${escapeHtml(full)}</span>` : ''}</p>
  <p style="margin:0 0 8px"><strong>Coordinates:</strong> ${coords} (${escapeHtml(acc)})<br>
  <a href="${mapUrl}">Open in OpenStreetMap</a></p>
  <p style="margin:0 0 8px;color:#5a6a7a">Sent ${escapeHtml(sentAt)}${reason ? ` · ${escapeHtml(reason)}` : ''}</p>
</div>`;
  return { subject, text, html, place, mapUrl, coords };
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function sendEmail({ to, subject, text, html }) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from: BEACON_FROM, to: [to], subject, text, html }),
    signal: AbortSignal.timeout(12000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = (data && (data.message || data.error)) || `HTTP ${res.status}`;
    throw new Error(`email service: ${detail}`);
  }
  return data;
}

async function handleApi(req, res, url) {
  const path = url.pathname;

  if (path === '/api/health' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, emailConfigured: Boolean(RESEND_API_KEY) });
  }

  if (path === '/api/address' && req.method === 'GET') {
    const lat = Number(url.searchParams.get('lat'));
    const lon = Number(url.searchParams.get('lon'));
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      return sendJson(res, 400, { error: 'lat and lon are required' });
    }
    const geo = await reverseGeocode(lat, lon);
    return sendJson(res, 200, { address: geo.address, full: geo.full, components: geo.components });
  }

  if (path === '/api/beacon') {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
      });
      return res.end();
    }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'use POST' });

    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }

    const lat = Number(body.lat);
    const lon = Number(body.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      return sendJson(res, 400, { error: 'a valid GPS position (lat, lon) is required' });
    }
    const to = isEmail(body.to) ? body.to.trim() : BEACON_EMAIL;
    if (!isEmail(to)) {
      return sendJson(res, 400, { error: 'a beacon email address is required' });
    }
    if (!RESEND_API_KEY) {
      return sendJson(res, 503, {
        error: 'Email is not configured yet — add the RESEND_API_KEY key and publish again.',
      });
    }

    const geo = await reverseGeocode(lat, lon);
    const sentAt = new Date().toISOString();
    const accuracy = Number.isFinite(Number(body.accuracy)) ? Number(body.accuracy) : null;
    const mail = beaconEmail({
      lat,
      lon,
      accuracy,
      address: geo.address,
      full: geo.full,
      sentAt,
      reason: typeof body.reason === 'string' ? body.reason.slice(0, 60) : null,
    });

    try {
      await sendEmail({ to, subject: mail.subject, text: mail.text, html: mail.html });
    } catch (err) {
      console.error('[beacon] send failed:', err.message);
      return sendJson(res, 502, { error: err.message });
    }
    return sendJson(res, 200, {
      ok: true,
      sentTo: to,
      sentAt,
      address: mail.place,
      fullAddress: geo.full,
      coordinates: mail.coords,
      mapUrl: mail.mapUrl,
    });
  }

  return sendJson(res, 404, { error: 'unknown API path' });
}

async function serveStatic(res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const target = resolve(join(ROOT, normalize(rel)));
  if (target !== ROOT && !target.startsWith(ROOT + sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  try {
    const info = await stat(target);
    if (info.isDirectory()) {
      return serveStatic(res, `${rel.replace(/\/$/, '')}/index.html`);
    }
    const data = await readFile(target);
    const type = MIME[extname(target).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': data.length,
      'Cache-Control': extname(target) === '.html' ? 'no-cache' : 'public, max-age=3600',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
  }
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      return await handleApi(req, res, url);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Method not allowed');
      return;
    }
    return await serveStatic(res, url.pathname);
  } catch (err) {
    console.error('[server] unhandled:', err);
    if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
    else res.end();
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[server] Instant Almanac on 0.0.0.0:${PORT} — email ${RESEND_API_KEY ? 'configured' : 'not configured'}`);
});
