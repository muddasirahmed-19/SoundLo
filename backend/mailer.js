require('dotenv').config();
const APP_BASE_URL = (process.env.APP_BASE_URL || 'http://localhost:4000').replace(/\/+$/, '');

async function sendMail(to, subject, html) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn('[mailer] RESEND_API_KEY not set — skipping real email send.');
    console.warn(`[mailer] Would have sent to ${to}: ${subject}`);
    return;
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
}

async function sendVerificationEmail(to, token) {
  const link = `${APP_BASE_URL}/api/verify-email?token=${token}`;
  await sendMail(
    to,
    'Verify your SoundLo account',
    `<p>Welcome to SoundLo! Click below to verify your email:</p>
     <p><a href="${link}">${link}</a></p>
     <p>If you didn't create this account, you can ignore this email.</p>`
  );
}

async function sendPasswordResetEmail(to, token) {
  // This token is meant to be entered inside the desktop app's
  // "Reset Password" screen, not opened as a link.
  await sendMail(
    to,
    'Reset your SoundLo password',
    `<p>Your password reset code is:</p>
     <h2>${token}</h2>
     <p>Enter this code in the app to set a new password. It expires in 30 minutes.</p>
     <p>If you didn't request this, you can ignore this email.</p>`
  );
}

module.exports = { sendVerificationEmail, sendPasswordResetEmail };
