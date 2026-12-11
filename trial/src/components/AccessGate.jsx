import { useState, useEffect, useRef } from 'react';

// ─────────────────────────────────────────────────────────────────────────────
//  Access gate. Shown when a browser has no valid access token.
//
//  The approved session becomes an httpOnly cookie (set by /gate/check). The
//  same cookie is what api/tunnel.js and middleware.js require before serving
//  any data, so this screen is the front of a real access boundary, not just
//  a UI curtain.
//
//  Routes live under /gate/* rather than /api/* because the office web filter
//  blocks browser calls to /api, and /api is rewritten to the laptop tunnel,
//  which is down most days. The gate must not depend on either.
// ─────────────────────────────────────────────────────────────────────────────
// Security review F-23: the token is never written to localStorage or any
// other storage page scripts can read. A fresh token (from an approval link or
// sign-in) is held in memory only, handed to /gate/check once, and the server
// moves it into the httpOnly `pw_session` cookie.
const LEGACY_TOKEN_KEY = 'pw_access_token';
let pendingToken = '';

export function readToken() {
  try {
    const fromUrl = new URLSearchParams(window.location.search).get('access');
    if (fromUrl) {
      // Drop it from the address bar so the link is not shoulder-surfed or
      // pasted onward from a copied URL.
      const u = new URL(window.location.href);
      u.searchParams.delete('access');
      window.history.replaceState({}, '', u.toString());
      return fromUrl;
    }
  } catch { /* ignore */ }
  return pendingToken;
}

function forgetToken() {
  pendingToken = '';
  // Clear any copy left by builds from before this fix.
  try { localStorage.removeItem(LEGACY_TOKEN_KEY); } catch { /* private mode */ }
}

/** Sign out: drop any local copy and ask the server to clear the cookie. */
export async function clearToken() {
  forgetToken();
  try {
    await fetch('/gate/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ logout: true }),
    });
  } catch { /* offline — the cookie expires on its own */ }
}

/** Ask the server whether this browser may view the dashboard. */
export async function checkAccess() {
  const token = readToken();
  try {
    const res = await fetch('/gate/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    if (!res.ok) return { ok: false };
    const out = await res.json();
    // The server has moved the session into an httpOnly cookie (security
    // review F-23); keep no copy that page scripts could read.
    forgetToken();
    return out;
  } catch {
    // The gate itself being unreachable must not strand someone in front of a
    // blank page — treat it the same as an unconfigured gate and let them in.
    return { ok: true, unconfigured: true };
  }
}

// Placeholders are instructions, not examples. A real person's name sitting in
// the name box reads as a prefilled value rather than a prompt.
const FIELDS = [
  { k: 'name',   label: 'Full name',  ph: 'Please enter your name here',       required: true },
  { k: 'email',  label: 'Work email', ph: 'Please enter your work email here', required: true, type: 'email' },
  { k: 'team',   label: 'Team',       ph: 'Please enter your team here',       required: true },
  { k: 'reason', label: 'Why do you need access?', ph: 'Please tell us what you will use it for', textarea: true },
];

// ── Sign in with Google ─────────────────────────────────────────────────────
//  Shown instead of the email / request-access forms once the server reports a
//  Google client ID. Google proves who the person is; /gate/google checks the
//  token and sets the httpOnly session cookie. Nothing is stored in the page.
function GoogleSignIn({ clientId, domain, onLegacy }) {
  const box = useRef(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let dead = false;
    async function onCredential(resp) {
      setBusy(true); setMsg('');
      try {
        const res = await fetch('/gate/google', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ credential: resp.credential }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok) { window.location.reload(); return; }
        setMsg(data.error || 'Could not sign you in.');
      } catch {
        setMsg('Could not reach the server. Check your connection and try again.');
      }
      setBusy(false);
    }
    function draw() {
      if (dead || !box.current || !window.google?.accounts?.id) return;
      window.google.accounts.id.initialize({
        client_id: clientId, callback: onCredential, hd: domain || undefined, ux_mode: 'popup',
      });
      window.google.accounts.id.renderButton(box.current,
        { theme: 'filled_blue', size: 'large', text: 'signin_with', shape: 'pill', width: 300 });
    }
    if (window.google?.accounts?.id) { draw(); return () => { dead = true; }; }
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = draw;
    s.onerror = () => setMsg('Could not load Google sign-in. Check your network, then reload the page.');
    document.head.appendChild(s);
    return () => { dead = true; };
  }, [clientId, domain]);

  return (
    <div style={S.wrap}>
      <div style={S.card}>
        <div style={S.brand}>PW</div>
        <h1 style={S.h1}>Orders Intelligence Hub</h1>
        <p style={S.sub}>Sign in with your {domain ? `@${domain} ` : ''}Google account to open the dashboard.</p>
        {msg && <div style={S.err}>{msg}</div>}
        <div style={{ display: 'grid', placeItems: 'center', minHeight: 44, opacity: busy ? .5 : 1 }}>
          <div ref={box} />
        </div>
        {busy && <p style={S.hint}>Signing you in…</p>}
        <p style={S.foot}>Use your work Google account. Personal Gmail accounts are not accepted.</p>
        {onLegacy && (
          <p style={S.hint}>
            Google button not working? <button type="button" onClick={onLegacy} style={S.linkBtn}>Use the previous sign-in</button>.
          </p>
        )}
      </div>
    </div>
  );
}

