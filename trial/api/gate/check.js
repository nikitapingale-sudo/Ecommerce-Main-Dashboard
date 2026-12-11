// POST /gate/check  { token? , logout? }  ->  { ok, email }
//   Called on page load to decide whether to show the dashboard or the request
//   form. Verifies the signed token AND re-reads Upstash, so revoking someone
//   takes effect on their next load rather than when their token expires.
//   The session lives in an httpOnly cookie. A token in the body (fresh from
//   an approval link or sign-in) is verified once and moved into the cookie;
//   after that the browser keeps nothing readable by page scripts.
import { readSession, getUser, readBody, storeReady, secretReady,
         readCookie, setSessionCookie, clearSessionCookie, SESSION_COOKIE,
         googleMode, googleOnly, sessionOk, GOOGLE_CLIENT_ID, ALLOWED_DOMAIN } from '../_gate/store.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  // Google sign-in mode (GOOGLE_CLIENT_ID set): identity comes from Google, so
  // there is no approval list to re-read. The client ID is public by design -
  // it is returned here so the sign-in page can draw the Google button without
  // a rebuild.
  const g = googleMode()
    ? { google: true, googleClientId: GOOGLE_CLIENT_ID, domain: ALLOWED_DOMAIN, googleOnly: googleOnly() }
    : {};
  if (googleMode()) {
    if (!secretReady()) return res.status(200).json({ ok: false, ...g, error: 'Sign-in is not configured.' });
    if (readBody(req).logout) {
      clearSessionCookie(res);
      return res.status(200).json({ ok: false, loggedOut: true, ...g });
    }
    const s = readSession(readCookie(req, SESSION_COOKIE));
    if (s && s.via === 'g' && sessionOk(s)) return res.status(200).json({ ok: true, email: s.email, ...g });
    if (googleOnly() || (s && s.via === 'g')) {
      clearSessionCookie(res);
      return res.status(200).json({ ok: false, ...g });
    }
    // Transition: fall through to the old gate below; its "not signed in"
    // answers carry the client ID so the page can offer the Google button.
  }

  // Fail OPEN when the gate is not configured. A half-provisioned deployment
  // must not lock the whole team out of a dashboard they rely on; until the
  // env vars are set the dashboard behaves exactly as it does today.
  if (!storeReady() || !secretReady()) {
    return res.status(200).json({ ok: true, unconfigured: true });
  }

  const body = readBody(req);
  if (body.logout) {
    clearSessionCookie(res);
    return res.status(200).json({ ok: false, loggedOut: true });
  }

  const token = body.token || readCookie(req, SESSION_COOKIE);
  const sess = readSession(token);
  if (!sess) {
    clearSessionCookie(res);
    return res.status(200).json({ ok: false, ...g });
  }

  const user = await getUser(sess.email);
  if (!user || user.status !== 'approved') {
    clearSessionCookie(res);
    return res.status(200).json({ ok: false, revoked: Boolean(user), ...g });
  }
  setSessionCookie(res, token, Math.max(1, Math.ceil((sess.exp - Date.now()) / 86400000)));
  return res.status(200).json({ ok: true, email: sess.email, name: user.name || '' });
}
