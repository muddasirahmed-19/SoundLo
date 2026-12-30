require('dotenv').config();
const APP_BASE_URL = (process.env.APP_BASE_URL || 'http://localhost:4000').replace(/\/+$/, '');

async function sendMail(to, subject, html) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn('[mailer] RESEND_API_KEY not set — skipping real email send.');
    console.warn(`[mailer] Would have sent to ${to}: ${subject}`);
    return false;
  }

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: process.env.RESEND_FROM || 'SoundLo <onboarding@resend.dev>',
      to: [to],
      subject,
      html
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Resend API error (${res.status}): ${errText}`);
  }
  return true;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[char]);
}

function brandedEmailHtml(content) {
  const iconUrl = `${APP_BASE_URL}/assets/icon.png`;
  return `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:32px 16px;background:#f4f6fa;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#20242c;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:16px;border:1px solid #e1e5eb;">
      <tr>
        <td style="padding:28px 32px;">
          <table role="presentation" cellspacing="0" cellpadding="0" style="margin-bottom:20px;">
            <tr>
              <td style="width:64px;vertical-align:middle;">
                <img src="${iconUrl}" width="64" height="64" alt="SoundLo" style="display:block;width:64px;height:64px;border:0;border-radius:16px;object-fit:cover;">
              </td>
              <td style="padding-left:12px;vertical-align:middle;font-size:20px;font-weight:700;color:#20242c;">SoundLo</td>
            </tr>
          </table>
          ${content}
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

async function sendVerificationEmail(to, token, purpose = 'account-created') {
  const link = `${APP_BASE_URL}/api/verify-email?token=${token}`;
  const isEmailChange = purpose === 'email-change';
  return sendMail(
    to,
    isEmailChange ? 'Confirm your SoundLo email change' : 'Your SoundLo account was created',
    brandedEmailHtml(isEmailChange
      ? `<p>A request was made to change the email address on your SoundLo account.</p>
     <p>Confirm this address by clicking the link below:</p>
     <p><a href="${link}">${link}</a></p>
     <p>If you didn't request this change, ignore this email.</p>`
      : `<p>A SoundLo account was created using this email address.</p>
     <p>Confirm your email and finish signing in by clicking below:</p>
     <p><a href="${link}">${link}</a></p>
     <p>If you didn't create this account, you can ignore this email.</p>`)
  );
}

async function sendPasswordResetEmail(to, token) {
  // This token is meant to be entered inside the desktop app's
  // "Reset Password" screen, not opened as a link.
  return sendMail(
    to,
    'Reset your SoundLo password',
    brandedEmailHtml(`<p>Your password reset code is:</p>
     <h2>${token}</h2>
     <p>Enter this code in the app to set a new password. It expires in 30 minutes.</p>
     <p>If you didn't request this, you can ignore this email.</p>`)
  );
}

async function sendLoginVerificationEmail(to, code, expiresInMinutes) {
  if (!process.env.RESEND_API_KEY) {
    throw new Error('RESEND_API_KEY is not configured');
  }

  return sendMail(
    to,
    'Your SoundLo login code',
    brandedEmailHtml(`<p>Your SoundLo verification code is:</p>
     <h2>${code}</h2>
     <p>Enter this code in the app to finish signing in. It expires in ${expiresInMinutes} minutes.</p>
     <p>If you didn't try to sign in, you can ignore this email.</p>`)
  );
}

async function sendLoginNotificationEmail(to, username) {
  if (!process.env.RESEND_API_KEY) {
    throw new Error('RESEND_API_KEY is not configured');
  }

  const timestamp = new Date().toUTCString();
  await sendMail(
    to,
    'New sign-in to SoundLo',
    brandedEmailHtml(`<p>A sign-in to your SoundLo account <strong>${escapeHtml(username)}</strong> completed at ${timestamp} (UTC).</p>
     <p>If this wasn't you, change your password in SoundLo and secure your email account.</p>`)
  );
  return true;
}

async function sendPasswordResetConfirmationEmail(to) {
  if (!process.env.RESEND_API_KEY) {
    throw new Error('RESEND_API_KEY is not configured');
  }

  await sendMail(
    to,
    'Your SoundLo password was changed',
    brandedEmailHtml(`<p>The password for your SoundLo account was changed successfully.</p>
     <p>If you didn't make this change, reset your password again and secure your email account.</p>`)
  );
  return true;
}

module.exports = {
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendLoginVerificationEmail,
  sendLoginNotificationEmail,
  sendPasswordResetConfirmationEmail
};
