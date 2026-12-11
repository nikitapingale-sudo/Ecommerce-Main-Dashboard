// POST /gate/google  { credential }  ->  { ok, email }
//   "Sign in with Google". The browser gets an ID token from Google Identity
//   Services and posts it here. We ask Google to validate it, then check that
//   it was issued for OUR client ID to a verified account on the allowed
//   domain, and hand back the same signed httpOnly session cookie the rest of
//   the app already trusts (api/tunnel.js, middleware.js).
//
//   This replaces the request/approve gate: identity is proven by Google, so
//   typing a colleague's address no longer signs you in as them.
import { mintSession, setSessionCookie, readBody, secretReady,
         GOOGLE_CLIENT_ID, googleMode, emailAllowed, ALLOWED_DOMAIN } from '../_gate/store.js';

const ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];
const SESSION_DAYS = 7;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!googleMode() || !secretReady()) {
    return res.status(503).json({ error: 'Google sign-in is not configured yet.' });
  }

  const credential = String(readBody(req).credential || '');
  if (!credential || credential.length > 4096) {
    return res.status(400).json({ error: 'Sign-in failed. Please try again.' });
  }

  let t;
  try {
    const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' +
                          encodeURIComponent(credential));
    if (!r.ok) return res.status(401).json({ error: 'Google could not verify this sign-in. Please try again.' });
    t = await r.json();
  } catch {
    return res.status(502).json({ error: 'Could not reach Google to verify the sign-in. Please retry.' });
  }

  const email = String(t.email || '').trim().toLowerCase();
  const verified = t.email_verified === true || t.email_verified === 'true';
  if (t.aud !== GOOGLE_CLIENT_ID || !ISSUERS.includes(t.iss) ||
      !(Number(t.exp) * 1000 > Date.now()) || !email || !verified) {
    return res.status(401).json({ error: 'Sign-in was not valid for this dashboard.' });
  }
  if (!emailAllowed(email)) {
    console.warn('gate: refused google sign-in for', email);
    return res.status(403).json({
      error: `This dashboard is for @${ALLOWED_DOMAIN} accounts with access. ` +
             'Sign in with your work Google account, or ask the dashboard owner.' });
  }

  setSessionCookie(res, mintSession(email, SESSION_DAYS, 'g'), SESSION_DAYS);
  console.log('gate: google sign-in', email);
  return res.status(200).json({ ok: true, email });
}
