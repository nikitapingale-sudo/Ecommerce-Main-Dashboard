// POST /gate/signin  { email }  ->  { ok, mailed, token? }
//   The "I already have access" path, for someone who logged out or is on a
//   new device. No approver involvement — they were approved once already.
//
//   Two behaviours, chosen by whether outbound mail is configured:
//
//     mail configured  -> email them a fresh link. Typing an address proves
//                         nothing; only the mailbox owner can act on it.
//     mail NOT config. -> hand the session straight back, so the gate is
//                         usable before the mail route exists.
//
//   The second is weaker on purpose and is a stopgap: anyone who knows an
//   approved colleague's address can sign in as them. It matches the agreed
//   scope of this gate (deter casual link-sharing on the UI; the snapshot JSON
//   is public anyway) but it is NOT an identity check. Setting
//   GATE_MAIL_WEBHOOK flips it to the strict path automatically; setting
//   GATE_STRICT_SIGNIN=1 forces strict even with no mail, which locks people
//   out until mail works — deliberate, for when that trade stops being worth it.
import { getUser, mintSession, sendMail, readBody, isEmail, esc,
         storeReady, secretReady } from '../_gate/store.js';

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
    return res.status(503).json({ error: 'Access control is not configured yet.' });
  }

  const email = String(readBody(req).email || '').trim().toLowerCase().slice(0, 200);
  if (!isEmail(email)) return res.status(400).json({ error: 'Enter a valid work email.' });

  const user = await getUser(email);
  if (!user) {
    return res.status(200).json({ ok: false, status: 'none',
      error: 'No access request found for this email. Please request access first.' });
  }
  if (user.status === 'pending') {
    return res.status(200).json({ ok: false, status: 'pending',
      error: 'Your request is still awaiting approval.' });
  }
  if (user.status !== 'approved') {
    return res.status(200).json({ ok: false, status: user.status,
      error: 'This email does not have access.' });
  }

  const origin = `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
  const token = mintSession(email);
  const hasMail = Boolean(process.env.GATE_MAIL_WEBHOOK);
  const strict = hasMail || process.env.GATE_STRICT_SIGNIN === '1';

  if (strict) {
    const mail = await sendMail({
      to: email,
      subject: 'Your PW Orders dashboard sign-in link',
      html: `<div style="font-family:system-ui,sans-serif;font-size:14px">
        <p>Hi ${esc(user.name || '')}, here is your sign-in link.</p>
        <p><a href="${origin}/?access=${encodeURIComponent(token)}"
              style="background:#2563eb;color:#fff;padding:10px 18px;border-radius:6px;
                     text-decoration:none;font-weight:600">Open the dashboard</a></p>
        <p style="color:#666;font-size:12px">Signs that browser in for 30 days.</p></div>`,
    });
    return res.status(200).json({ ok: true, mailed: mail.sent,
      error: mail.sent ? '' : 'Could not send the email. Contact the dashboard owner.' });
  }

  return res.status(200).json({ ok: true, mailed: false, token, name: user.name || '' });
}
