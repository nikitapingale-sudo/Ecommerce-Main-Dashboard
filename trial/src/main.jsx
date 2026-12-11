import React, { useState, useEffect } from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.jsx'
import './index.css'
import AccessGate, { checkAccess, clearToken } from './components/AccessGate.jsx'

// ─────────────────────────────────────────────────────────────────────────────
//  Access gate.
//
//  A browser is checked once on load against /gate/check (a Vercel function,
//  NOT the laptop backend — the tunnel is down most days and the office web
//  filter blocks /api, so the gate must not depend on either).
//
//  It FAILS OPEN on purpose: if the gate is unconfigured or unreachable the
//  dashboard renders as it always has. Locking the whole team out of the
//  numbers because an env var is missing would be a worse failure than an
//  unapproved person seeing the page.
//
//  The session is an httpOnly cookie. The data proxy (api/tunnel.js) and the
//  snapshot middleware (middleware.js) check the same cookie, so neither live
//  data nor the default-view snapshots load without an approved session.
// ─────────────────────────────────────────────────────────────────────────────
function Root() {
  const [gate, setGate] = useState({ state: 'checking' });

  useEffect(() => {
    let alive = true;
    checkAccess().then(r => {
      if (!alive) return;
      setGate(r.ok
        ? { state: 'in', email: r.email || 'PW Orders' }
        : { state: 'out', revoked: !!r.revoked, googleClientId: r.googleClientId || '', domain: r.domain || '', googleOnly: !!r.googleOnly });
    });
    return () => { alive = false; };
  }, []);

  if (gate.state === 'checking') {
    return (
      <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center',
                    background: '#f5f6f8', color: '#6b7280',
                    fontFamily: 'system-ui,-apple-system,"Segoe UI",Roboto,sans-serif',
                    fontSize: 13 }}>
        Checking access…
      </div>
    );
  }
  if (gate.state === 'out') return <AccessGate revoked={gate.revoked} googleClientId={gate.googleClientId} domain={gate.domain} googleOnly={gate.googleOnly} />;

  return <App userEmail={gate.email}
              onLogout={async () => { await clearToken(); window.location.reload(); }} />;
}

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>
)
