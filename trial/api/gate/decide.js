// GET /gate/decide?email=…&d=approve|decline&sig=…
//   The approver clicks this from their email. Returns a small HTML page
//   rather than JSON, because it is opened in a browser.
import {
  getUser, putUser, verify, mintSession, sendMail, esc,
  storeReady, secretReady,
} from '../_gate/store.js';

const page = (title, body, tone = '#111') => `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title></head>
<body style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;
             background:#f7f7f8;margin:0;padding:48px 16px">
  <div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #e5e5e5;
              border-radius:12px;padding:28px">
    <h2 style="margin:0 0 10px;color:${tone}">${title}</h2>
    <div style="color:#444;font-size:14px;line-height:1.55">${body}</div>
  </div>
</body></html>`;

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (!storeReady() || !secretReady()) {
    return res.status(503).send(page('Not configured',
      'The access store is not set up yet.', '#dc2626'));
  }

  const { email = '', d = '', sig = '' } = req.query || {};
  const decision = String(d);
  const addr = String(email).trim().toLowerCase();

  if (!['approve', 'decline'].includes(decision)) {
    return res.status(400).send(page('Bad request', 'Unknown decision.', '#dc2626'));
  }
  // The signature covers email + decision together, so the link cannot be
  // edited to approve a different address or flip a decline into an approve.
  if (!verify(`${addr}|${decision}`, sig)) {
    return res.status(403).send(page('Link not valid',
      'This approval link could not be verified. It may have been altered, ' +
      'or the signing key has changed.', '#dc2626'));
  }

  const user = await getUser(addr);
  if (!user) {
    return res.status(404).send(page('No such request',
      `No access request found for <b>${esc(addr)}</b>.`, '#dc2626'));
  }
  // Re-clicking a link that was already actioned should confirm the standing
  // state, not silently flip it back and forth.
  if (user.status === 'approved' && decision === 'approve') {
    return res.status(200).send(page('Already approved',
      `<b>${esc(addr)}</b> already has access.`, '#16a34a'));
  }
  if (user.status === 'declined' && decision === 'decline') {
    return res.status(200).send(page('Already declined',
      `<b>${esc(addr)}</b> was already declined.`));
  }

  const now = new Date().toISOString();
  const next = { ...user, status: decision === 'approve' ? 'approved' : 'declined',
                 decidedAt: now };
  await putUser(addr, next);

  const origin = `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
  if (decision === 'approve') {
    const token = mintSession(addr);
    const url = `${origin}/?access=${encodeURIComponent(token)}`;
    await sendMail({
      to: addr,
      subject: 'Your PW Orders dashboard access is approved',
      html: `<div style="font-family:system-ui,sans-serif;font-size:14px">
        <p>Hi ${esc(user.name || '')}, your access to the PW Orders Intelligence Hub has been approved.</p>
        <p><a href="${url}" style="background:#2563eb;color:#fff;padding:10px 18px;
              border-radius:6px;text-decoration:none;font-weight:600">Open the dashboard</a></p>
        <p style="color:#666;font-size:12px">This link signs this browser in for 30 days.
        Keep it to yourself — it is tied to your address.</p></div>`,
    });
    return res.status(200).send(page('Approved ✓',
      `<b>${esc(addr)}</b> now has access, and has been emailed a sign-in link.`, '#16a34a'));
  }

  await sendMail({
    to: addr,
    subject: 'PW Orders dashboard access request',
    html: `<div style="font-family:system-ui,sans-serif;font-size:14px">
      <p>Hi ${esc(user.name || '')}, your request for access to the PW Orders
      Intelligence Hub was not approved at this time.</p>
      <p style="color:#666">If you think this is a mistake, reply to this email.</p></div>`,
  });
  return res.status(200).send(page('Declined',
    `<b>${esc(addr)}</b> has been declined and notified.`));
}
