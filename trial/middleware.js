// ─────────────────────────────────────────────────────────────────────────────
//  Vercel Routing Middleware: the static data snapshots need a signed-in viewer.
//
//  Security review F-01: the default view is served from CDN files under
//  /data/ (summary.json, components.json, f/*.json). Without this they open to
//  anyone with the URL. The check is the same signed `pw_session` cookie the
//  access gate sets and api/tunnel.js verifies — HMAC-SHA256 over
//  "<email>|<expiry ms>" with GATE_SECRET, see api/_gate/store.js.
//
//  /data/daily_report.csv stays open: the 9 AM mailer (Apps Script) fetches it
//  server-side and holds no browser session.
// ─────────────────────────────────────────────────────────────────────────────
export const config = {
  matcher: ['/data/summary.json', '/data/components.json', '/data/batches.json', '/data/f/:path*'],
};

const enc = new TextEncoder();

function b64urlToString(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(b64);
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}

async function sign(secret, payload) {
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(payload)));
  return Array.from(mac, b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

function sameString(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function readCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ''; }
    }
  }
  return '';
}

async function validSession(token, secret) {
  if (!token || !secret || !token.includes('.')) return false;
  const [b64, sig] = token.split('.');
  let body;
  try { body = b64urlToString(b64); } catch { return false; }
  if (!sameString(await sign(secret, body), String(sig))) return false;
  const exp = Number(body.split('|')[1]);
  return Number.isFinite(exp) && exp > Date.now();
}

export default async function middleware(request) {
  const secret = process.env.GATE_SECRET || '';
  const token = readCookie(request.headers.get('cookie'), 'pw_session');
  if (await validSession(token, secret)) {
    // Continue to the static file.
    return new Response(null, { headers: { 'x-middleware-next': '1' } });
  }
  return new Response(JSON.stringify({ error: 'Please sign in to the dashboard.' }), {
    status: 401,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}
