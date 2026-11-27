// GET /gate/link?key=<GATE_SECRET>&email=…
//   Shows (and optionally emails) a fresh sign-in link for an already-approved
//   person. This is the manual path for the case the approver hits most often:
//   someone logged out, or is on a new laptop, and mail is not wired up yet.
import { getUser, mintSession, sendMail, esc, storeReady, secretReady } from '../_gate/store.js';

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (!storeReady() || !secretReady()) return res.status(503).send('<p>Not configured.</p>');

  const key = String((req.query && req.query.key) || '');
  if (!key || key !== (process.env.GATE_SECRET || '')) return res.status(403).send('<p>Forbidden.</p>');

  const email = String((req.query && req.query.email) || '').trim().toLowerCase();
  const user = await getUser(email);
  if (!user || user.status !== 'approved') {
    return res.status(404).send(`<p>${esc(email)} is not an approved user.</p>`);
  }

  const origin = `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
  const url = `${origin}/?access=${encodeURIComponent(mintSession(email))}`;
  const mail = await sendMail({
    to: email,
    subject: 'Your PW Orders dashboard sign-in link',
    html: `<div style="font-family:system-ui,sans-serif;font-size:14px">
      <p>Hi ${esc(user.name || '')}, here is your sign-in link.</p>
      <p><a href="${url}" style="background:#2563eb;color:#fff;padding:10px 18px;
            border-radius:6px;text-decoration:none;font-weight:600">Open the dashboard</a></p></div>`,
  });

  res.status(200).send(`<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign-in link</title></head>
<body style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f7f7f8;
             margin:0;padding:40px 16px">
<div style="max-width:640px;margin:0 auto;background:#fff;border:1px solid #e5e5e5;
            border-radius:12px;padding:24px">
  <h2 style="margin:0 0 6px">Sign-in link for ${esc(email)}</h2>
  <p style="color:#666;font-size:13px;margin:0 0 14px">
    ${mail.sent
      ? 'Emailed to them. You can also copy the link below.'
      : 'Email is not configured yet — copy this link and send it to them yourself.'}
  </p>
  <textarea readonly rows="3" onclick="this.select()"
    style="width:100%;box-sizing:border-box;font-family:ui-monospace,monospace;font-size:12px;
           padding:10px;border:1px solid #d7d7dc;border-radius:8px">${esc(url)}</textarea>
  <p style="color:#888;font-size:12px;margin:12px 0 0">
    Valid for 30 days. Anyone holding it can open the dashboard as ${esc(email)},
    so send it to that person only.
  </p>
</div></body></html>`);
}
