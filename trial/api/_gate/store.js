// ─────────────────────────────────────────────────────────────────────────────
//  Shared helpers for the access gate: Upstash storage, link signing, email.
//
//  Runs as a Vercel Serverless Function, NOT on the laptop backend — the gate
//  has to keep working when the Cloudflare tunnel is down (it dies most days),
//  and the office web filter blocks browser calls to /api, which is why the
//  routes are exposed under /gate/* via a rewrite in vercel.json.
// ─────────────────────────────────────────────────────────────────────────────
import crypto from 'node:crypto';

// The Upstash integration named these with a doubled prefix
// (KV_REST_API_URL_KV_REST_API_URL). Rather than have anyone rename them by
// hand in the Vercel dashboard — easy to get half-done and hard to debug — we
// accept every spelling the integration might produce.
const pick = (...names) => {
  for (const n of names) if (process.env[n]) return process.env[n];
  return '';
};

const REDIS_URL = pick(
  'KV_REST_API_URL_KV_REST_API_URL', 'KV_REST_API_URL',
  'STORAGE_REST_API_URL', 'UPSTASH_REDIS_REST_URL');
const REDIS_TOKEN = pick(
  'KV_REST_API_URL_KV_REST_API_TOKEN', 'KV_REST_API_TOKEN',
  'STORAGE_REST_API_TOKEN', 'UPSTASH_REDIS_REST_TOKEN');

export const storeReady = () => Boolean(REDIS_URL && REDIS_TOKEN);

/** Upstash REST call. Commands are sent as a path-segment array. */
async function redis(cmd) {
  if (!storeReady()) throw new Error('Access store is not configured.');
  const res = await fetch(`${REDIS_URL}/${cmd.map(encodeURIComponent).join('/')}`, {
    headers: { Authorization: `Bearer ${REDIS_TOKEN}` },
  });
  if (!res.ok) throw new Error(`Access store error ${res.status}`);
  const body = await res.json();
  return body.result;
}

// Values are JSON blobs under access:user:<email>; the set access:emails keeps
// an index so the pending list can be rendered without a SCAN.
const userKey = (email) => `access:user:${email}`;

export async function getUser(email) {
  const raw = await redis(['GET', userKey(email)]);
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

export async function putUser(email, rec) {
  await redis(['SET', userKey(email), JSON.stringify(rec)]);
  await redis(['SADD', 'access:emails', email]);
}

export async function listUsers() {
  const emails = (await redis(['SMEMBERS', 'access:emails'])) || [];
  const out = [];
  for (const e of emails) {
    const u = await getUser(e);
    if (u) out.push({ email: e, ...u });
  }
  return out.sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt)));
}

// ── Link signing ────────────────────────────────────────────────────────────
//  Approve/decline arrive as links in an email, so the decision endpoint is
//  reachable by anyone who has the URL. Each link carries an HMAC over the
//  email + decision, so a recipient cannot edit the address in the querystring
//  and approve somebody else.
const SECRET = process.env.GATE_SECRET || '';

export const secretReady = () => Boolean(SECRET);

export function sign(payload) {
  return crypto.createHmac('sha256', SECRET).update(payload).digest('hex').slice(0, 32);
}