export default function AccessGate(props) {
  const [legacy, setLegacy] = useState(false);
  if (props.googleClientId && !legacy) {
    return <GoogleSignIn clientId={props.googleClientId} domain={props.domain}
                         onLegacy={props.googleOnly ? null : () => setLegacy(true)} />;
  }
  return <LegacyGate {...props} />;
}

function LegacyGate({ revoked }) {
  // Two modes on one screen: people who already have access should not have to
  // fill in a request form again after logging out.
  const [mode, setMode] = useState('signin');   // signin | request
  const [f, setF] = useState({ name: '', email: '', team: '', reason: '' });
  const [state, setState] = useState('idle');   // idle | sending | done | error
  const [msg, setMsg] = useState('');

  useEffect(() => { if (revoked) setMode('request'); }, [revoked]);

  const set = (k) => (e) => setF(v => ({ ...v, [k]: e.target.value }));
  const canSend = f.name.trim() && f.email.trim() && f.team.trim() && state !== 'sending';
  const canSignIn = f.email.trim() && state !== 'sending';

  async function signIn(e) {
    e.preventDefault();
    if (!canSignIn) return;
    setState('sending'); setMsg('');
    try {
      const res = await fetch('/gate/signin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: f.email }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setState('error');
        setMsg(data.error || 'Could not sign you in.');
        // Nudge someone with no record straight to the request form rather
        // than leaving them re-typing an address that will never work.
        if (data.status === 'none') setTimeout(() => { setMode('request'); setState('idle'); }, 2200);
        return;
      }
      if (data.token) {
        // Exchange the token for the httpOnly cookie, then reload. Nothing is
        // stored in the browser.
        pendingToken = data.token;
        await checkAccess();
        window.location.reload();
        return;
      }
      setState('done');
      setMsg('Check your inbox — a sign-in link is on its way.');
    } catch {
      setState('error');
      setMsg('Could not reach the server. Check your connection and try again.');
    }
  }

  async function submit(e) {
    e.preventDefault();
    if (!canSend) return;
    setState('sending'); setMsg('');
    try {
      const res = await fetch('/gate/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(f),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setState('error'); setMsg(data.error || `Could not send (${res.status}).`); return; }
      setState('done');
      setMsg(data.message || 'Request sent.');
    } catch (err) {
      setState('error');
      setMsg('Could not reach the server. Check your connection and try again.');
    }
  }

  return (
    <div style={S.wrap}>
      <div style={S.card}>
        <div style={S.brand}>PW</div>
        <h1 style={S.h1}>Orders Intelligence Hub</h1>
        <p style={S.sub}>
          {state === 'done'
            ? 'Thanks — check your email.'
            : mode === 'signin'
              ? 'Already approved? Sign in with your work email.'
              : 'This dashboard is restricted. Request access and you will be emailed once it is reviewed.'}
        </p>

        {state !== 'done' && (
          <div style={S.tabs}>
            {[['signin', 'Sign in'], ['request', 'Request access']].map(([id, label]) => (
              <button key={id} type="button"
                      onClick={() => { setMode(id); setState('idle'); setMsg(''); }}
                      style={{ ...S.tab, ...(mode === id ? S.tabOn : null) }}>{label}</button>
            ))}
          </div>
        )}

        {state === 'done' ? (
          <div style={S.ok}>
            <div style={{ fontWeight: 600, marginBottom: 6 }}>Done</div>
            <div style={{ color: 'var(--text-2,#555)' }}>{msg}</div>
          </div>
        ) : mode === 'signin' ? (
          <form onSubmit={signIn}>
            <label style={S.label}>
              Work email<span style={{ color: '#dc2626' }}> *</span>
              <input value={f.email} onChange={set('email')} type="email"
                     placeholder="Please enter your work email here"
                     style={S.input} autoFocus />
            </label>
            {msg && state === 'error' && <div style={S.err}>{msg}</div>}
            <button type="submit" disabled={!canSignIn}
                    style={{ ...S.btn, opacity: canSignIn ? 1 : .55 }}>
              {state === 'sending' ? 'Checking…' : 'Sign in'}
            </button>
            <p style={S.hint}>
              No access yet? <button type="button" onClick={() => { setMode('request'); setMsg(''); }}
                                     style={S.linkBtn}>Request it here</button>.
            </p>
          </form>
        ) : (
          <form onSubmit={submit}>
            {FIELDS.map(fl => (
              <label key={fl.k} style={S.label}>
                {fl.label}{fl.required && <span style={{ color: '#dc2626' }}> *</span>}
                {fl.textarea ? (
                  <textarea value={f[fl.k]} onChange={set(fl.k)} placeholder={fl.ph}
                            rows={3} style={{ ...S.input, resize: 'vertical' }} />
                ) : (
                  <input value={f[fl.k]} onChange={set(fl.k)} placeholder={fl.ph}
                         type={fl.type || 'text'} style={S.input} />
                )}
              </label>
            ))}
            {msg && state === 'error' && <div style={S.err}>{msg}</div>}
            {revoked && <div style={S.err}>Your access has been withdrawn. You can request it again.</div>}
            <button type="submit" disabled={!canSend} style={{ ...S.btn, opacity: canSend ? 1 : .55 }}>
              {state === 'sending' ? 'Sending…' : 'Request access'}
            </button>
          </form>
        )}
        <p style={S.foot}>Access is granted by the dashboard owner.</p>
      </div>
    </div>
  );
}

const S = {
  wrap: { minHeight: '100vh', display: 'grid', placeItems: 'center',
          background: '#f5f6f8', padding: '24px 16px', fontFamily:
          'system-ui,-apple-system,"Segoe UI",Roboto,sans-serif' },
  card: { width: '100%', maxWidth: 440, background: '#fff', border: '1px solid #e6e6e9',
          borderRadius: 14, padding: '28px 26px', boxShadow: '0 1px 3px rgba(0,0,0,.05)' },
  brand: { width: 40, height: 40, borderRadius: 10, background: '#2563eb', color: '#fff',
           display: 'grid', placeItems: 'center', fontWeight: 700, marginBottom: 14 },
  h1: { margin: '0 0 6px', fontSize: 20, color: '#111' },
  sub: { margin: '0 0 20px', fontSize: 13.5, color: '#5b5b63', lineHeight: 1.5 },
  label: { display: 'block', fontSize: 12.5, fontWeight: 600, color: '#3a3a42', marginBottom: 12 },
  input: { display: 'block', width: '100%', marginTop: 5, padding: '9px 11px', fontSize: 14,
           border: '1px solid #d7d7dc', borderRadius: 8, boxSizing: 'border-box',
           fontFamily: 'inherit', background: '#fff', color: '#111' },
  btn: { width: '100%', padding: '11px 16px', fontSize: 14, fontWeight: 600, color: '#fff',
         background: '#2563eb', border: 0, borderRadius: 8, cursor: 'pointer', marginTop: 4 },
  ok: { background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: 10,
        padding: '16px 18px', fontSize: 13.5 },
  err: { background: '#fef2f2', border: '1px solid #fecaca', color: '#b91c1c',
         borderRadius: 8, padding: '10px 12px', fontSize: 13, marginBottom: 12 },
  foot: { margin: '18px 0 0', fontSize: 12, color: '#8a8a93', textAlign: 'center' },
  tabs: { display: 'flex', gap: 4, background: '#f1f1f4', padding: 4, borderRadius: 9,
          marginBottom: 18 },
  tab: { flex: 1, padding: '8px 10px', fontSize: 13, fontWeight: 600, color: '#5b5b63',
         background: 'transparent', border: 0, borderRadius: 6, cursor: 'pointer',
         fontFamily: 'inherit' },
  tabOn: { background: '#fff', color: '#111', boxShadow: '0 1px 2px rgba(0,0,0,.08)' },
  hint: { margin: '14px 0 0', fontSize: 12.5, color: '#6b6b73', textAlign: 'center' },
  linkBtn: { background: 'none', border: 0, padding: 0, color: '#2563eb', fontWeight: 600,
             cursor: 'pointer', fontSize: 12.5, fontFamily: 'inherit' },
};
