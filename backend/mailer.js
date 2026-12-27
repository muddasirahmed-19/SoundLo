require('dotenv').config();
const nodemailer = require('nodemailer');
const APP_BASE_URL = (process.env.APP_BASE_URL || 'http://localhost:4000').replace(/\/+$/, '');

const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS
  }
});

async function sendMail(to, subject, html) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    console.warn('[mailer] SMTP_USER/SMTP_PASS not set — skipping real email send.');
    console.warn(`[mailer] Would have sent to ${to}: ${subject}`);
    return;
  }
  await transporter.sendMail({
    from: `"SoundLo" <${process.env.SMTP_USER}>`,
    to,
    subject,
    html
  });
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