export function verify(payload, sig) {
  if (!SECRET || !sig) return false;
  const expect = sign(payload);
  // Constant-time compare: a plain === leaks how much of the signature matched.
  const a = Buffer.from(expect), b = Buffer.from(String(sig));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ── Session token handed to an approved browser ─────────────────────────────
//  Signed with GATE_SECRET and carried in an httpOnly cookie (security review
//  F-23), so page scripts can never read it. It is also the credential the data
//  proxy (api/tunnel.js) checks before forwarding to the backend (F-01).
export function mintSession(email, days = 30, via = '') {
  const exp = Date.now() + days * 86400000;
  // A third field records HOW the session was obtained ('g' = Google sign-in).
  // Old two-field sessions still parse; they are just not accepted once Google
  // sign-in is switched on (see sessionOk).
  const body = via ? `${email}|${exp}|${via}` : `${email}|${exp}`;
  return `${Buffer.from(body).toString('base64url')}.${sign(body)}`;
}

// ── Google sign-in ──────────────────────────────────────────────────────────
//  Switched on by setting GOOGLE_CLIENT_ID in Vercel. While it is unset the
//  old request/approve gate keeps working, so nobody is locked out mid-switch.
//    GATE_ALLOWED_DOMAIN  accounts must be on this domain (default pw.live)
//    GATE_ALLOWED_EMAILS  optional comma-separated list; when set, ONLY these
//                         addresses get in (still must be on the domain)
export const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
export const googleMode = () => Boolean(GOOGLE_CLIENT_ID);
// Transition: with only GOOGLE_CLIENT_ID set, Google sign-in is offered AND the old
// gate still works, so a mis-set client ID cannot lock the team out. Setting
// GATE_GOOGLE_ONLY=1 retires the old gate: only Google-issued sessions count.
export const googleOnly = () => googleMode() && process.env.GATE_GOOGLE_ONLY === '1';
export const ALLOWED_DOMAIN = (process.env.GATE_ALLOWED_DOMAIN || 'pw.live').trim().toLowerCase();
const ALLOWED_EMAILS = (process.env.GATE_ALLOWED_EMAILS || '')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

export function emailAllowed(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e.endsWith('@' + ALLOWED_DOMAIN)) return false;
  return ALLOWED_EMAILS.length === 0 || ALLOWED_EMAILS.includes(e);
}

/** Is this (already signature-checked) session good under the current mode? */
export function sessionOk(sess) {
  if (!sess) return false;
  if (sess.via === 'g') return emailAllowed(sess.email);
  return !googleOnly();
}

export const SESSION_COOKIE = 'pw_session';

export function readCookie(req, name) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ''; }
    }
  }
  return '';
}

export function setSessionCookie(res, token, days = 30) {
  res.setHeader('Set-Cookie',
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${days * 86400}; ` +
    'HttpOnly; Secure; SameSite=Lax');
}

export function clearSessionCookie(res) {
  res.setHeader('Set-Cookie',
    `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
}

export function readSession(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [b64, sig] = token.split('.');
  let body;
  try { body = Buffer.from(b64, 'base64url').toString('utf8'); } catch { return null; }
  if (!verify(body, sig)) return null;
  const [email, exp, via = ''] = body.split('|');
  if (!email || !exp || Number(exp) < Date.now()) return null;
  return { email, exp: Number(exp), via };
}

// ── Outbound mail ───────────────────────────────────────────────────────────
//  There is no SMTP on this project (SMTP_HOST was never set — the daily
//  mailer goes out through Apps Script), so approval mail is POSTed to the
//  same Apps Script web app. If the webhook is not configured the request is
//  still recorded and shows up in the pending list, rather than being lost.
export async function sendMail({ to, subject, html }) {
  const hook = process.env.GATE_MAIL_WEBHOOK || '';
  if (!hook) return { sent: false, reason: 'GATE_MAIL_WEBHOOK not set' };
  try {
    const res = await fetch(hook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'accessMail', to, subject, html,
                             secret: process.env.GATE_SECRET || '' }),
    });
    return { sent: res.ok, reason: res.ok ? '' : `webhook ${res.status}` };
  } catch (err) {
    return { sent: false, reason: String(err && err.message || err) };
  }
}

// Who receives the "someone wants access" mail. Overridable by env so it can be
// changed without a deploy; the literal is the same address so a missing var
// cannot silently redirect approvals somewhere nobody is watching.
export const APPROVER = process.env.GATE_APPROVER_EMAIL || 'nikita.pingale@pw.live';

export function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  try { return JSON.parse(req.body || '{}'); } catch { return {}; }
}

export const isEmail = (s) =>
  typeof s === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s.trim());

export const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');
