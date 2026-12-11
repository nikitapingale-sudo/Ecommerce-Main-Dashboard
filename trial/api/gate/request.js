// POST /gate/request  { name, email, team, reason }
//   Records an access request and emails the approver a pair of signed
//   approve / decline links.
import {
  getUser, putUser, sign, mintSession, sendMail, APPROVER, readBody, isEmail, esc,
  storeReady, secretReady,
} from '../_gate/store.js';

export default async function handler(req, res) {
  // Retired once Google sign-in is switched on (GOOGLE_CLIENT_ID set).
  if ((process.env.GOOGLE_CLIENT_ID || '').trim() && process.env.GATE_GOOGLE_ONLY === '1') {
    return res.status(410).json({ error: 'This sign-in method has been replaced by Sign in with Google.' });
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!storeReady() || !secretReady()) {
    return res.status(503).json({
      error: 'Access control is not configured yet. Please contact the dashboard owner.',
    });
  }

  const b = readBody(req);
  const name = String(b.name || '').trim().slice(0, 120);
  const email = String(b.email || '').trim().toLowerCase().slice(0, 200);
  const team = String(b.team || '').trim().slice(0, 120);
  const reason = String(b.reason || '').trim().slice(0, 600);

  if (!name || !isEmail(email) || !team) {
    return res.status(400).json({ error: 'Name, a valid work email, and team are required.' });
  }

  const existing = await getUser(email);
  // An approved user re-submitting is just signing in again — most often after
  // logging out, or on a second device. Email them a FRESH link instead of
  // troubling the approver, who already said yes.
  //
  // The link is emailed rather than returned in this response on purpose:
  // handing a session straight back to whoever typed the address would let
  // anyone in who can guess an approved colleague's email.
  if (existing && existing.status === 'approved') {
    const origin = `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
    const url = `${origin}/?access=${encodeURIComponent(mintSession(email))}`;
    const mail = await sendMail({
      to: email,
      subject: 'Your PW Orders dashboard sign-in link',
      html: `<div style="font-family:system-ui,sans-serif;font-size:14px">
        <p>Hi ${esc(existing.name || '')}, here is a fresh sign-in link for the
        PW Orders Intelligence Hub.</p>
        <p><a href="${url}" style="background:#2563eb;color:#fff;padding:10px 18px;
              border-radius:6px;text-decoration:none;font-weight:600">Open the dashboard</a></p>
        <p style="color:#666;font-size:12px">Signs this browser in for 30 days.</p></div>`,
    });
    return res.status(200).json({ status: 'approved',
      notified: mail.sent,
      message: mail.sent
        ? 'You already have access — a fresh sign-in link is on its way to your inbox.'
        : 'You already have access. Ask the dashboard owner to resend your sign-in link.' });
  }
  // A previously declined person may ask again; that goes back to the approver
  // as a fresh pending request rather than being silently refused forever.
  if (existing && existing.status === 'pending') {
    return res.status(200).json({ status: 'pending',
      message: 'Your earlier request is still awaiting approval.' });
  }

  const requestedAt = new Date().toISOString();
  await putUser(email, { name, team, reason, status: 'pending', requestedAt });

  const origin = `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
  const link = (decision) => {
    const payload = `${email}|${decision}`;
    return `${origin}/gate/decide?email=${encodeURIComponent(email)}` +
           `&d=${decision}&sig=${sign(payload)}`;
  };

  const html = `
    <div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;font-size:14px;color:#111">
      <h2 style="margin:0 0 4px">Dashboard access request</h2>
      <p style="margin:0 0 16px;color:#555">Someone has asked for access to the PW Orders Intelligence Hub.</p>
      <table cellpadding="6" style="border-collapse:collapse;margin-bottom:18px">
        <tr><td style="color:#666">Name</td><td><b>${esc(name)}</b></td></tr>
        <tr><td style="color:#666">Email</td><td><b>${esc(email)}</b></td></tr>
        <tr><td style="color:#666">Team</td><td>${esc(team)}</td></tr>
        <tr><td style="color:#666">Reason</td><td>${esc(reason) || '<i>not given</i>'}</td></tr>
        <tr><td style="color:#666">Requested</td><td>${esc(requestedAt)}</td></tr>
      </table>
      <a href="${link('approve')}"
         style="background:#16a34a;color:#fff;padding:10px 18px;border-radius:6px;
                text-decoration:none;font-weight:600;margin-right:10px">Approve</a>
      <a href="${link('decline')}"
         style="background:#dc2626;color:#fff;padding:10px 18px;border-radius:6px;
                text-decoration:none;font-weight:600">Decline</a>
      <p style="margin:18px 0 0;color:#888;font-size:12px">
        These links are signed and work only for this address.
      </p>
    </div>`;

  const mail = await sendMail({
    to: APPROVER,
    subject: `Dashboard access request — ${name} (${email})`,
    html,
  });

  // The request is stored either way: if mail is not wired up yet the approver
  // can still see and action it on the pending list, so nothing is lost.
  return res.status(200).json({
    status: 'pending',
    notified: mail.sent,
    message: mail.sent
      ? 'Request sent. You will get an email once it is reviewed.'
      : 'Request recorded. The dashboard owner will review it shortly.',
  });
}
