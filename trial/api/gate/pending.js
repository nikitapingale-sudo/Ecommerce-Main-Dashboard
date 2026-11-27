// GET /gate/pending?key=<GATE_SECRET>
//   Everyone who has ever requested access, with signed approve / decline
//   links. This is the fallback path: until GATE_MAIL_WEBHOOK is wired up no
//   approval email goes out, and without this page a request would sit in
//   Upstash with no way to action it. It is also the "who has access?" list.
import { listUsers, sign, esc, storeReady, secretReady } from '../_gate/store.js';

const TONE = { approved: '#16a34a', pending: '#d97706', declined: '#dc2626' };

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (!storeReady() || !secretReady()) {
    return res.status(503).send('<p>Access store is not configured.</p>');
  }
  // Guarded by the signing secret itself — this page lists email addresses and
  // hands out working approve links, so it must not be publicly readable.
  const key = String((req.query && req.query.key) || '');
  const secret = process.env.GATE_SECRET || '';
  if (!key || key !== secret) return res.status(403).send('<p>Forbidden.</p>');

  const users = await listUsers();
  const origin = `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
  const link = (email, d) =>
    `${origin}/gate/decide?email=${encodeURIComponent(email)}&d=${d}&sig=${sign(`${email}|${d}`)}`;

  const rows = users.map(u => `
    <tr style="border-top:1px solid #eee">
      <td style="padding:8px 10px"><b>${esc(u.name || '')}</b><br>
          <span style="color:#666;font-size:12px">${esc(u.email)}</span></td>
      <td style="padding:8px 10px">${esc(u.team || '')}</td>
      <td style="padding:8px 10px;max-width:280px;color:#444">${esc(u.reason || '')}</td>
      <td style="padding:8px 10px;color:${TONE[u.status] || '#111'};font-weight:600">
          ${esc(u.status)}</td>
      <td style="padding:8px 10px;white-space:nowrap">
        ${u.status !== 'approved'
          ? `<a href="${link(u.email, 'approve')}" style="color:#16a34a;font-weight:600">Approve</a>` : ''}
        ${u.status === 'approved'
          ? `<a href="${origin}/gate/link?key=${encodeURIComponent(key)}&email=${encodeURIComponent(u.email)}"
                style="color:#2563eb;font-weight:600">Sign-in link</a>` : ''}
        ${u.status !== 'declined'
          ? ` <a href="${link(u.email, 'decline')}" style="color:#dc2626;font-weight:600">Revoke</a>` : ''}
      </td>
    </tr>`).join('');

  res.status(200).send(`<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Dashboard access</title></head>
<body style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f7f7f8;
             margin:0;padding:32px 16px">
<div style="max-width:1000px;margin:0 auto;background:#fff;border:1px solid #e5e5e5;
            border-radius:12px;padding:24px">
  <h2 style="margin:0 0 4px">Dashboard access</h2>
  <p style="margin:0 0 18px;color:#666;font-size:13px">
    ${users.length} request${users.length === 1 ? '' : 's'} ·
    ${users.filter(u => u.status === 'approved').length} approved ·
    ${users.filter(u => u.status === 'pending').length} pending
  </p>
  <table style="width:100%;border-collapse:collapse;font-size:13px">
    <tr style="text-align:left;color:#666">
      <th style="padding:8px 10px">Person</th><th style="padding:8px 10px">Team</th>
      <th style="padding:8px 10px">Reason</th><th style="padding:8px 10px">Status</th>
      <th style="padding:8px 10px">Action</th>
    </tr>
    ${rows || '<tr><td colspan="5" style="padding:18px;color:#888">No requests yet.</td></tr>'}
  </table>
</div></body></html>`);
}
