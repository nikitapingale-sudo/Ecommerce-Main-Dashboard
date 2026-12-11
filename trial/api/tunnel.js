// Proxy every backend call through here instead of rewriting straight to the
// tunnel.
//
// WHY THIS EXISTS: ngrok's free tier serves an "You are about to visit..."
// interstitial HTML page to any request with a browser User-Agent, and a Vercel
// rewrite forwards the real browser's UA — so /api/v1/summary came back as HTML
// instead of JSON. The interstitial is skipped for requests carrying
// `ngrok-skip-browser-warning`, which a rewrite cannot add but a function can.
// (Tested: Accept: */*, application/json and text/html all got the
// interstitial; only the header suppressed it.)
//
// It also strips the inbound UA, so the upstream never looks like a browser.
export const config = {
  // Summary computes run ~7-20s cold. The default 10s would cut them off.
  maxDuration: 60,
};

import { readSession, readCookie, SESSION_COOKIE, secretReady, sessionOk } from './_gate/store.js';

const UPSTREAM = process.env.TUNNEL_URL || '';
// Shared with the backend (API_PROXY_KEY in scripts/llm.env). The backend
// refuses tunnel traffic without it, so the tunnel URL alone opens nothing.
const PROXY_KEY = process.env.API_PROXY_KEY || '';

export default async function handler(req, res) {
  if (!UPSTREAM) {
    return res.status(503).json({ error: 'TUNNEL_URL is not configured.' });
  }
  if (!PROXY_KEY || !secretReady()) {
    return res.status(503).json({ error: 'Data access is not configured.' });
  }

  // Security review F-01: only a browser holding a valid, signed access-gate
  // session gets data. Signature + expiry are checked here; revocation takes
  // effect at the viewer's next page load (/gate/check re-reads the store).
  const sess = readSession(readCookie(req, SESSION_COOKIE));
  if (!sessionOk(sess)) {
    return res.status(401).json({ error: 'Please sign in to the dashboard again.' });
  }

  // `p` carries the path the rewrite captured, e.g. "v1/summary/<blob>.json".
  const { p = '', ...rest } = req.query || {};
  const path = Array.isArray(p) ? p.join('/') : String(p);
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(rest)) {
    if (Array.isArray(v)) v.forEach(x => qs.append(k, x));
    else if (v != null) qs.append(k, String(v));
  }
  const target = `${UPSTREAM.replace(/\/$/, '')}/api/${path}${qs.toString() ? `?${qs}` : ''}`;

  const headers = {
    // The two that matter: skip the interstitial, and do not look like a
    // browser to the upstream.
    'ngrok-skip-browser-warning': 'true',
    'User-Agent': 'pw-orders-dashboard/1.0',
    'X-PW-Proxy-Key': PROXY_KEY,
    // Trusted by the backend only alongside the key: per-viewer rate limiting
    // instead of a spoofable X-Forwarded-For (F-10).
    'X-PW-User': sess.email,
    'Accept-Encoding': 'gzip',
  };
  if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];

  let body;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    body = typeof req.body === 'string' ? req.body
         : req.body ? JSON.stringify(req.body) : undefined;
  }

  try {
    const upstream = await fetch(target, { method: req.method, headers, body });
    const buf = Buffer.from(await upstream.arrayBuffer());
    const ct = upstream.headers.get('content-type');
    if (ct) res.setHeader('Content-Type', ct);
    // The backend's own cache headers are meaningless once proxied — the
    // freshness contract is the 3-hourly refresh, not per-response caching.
    res.setHeader('Cache-Control', 'no-store');
    return res.status(upstream.status).send(buf);
  } catch (err) {
    // A dead tunnel must read as a gateway failure, because the client already
    // knows to retry those (see apiFetchRetry in dataEngine.js).
    // No upstream hostnames or error text to the browser (F-14).
    console.error('tunnel proxy error:', err);
    return res.status(502).json({ error: 'Backend unreachable. Please retry shortly.' });
  }
}
