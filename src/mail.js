// Sends email through Resend (resend.com) when RESEND_API_KEY and MAIL_FROM are set.
// Without them, nothing is sent and the message is written to the server log instead,
// so whoever runs Corlia can still pass a reset link on by hand.

export const mailConfigured = () => Boolean(process.env.RESEND_API_KEY && process.env.MAIL_FROM);

/** Returns true if the email was handed to the provider. Never throws. */
export async function sendMail({ to, subject, text }) {
  if (!mailConfigured()) {
    console.log(`[corlia-mail] Email isn't set up (RESEND_API_KEY / MAIL_FROM). Would have sent to ${to}: ${subject}\n${text}`);
    return false;
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.MAIL_FROM, to: [to], subject, text }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      console.error(`[corlia-mail] Send failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error('[corlia-mail] Send failed:', err.message);
    return false;
  }
}
