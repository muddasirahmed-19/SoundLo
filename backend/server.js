require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');
const crypto = require('crypto');
const { pool, init } = require('./db');
const {
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendLoginVerificationEmail,
  sendLoginNotificationEmail,
  sendPasswordResetConfirmationEmail
} = require('./mailer');

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const PORT = process.env.PORT || 4000;
const APP_BASE_URL = (process.env.APP_BASE_URL || 'http://localhost:4000').replace(/\/+$/, '');
const TURNSTILE_SITE_KEY = process.env.TURNSTILE_SITE_KEY || '';
const TURNSTILE_SECRET_KEY = process.env.TURNSTILE_SECRET_KEY || '';
const MAX_PROFILE_IMAGE_SIZE = 5 * 1024 * 1024;
const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024;
const ROOM_INVITATION_TTL_MS = 10 * 60 * 1000;
const LOGIN_CODE_TTL_MS = 10 * 60 * 1000;
const LOGIN_CODE_MAX_ATTEMPTS = 5;
const EMAIL_LOGIN_TICKET_TTL_MS = 10 * 60 * 1000;

const app = express();
app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: false }));

const webRoot = path.join(__dirname, '..', 'desktop');
app.get('/', (_req, res) => res.sendFile(path.join(webRoot, 'index.html')));
app.get('/renderer.js', (_req, res) => res.sendFile(path.join(webRoot, 'renderer.js')));
app.get('/styles.css', (_req, res) => res.sendFile(path.join(webRoot, 'styles.css')));
app.use('/assets', express.static(path.join(webRoot, 'assets')));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

// ---------- Health check (used by Render to confirm the server is alive) ----------
app.get('/health', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'Server is healthy',
    timestamp: new Date().toISOString(),
  });
});

function genRoomCode() {
  return crypto.randomBytes(4).toString('hex');
}

function isStrongPassword(password) {
  return typeof password === 'string' &&
    Array.from(password).length >= 8 &&
    /[A-Za-z]/.test(password) &&
    /\d/.test(password) &&
    /[^A-Za-z0-9\s]/.test(password);
}

function hashLoginCode(challengeId, code) {
  return crypto.createHmac('sha256', JWT_SECRET).update(`${challengeId}:${code}`).digest('hex');
}

function hashEmailLoginTicket(ticket) {
  return crypto.createHash('sha256').update(ticket).digest('hex');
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

function renderVerificationPage(token, { isEmailChange = false, errorMessage = '' } = {}) {
  const prompt = isEmailChange
    ? 'Did you request to verify this new email address for your SoundLo account?'
    : 'Did you create a SoundLo account using this email address?';
  const buttonLabel = isEmailChange ? 'Yes, verify this email' : 'Yes, verify and sign me in';
  const safeToken = escapeHtml(token);
  const error = errorMessage
    ? `<p class="error" role="alert">${escapeHtml(errorMessage)}</p>`
    : '';
  const form = TURNSTILE_SITE_KEY && TURNSTILE_SECRET_KEY
    ? `<form method="post" action="/api/verify-email">
         <input type="hidden" name="token" value="${safeToken}">
         <div class="cf-turnstile" data-sitekey="${escapeHtml(TURNSTILE_SITE_KEY)}"></div>
         <button type="submit">${buttonLabel}</button>
       </form>
       <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`
    : '<p class="error" role="alert">Email verification is not configured on this server. Please contact the app administrator.</p>';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>Verify your SoundLo email</title>
  <style>
    body{margin:0;padding:24px;min-height:100vh;box-sizing:border-box;display:grid;place-items:center;background:#f4f6fa;color:#20242c;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
    main{width:min(100%,440px);box-sizing:border-box;padding:32px;background:#fff;border:1px solid #e1e5eb;border-radius:16px;box-shadow:0 12px 36px #17203312}
    .brand{display:flex;align-items:center;gap:12px;margin-bottom:18px}.brand img{width:32px;height:32px;display:block;object-fit:contain;border-radius:9px}.brand strong{font-size:20px}
    h1{margin:0 0 12px;font-size:24px}p{color:#535d6b}
    .error{color:#b42318;background:#fff1f0;padding:12px;border-radius:8px}
    .cf-turnstile{margin:20px 0}
    button{width:100%;padding:12px 16px;border:0;border-radius:9px;background:#5865f2;color:#fff;font-size:15px;font-weight:650;cursor:pointer}
    button:hover{background:#4752c4}
    a{display:block;margin-top:18px;text-align:center;color:#5865f2}
  </style>
</head>
<body>
  <main>
    <div class="brand"><img src="/assets/icon.png" alt="" width="32" height="32"><strong>SoundLo</strong></div>
    <h1>Confirm your email</h1>
    <p>${prompt}</p>
    <p>Complete the security check, then confirm below. If you did not request this, do not continue.</p>
    ${error}
    ${form}
    <a href="/api/verify-email/cancel">I didn't request this</a>
  </main>
</body>
</html>`;
}

function renderVerificationMessagePage(title, message, deepLink = null) {
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  const launch = deepLink
    ? `<p><a class="button" href="${escapeHtml(deepLink)}">Open SoundLo and continue</a></p>
       <p class="muted">If the app does not open, launch SoundLo and sign in manually.</p>
       <script>window.setTimeout(()=>{window.location.href=${JSON.stringify(deepLink)}},400);</script>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>${safeTitle}</title>
  <style>
    body{margin:0;padding:24px;min-height:100vh;box-sizing:border-box;display:grid;place-items:center;background:#f4f6fa;color:#20242c;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
    main{width:min(100%,440px);box-sizing:border-box;padding:32px;background:#fff;border:1px solid #e1e5eb;border-radius:16px;box-shadow:0 12px 36px #17203312}
    .brand{display:flex;align-items:center;gap:12px;margin-bottom:18px}.brand img{width:32px;height:32px;display:block;object-fit:contain;border-radius:9px}.brand strong{font-size:20px}
    h1{margin:0 0 12px;font-size:24px}.button{display:block;padding:12px 16px;border-radius:9px;background:#5865f2;color:#fff;text-align:center;text-decoration:none;font-weight:650}
    .muted{color:#687384;font-size:14px}
  </style>
</head>
<body>
  <main><div class="brand"><img src="/assets/icon.png" alt="" width="32" height="32"><strong>SoundLo</strong></div><h1>${safeTitle}</h1><p>${safeMessage}</p>${launch}</main>
</body>
</html>`;
}

async function verifyTurnstile(responseToken) {
  if (!TURNSTILE_SITE_KEY || !TURNSTILE_SECRET_KEY) return false;
  if (typeof responseToken !== 'string' || !responseToken) return false;

  const verification = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      secret: TURNSTILE_SECRET_KEY,
      response: responseToken
    })
  });
  if (!verification.ok) {
    throw new Error(`Turnstile verification failed (${verification.status})`);
  }
  const result = await verification.json();
  const expectedHostname = new URL(APP_BASE_URL).hostname.toLowerCase();
  return result.success === true &&
    typeof result.hostname === 'string' &&
    result.hostname.toLowerCase() === expectedHostname;
}

function disconnectUserSockets(userId) {
  for (const socket of io.sockets.sockets.values()) {
    if (socket.user.id === userId) socket.disconnect(true);
  }
}

function serializeRoomSummary(room) {
  const startedAt = new Date(room.created_at).getTime();
  const endedAt = new Date(room.ended_at).getTime();
  return {
    roomId: room.id,
    durationMs: Number.isFinite(startedAt) && Number.isFinite(endedAt)
      ? Math.max(0, endedAt - startedAt)
      : 0,
    peakParticipants: Math.max(1, Number(room.peak_participants) || 0),
    ownerName: room.owner_name || 'Unknown',
    roomType: room.is_public ? 'Public' : 'Private'
  };
}

async function notifyRoomsClosed(roomIds, summaryOverrides = [], reason) {
  if (!roomIds.length) return [];
  const summariesResult = await pool.query(`
    SELECT r.id, r.created_at, COALESCE(r.ended_at, NOW()) AS ended_at,
           r.is_public, r.peak_participants,
           COALESCE(NULLIF(u.display_name, ''), u.username, 'Unknown') AS owner_name
    FROM rooms r
    LEFT JOIN users u ON u.id = r.owner_id
    WHERE r.id = ANY($1::text[])
  `, [roomIds]);
  const summaries = summariesResult.rows.map(serializeRoomSummary);
  const byRoomId = new Map(summaries.map(summary => [String(summary.roomId), summary]));
  summaryOverrides.forEach(summary => byRoomId.set(String(summary.roomId), summary));
  for (const roomId of roomIds) {
    io.to(roomId).emit('room-closed', {
      roomId,
      reason,
      summary: byRoomId.get(String(roomId)) || null
    });
  }
  return roomIds.map(roomId => byRoomId.get(String(roomId))).filter(Boolean);
}

async function getRoomInvitation(inviteToken, userId, roomId) {
  if (typeof inviteToken !== 'string') return null;
  const result = await pool.query(`
    SELECT id, sender_id AS inviter_id, room_invite_room_id AS room_id
    FROM messages
    WHERE room_invite_token = $1 AND recipient_id = $2
      AND room_invite_room_id = $3
      AND room_invite_expires_at > NOW()
  `, [inviteToken, userId, roomId]);
  return result.rows[0] || null;
}

async function markRoomEmpty(roomId) {
  const members = io.sockets.adapter.rooms.get(roomId);
  if (members && members.size) return;
  await pool.query(
    'UPDATE rooms SET empty_since = NOW() WHERE id = $1 AND is_active = TRUE',
    [roomId]
  );
}

async function expireEmptyRooms() {
  const expiredCandidates = await pool.query(`
    SELECT id, owner_id
    FROM rooms
    WHERE is_active = TRUE AND empty_since <= NOW() - INTERVAL '10 minutes'
  `);
  for (const room of expiredCandidates.rows) {
    const members = io.sockets.adapter.rooms.get(room.id);
    if (members && members.size) {
      await pool.query(
        'UPDATE rooms SET empty_since = NULL WHERE id = $1 AND is_active = TRUE',
        [room.id]
      );
      continue;
    }
    const closed = await pool.query(`
      UPDATE rooms
      SET is_active = FALSE, empty_since = NULL, ended_at = NOW()
      WHERE id = $1 AND is_active = TRUE
        AND empty_since <= NOW() - INTERVAL '10 minutes'
      RETURNING id
    `, [room.id]);
    if (!closed.rowCount) continue;
    const summaries = await notifyRoomsClosed([room.id], [], 'empty-timeout');
    io.to(`user:${room.owner_id}`).emit('room-closed', {
      roomId: room.id,
      reason: 'empty-timeout',
      summary: summaries[0] || null
    });
  }
}

function notifyBlockedPeers(blockerUserId, blockedUserId) {
  for (const socket of io.sockets.sockets.values()) {
    if (socket.user.id !== blockedUserId) continue;
    const roomId = socket.activeRoomId;
    const roomSockets = roomId && io.sockets.adapter.rooms.get(roomId);
    if (!roomSockets) continue;
    const sharesRoomWithBlocker = [...roomSockets].some(socketId => {
      const peer = io.sockets.sockets.get(socketId);
      return peer && peer.user.id === blockerUserId;
    });
    if (!sharesRoomWithBlocker) continue;
    socket.emit('blocked-room');
    socket.to(roomId).emit('peer-left', { socketId: socket.id });
    socket.leave(roomId);
    socket.activeRoomId = null;
    socket.isRoomOwner = false;
    socket.micOn = true;
    socket.hostMuted = false;
    socket.sharingScreen = false;
    markRoomEmpty(roomId).catch(error => console.error('Could not mark room empty:', error));
  }
}

async function areFriends(firstUserId, secondUserId, queryable = pool) {
  const result = await queryable.query(`
    SELECT 1
    FROM friends f
    JOIN users u ON u.id = f.friend_id AND u.is_active = TRUE
    WHERE f.user_id = $1 AND f.friend_id = $2 AND f.status = 'accepted'
      AND NOT EXISTS (
        SELECT 1 FROM blocked_users b
        WHERE (b.user_id = $1 AND b.blocked_user_id = $2)
           OR (b.user_id = $2 AND b.blocked_user_id = $1)
      )
  `, [firstUserId, secondUserId]);
  return result.rows.length > 0;
}

async function isBlockedEither(firstUserId, secondUserId, queryable = pool) {
  const result = await queryable.query(
    `SELECT 1 FROM blocked_users
     WHERE (user_id = $1 AND blocked_user_id = $2)
        OR (user_id = $2 AND blocked_user_id = $1)
     LIMIT 1`,
    [firstUserId, secondUserId]
  );
  return result.rows.length > 0;
}

function serializeMessage(row, currentUserId) {
  return {
    id: row.id,
    senderId: row.sender_id,
    text: row.body,
    fileName: row.file_name,
    fileType: row.file_mime_type,
    fileSize: row.file_size,
    roomInvite: row.room_invite_token ? {
      token: row.room_invite_token,
      roomId: row.room_invite_room_id,
      ownerName: row.room_invite_owner_name,
      expiresAt: row.room_invite_expires_at,
      usedAt: row.room_invite_used_at
    } : null,
    createdAt: row.created_at,
    isMine: row.sender_id === currentUserId
  };
}

async function auth(req, res, next) {
  const header = req.headers.authorization;
  if (!header) return res.status(401).json({ error: 'No token' });
  const token = header.replace('Bearer ', '');
  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET);
  } catch (e) {
    return res.status(401).json({ error: 'Invalid token' });
  }

  try {
    const result = await pool.query(
      'SELECT is_active, token_version FROM users WHERE id = $1',
      [decoded.id]
    );
    const user = result.rows[0];
    if (!user || !user.is_active || Number(decoded.tokenVersion || 0) !== user.token_version) {
      return res.status(401).json({ error: 'Session is no longer active' });
    }
    req.user = decoded;
    next();
  } catch (error) {
    next(error);
  }
}

// ---------- Auth routes ----------
app.post('/api/register', async (req, res) => {
  const { username, email, password } = req.body;
  if (typeof username !== 'string' || typeof email !== 'string' || typeof password !== 'string' ||
      !username || !email || !password) {
    return res.status(400).json({ error: 'Missing fields' });
  }
  if (!/^[a-z0-9._]+$/.test(username)) {
    return res.status(400).json({
      error: 'Usernames may contain lowercase letters, numbers, periods, and underscores only.'
    });
  }
  if (!isStrongPassword(password)) {
    return res.status(400).json({
      error: 'Password must be at least 8 characters and include a letter, a number, and a symbol.'
    });
  }

  const existing = await pool.query(
    'SELECT id FROM users WHERE username = $1 OR LOWER(email) = LOWER($2)',
    [username, email]
  );
  if (existing.rows.length) return res.status(400).json({ error: 'Username or email already in use' });

  const hash = bcrypt.hashSync(password, 10);
  const verificationToken = crypto.randomBytes(24).toString('hex');

  const result = await pool.query(
    `INSERT INTO users (username, display_name, email, password_hash, verification_token, email_verified)
     VALUES ($1, $1, $2, $3, $4, FALSE) RETURNING id`,
    [username, email, hash, verificationToken]
  );
  const id = result.rows[0].id;

  let verificationEmailSent = false;
  try {
    verificationEmailSent = await sendVerificationEmail(email, verificationToken);
  } catch (e) {
    console.error('Failed to send account verification email:', e.message);
  }

  res.json({
    ok: true,
    verificationEmailSent,
    message: 'Account created. Confirm the email link and complete its security check to finish signing in.'
  });
});

app.get('/api/verify-email', async (req, res) => {
  const { token } = req.query;
  res.set('Cache-Control', 'no-store');
  if (typeof token !== 'string' || !/^[a-f0-9]{48}$/i.test(token)) {
    return res.status(400).type('html').send(
      renderVerificationMessagePage('Invalid verification link', 'This link is invalid or has already been used.')
    );
  }

  let isEmailChange;
  try {
    const emailChangeResult = await pool.query(
      'SELECT 1 FROM users WHERE email_change_token = $1',
      [token]
    );
    isEmailChange = emailChangeResult.rows.length > 0;
    if (!isEmailChange) {
      const signupResult = await pool.query(
        'SELECT 1 FROM users WHERE verification_token = $1 AND email_verified = FALSE',
        [token]
      );
      if (!signupResult.rows.length) {
        return res.status(400).type('html').send(
          renderVerificationMessagePage('Invalid verification link', 'This link is invalid or has already been used.')
        );
      }
    }
  } catch (error) {
    console.error('Could not look up email verification link:', error);
    return res.status(500).type('html').send(
      renderVerificationMessagePage('Could not verify email', 'Please reopen the verification link and try again.')
    );
  }

  if (!TURNSTILE_SITE_KEY || !TURNSTILE_SECRET_KEY) {
    return res.status(503).type('html').send(
      renderVerificationMessagePage(
        'Verification is unavailable',
        'The email security check is not configured on this server yet. Please contact the app administrator.'
      )
    );
  }

  res.type('html').send(renderVerificationPage(token, {
    isEmailChange
  }));
});

app.get('/api/verify-email/cancel', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.type('html').send(
    renderVerificationMessagePage(
      'No changes made',
      'Your email was not verified. You can close this page and ignore the verification email.'
    )
  );
});

app.post('/api/verify-email', async (req, res) => {
  const body = req.body || {};
  const { token } = body;
  const captchaResponse = body['cf-turnstile-response'];
  res.set('Cache-Control', 'no-store');

  if (typeof token !== 'string' || !/^[a-f0-9]{48}$/i.test(token)) {
    return res.status(400).type('html').send(
      renderVerificationMessagePage('Invalid verification link', 'This link is invalid or has already been used.')
    );
  }
  if (!TURNSTILE_SITE_KEY || !TURNSTILE_SECRET_KEY) {
    return res.status(503).type('html').send(
      renderVerificationMessagePage('Verification is unavailable', 'The email security check is not configured on this server yet.')
    );
  }

  let isEmailChange;
  try {
    const emailChangeLookup = await pool.query(
      'SELECT 1 FROM users WHERE email_change_token = $1',
      [token]
    );
    isEmailChange = emailChangeLookup.rows.length > 0;
    if (!isEmailChange) {
      const signupLookup = await pool.query(
        'SELECT 1 FROM users WHERE verification_token = $1 AND email_verified = FALSE',
        [token]
      );
      if (!signupLookup.rows.length) {
        return res.status(400).type('html').send(
          renderVerificationMessagePage('Invalid verification link', 'This link is invalid or has already been used.')
        );
      }
    }
  } catch (error) {
    console.error('Could not look up email verification link:', error);
    return res.status(500).type('html').send(
      renderVerificationMessagePage('Could not verify email', 'Please reopen the verification link and try again.')
    );
  }

  let captchaIsValid;
  try {
    captchaIsValid = await verifyTurnstile(captchaResponse);
  } catch (error) {
    console.error('Could not verify the email security check:', error);
    return res.status(503).type('html').send(
      renderVerificationPage(token, {
        isEmailChange,
        errorMessage: 'The security check could not be verified. Please try again.'
      })
    );
  }
  if (!captchaIsValid) {
    return res.status(400).type('html').send(
      renderVerificationPage(token, {
        isEmailChange,
        errorMessage: 'Please complete the security check and try again.'
      })
    );
  }

  let client;
  let transactionStarted = false;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    transactionStarted = true;

    const emailChangeResult = await client.query(
      'SELECT id, pending_email FROM users WHERE email_change_token = $1 FOR UPDATE',
      [token]
    );
    const emailChange = emailChangeResult.rows[0];
    if (emailChange) {
      const existingEmail = await client.query(
        'SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND id <> $2',
        [emailChange.pending_email, emailChange.id]
      );
      if (existingEmail.rows.length) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(400).type('html').send(
          renderVerificationMessagePage('Email already in use', 'Request another email change in the app.')
        );
      }

      await client.query(
        `UPDATE users
         SET email = pending_email, pending_email = NULL, email_change_token = NULL, email_verified = TRUE
         WHERE id = $1`,
        [emailChange.id]
      );
      await client.query('COMMIT');
      transactionStarted = false;
      return res.type('html').send(
        renderVerificationMessagePage('Email updated', 'Your SoundLo email address has been verified.')
      );
    }

    const signupResult = await client.query(
      `SELECT id, username, token_version
       FROM users WHERE verification_token = $1 AND email_verified = FALSE FOR UPDATE`,
      [token]
    );
    const user = signupResult.rows[0];
    if (!user) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(400).type('html').send(
        renderVerificationMessagePage('Invalid verification link', 'This link is invalid or has already been used.')
      );
    }

    await client.query(
      'UPDATE users SET email_verified = TRUE, verification_token = NULL WHERE id = $1',
      [user.id]
    );

    const ticket = crypto.randomBytes(32).toString('hex');
    const ticketHash = hashEmailLoginTicket(ticket);
    await client.query('DELETE FROM email_login_tickets WHERE expires_at <= NOW()');
    await client.query(
      `INSERT INTO email_login_tickets (ticket_hash, user_id, expires_at)
       VALUES ($1, $2, NOW() + ($3::double precision * INTERVAL '1 millisecond'))
       ON CONFLICT (user_id) DO UPDATE
       SET ticket_hash = EXCLUDED.ticket_hash,
           expires_at = EXCLUDED.expires_at,
           created_at = NOW()`,
      [ticketHash, user.id, EMAIL_LOGIN_TICKET_TTL_MS]
    );

    await client.query('COMMIT');
    transactionStarted = false;

    const deepLink = `soundlo://auth?ticket=${ticket}`;
    res.type('html').send(
      renderVerificationMessagePage(
        'Email verified',
        'Your email is verified. SoundLo is opening so you can continue signed in.',
        deepLink
      )
    );
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Could not roll back email verification:', rollbackError);
      }
    }
    console.error('Could not complete email verification:', error);
    res.status(500).type('html').send(
      renderVerificationMessagePage('Could not verify email', 'Please reopen the verification link and try again.')
    );
  } finally {
    if (client) client.release();
  }
});

app.post('/api/verify-email/exchange', async (req, res) => {
  const { ticket } = req.body || {};
  if (typeof ticket !== 'string' || !/^[a-f0-9]{64}$/i.test(ticket)) {
    return res.status(400).json({ error: 'Invalid email sign-in link.' });
  }

  const ticketHash = hashEmailLoginTicket(ticket);
  let client;
  let transactionStarted = false;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    transactionStarted = true;

    const ticketResult = await client.query(
      `SELECT t.user_id, t.expires_at, u.username, u.email, u.token_version, u.email_verified, u.is_active
       FROM email_login_tickets t
       JOIN users u ON u.id = t.user_id
       WHERE t.ticket_hash = $1
       FOR UPDATE OF t`,
      [ticketHash]
    );
    const loginTicket = ticketResult.rows[0];
    if (!loginTicket || new Date(loginTicket.expires_at).getTime() <= Date.now() ||
        !loginTicket.email_verified || !loginTicket.is_active) {
      if (loginTicket) {
        await client.query('DELETE FROM email_login_tickets WHERE ticket_hash = $1', [ticketHash]);
        await client.query('COMMIT');
        transactionStarted = false;
      } else {
        await client.query('ROLLBACK');
        transactionStarted = false;
      }
      return res.status(410).json({ error: 'This sign-in link is no longer valid. Sign in manually.' });
    }

    await client.query('DELETE FROM email_login_tickets WHERE ticket_hash = $1', [ticketHash]);
    await client.query('COMMIT');
    transactionStarted = false;

    const authToken = jwt.sign(
      { id: loginTicket.user_id, username: loginTicket.username, tokenVersion: loginTicket.token_version },
      JWT_SECRET
    );
    let notificationSent = true;
    try {
      await sendLoginNotificationEmail(loginTicket.email, loginTicket.username);
    } catch (error) {
      notificationSent = false;
      console.error('Signed in through email verification, but could not send the sign-in notification:', error);
    }
    res.json({
      token: authToken,
      user: { id: loginTicket.user_id, username: loginTicket.username },
      notificationSent
    });
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Could not roll back email sign-in exchange:', rollbackError);
      }
    }
    console.error('Could not exchange email sign-in ticket:', error);
    res.status(500).json({ error: 'Could not finish signing in. Please open SoundLo and sign in manually.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/resend-verification', async (req, res) => {
  const body = req.body || {};
  const identifier = typeof body.identifier === 'string'
    ? body.identifier.trim()
    : typeof body.email === 'string'
      ? body.email.trim()
      : '';
  if (!identifier) {
    return res.status(400).json({ error: 'Enter your email or username first.' });
  }

  const result = identifier.includes('@')
    ? await pool.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [identifier])
    : await pool.query('SELECT * FROM users WHERE username = $1', [identifier]);
  const user = result.rows[0];
  if (!user || user.email_verified) {
    return res.json({
      ok: true,
      message: 'If this account needs verification, check its email for a new link.'
    });
  }

  const verificationToken = crypto.randomBytes(24).toString('hex');
  const previousVerificationToken = user.verification_token;
  await pool.query('UPDATE users SET verification_token = $1 WHERE id = $2', [verificationToken, user.id]);
  let emailSent = false;
  try {
    emailSent = await sendVerificationEmail(user.email, verificationToken);
  } catch (error) {
    console.error('Could not resend account verification email:', error);
  }
  if (!emailSent) {
    try {
      await pool.query(
        'UPDATE users SET verification_token = $1 WHERE id = $2 AND verification_token = $3',
        [previousVerificationToken, user.id, verificationToken]
      );
    } catch (error) {
      console.error('Could not restore the previous verification link:', error);
    }
  }
  res.json({
    ok: true,
    message: 'If this account needs verification, check its email for a new link.'
  });
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  if (typeof username !== 'string' || !username.trim() || typeof password !== 'string') {
    return res.status(400).json({ error: 'Invalid credentials' });
  }
  const identifier = username.trim();
  const result = identifier.includes('@')
    ? await pool.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [identifier])
    : await pool.query('SELECT * FROM users WHERE username = $1', [identifier]);
  const user = result.rows[0];
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    return res.status(400).json({ error: 'Invalid credentials' });
  }
  if (!user.email_verified) {
    return res.status(403).json({ error: 'Please verify your email before logging in.', needsVerification: true });
  }
  if (!user.is_active) {
    await pool.query('UPDATE users SET is_active = TRUE WHERE id = $1', [user.id]);
  }

  const challengeId = crypto.randomBytes(32).toString('hex');
  const code = crypto.randomInt(0, 1000000).toString().padStart(6, '0');
  const codeHash = hashLoginCode(challengeId, code);
  const expiresInMinutes = Math.ceil(LOGIN_CODE_TTL_MS / 60000);

  try {
    await pool.query('DELETE FROM login_challenges WHERE expires_at <= NOW()');
    await pool.query(
      `INSERT INTO login_challenges (user_id, challenge_id, token_version, code_hash, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + ($5::double precision * INTERVAL '1 millisecond'))
       ON CONFLICT (user_id) DO UPDATE
       SET challenge_id = EXCLUDED.challenge_id,
           token_version = EXCLUDED.token_version,
           code_hash = EXCLUDED.code_hash,
           attempts = 0,
           expires_at = EXCLUDED.expires_at,
           created_at = NOW()`,
      [user.id, challengeId, user.token_version, codeHash, LOGIN_CODE_TTL_MS]
    );
  } catch (error) {
    console.error('Could not create login verification challenge:', error);
    return res.status(500).json({ error: 'Could not start email verification. Please try again.' });
  }

  try {
    await sendLoginVerificationEmail(user.email, code, expiresInMinutes);
  } catch (error) {
    try {
      await pool.query('DELETE FROM login_challenges WHERE challenge_id = $1', [challengeId]);
    } catch (cleanupError) {
      console.error('Could not clean up an unsent login challenge:', cleanupError);
    }
    console.error('Could not send login verification email:', error);
    return res.status(503).json({ error: 'Could not send a verification code. Please try again.' });
  }

  res.json({ challengeId });
});

app.post('/api/login/verify', async (req, res) => {
  const { challengeId, code } = req.body;
  if (typeof challengeId !== 'string' || !/^[a-f0-9]{64}$/i.test(challengeId) ||
      typeof code !== 'string' || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: 'Enter the six-digit verification code.' });
  }

  let client;
  let transactionStarted = false;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    transactionStarted = true;

    const challengeResult = await client.query(
      'SELECT * FROM login_challenges WHERE challenge_id = $1 FOR UPDATE',
      [challengeId]
    );
    const challenge = challengeResult.rows[0];
    if (!challenge) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(410).json({ error: 'This verification code is no longer valid. Sign in again.' });
    }

    if (new Date(challenge.expires_at).getTime() <= Date.now()) {
      await client.query('DELETE FROM login_challenges WHERE user_id = $1', [challenge.user_id]);
      await client.query('COMMIT');
      transactionStarted = false;
      return res.status(410).json({ error: 'This verification code has expired. Sign in again.' });
    }

    if (Number(challenge.attempts) >= LOGIN_CODE_MAX_ATTEMPTS) {
      await client.query('DELETE FROM login_challenges WHERE user_id = $1', [challenge.user_id]);
      await client.query('COMMIT');
      transactionStarted = false;
      return res.status(429).json({ error: 'Too many incorrect attempts. Sign in again to request a new code.' });
    }

    const expectedHash = Buffer.from(challenge.code_hash, 'hex');
    const submittedHash = Buffer.from(hashLoginCode(challengeId, code), 'hex');
    const codeIsValid = expectedHash.length === submittedHash.length &&
      crypto.timingSafeEqual(expectedHash, submittedHash);

    if (!codeIsValid) {
      const attempts = Number(challenge.attempts) + 1;
      if (attempts >= LOGIN_CODE_MAX_ATTEMPTS) {
        await client.query('DELETE FROM login_challenges WHERE user_id = $1', [challenge.user_id]);
      } else {
        await client.query(
          'UPDATE login_challenges SET attempts = $1 WHERE user_id = $2',
          [attempts, challenge.user_id]
        );
      }
      await client.query('COMMIT');
      transactionStarted = false;
      if (attempts >= LOGIN_CODE_MAX_ATTEMPTS) {
        return res.status(429).json({ error: 'Too many incorrect attempts. Sign in again to request a new code.' });
      }
      return res.status(401).json({ error: 'Incorrect code. Please try again.' });
    }

    const userResult = await client.query(
      'SELECT id, username, email, token_version, email_verified, is_active FROM users WHERE id = $1 FOR UPDATE',
      [challenge.user_id]
    );
    const user = userResult.rows[0];
    if (!user || !user.is_active || !user.email_verified ||
        Number(user.token_version) !== Number(challenge.token_version)) {
      await client.query('DELETE FROM login_challenges WHERE user_id = $1', [challenge.user_id]);
      await client.query('COMMIT');
      transactionStarted = false;
      return res.status(410).json({ error: 'This verification code is no longer valid. Sign in again.' });
    }

    await client.query('DELETE FROM login_challenges WHERE user_id = $1', [challenge.user_id]);
    await client.query('COMMIT');
    transactionStarted = false;

    const token = jwt.sign(
      { id: user.id, username: user.username, tokenVersion: user.token_version },
      JWT_SECRET
    );
    let notificationSent = true;
    try {
      await sendLoginNotificationEmail(user.email, user.username);
    } catch (error) {
      notificationSent = false;
      console.error('Signed in, but could not send the sign-in notification:', error);
    }
    res.json({ token, user: { id: user.id, username: user.username }, notificationSent });
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Could not roll back login verification:', rollbackError);
      }
    }
    console.error('Could not verify login code:', error);
    res.status(500).json({ error: 'Could not verify the login code. Please try again.' });
  } finally {
    if (client) client.release();
  }
});

// ---------- Password reset ----------
app.post('/api/forgot-password', async (req, res) => {
  const { email } = req.body;
  const result = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
  const user = result.rows[0];
  // Always respond ok (even if email doesn't exist) so people can't probe which emails are registered.
  if (!user) return res.json({ ok: true });

  const resetToken = crypto.randomInt(100000, 999999).toString(); // 6-digit code, easy to type in-app
  const expires = new Date(Date.now() + 30 * 60 * 1000); // 30 minutes
  await pool.query(
    'UPDATE users SET reset_token = $1, reset_token_expires = $2 WHERE id = $3',
    [resetToken, expires, user.id]
  );
  try {
    await sendPasswordResetEmail(email, resetToken);
  } catch (e) {
    console.error('Failed to send reset email:', e.message);
  }
  res.json({ ok: true });
});

app.post('/api/reset-password', async (req, res) => {
  const { email, code, newPassword } = req.body;
  if (!isStrongPassword(newPassword)) {
    return res.status(400).json({
      error: 'Password must be at least 8 characters and include a letter, a number, and a symbol.'
    });
  }
  const result = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
  const user = result.rows[0];
  if (!user || user.reset_token !== code) {
    return res.status(400).json({ error: 'Invalid code' });
  }
  if (!user.reset_token_expires || new Date(user.reset_token_expires) < new Date()) {
    return res.status(400).json({ error: 'Code expired, request a new one' });
  }

  const hash = bcrypt.hashSync(newPassword, 10);
  await pool.query(
    `UPDATE users
     SET password_hash = $1, reset_token = NULL, reset_token_expires = NULL,
         token_version = token_version + 1
     WHERE id = $2`,
    [hash, user.id]
  );
  disconnectUserSockets(user.id);
  let notificationSent = true;
  try {
    await sendPasswordResetConfirmationEmail(user.email);
  } catch (error) {
    notificationSent = false;
    console.error('Password was reset, but could not send the confirmation email:', error);
  }
  res.json({ ok: true, notificationSent });
});

app.get('/api/profile', auth, async (req, res) => {
  const result = await pool.query(
    `SELECT username, display_name, email, theme, profile_picture_mime,
            profile_picture_updated_at,
            replace(encode(profile_picture, 'base64'), E'\\n', '') AS profile_picture
     FROM users WHERE id = $1`,
    [req.user.id]
  );
  const user = result.rows[0];
  if (!user) return res.status(404).json({ error: 'Account not found' });

  res.json({
    username: user.username,
    displayName: user.display_name || user.username,
    email: user.email,
    theme: user.theme === 'light'
      ? 'office-light'
      : user.theme === 'dark'
        ? 'office-dark'
        : user.theme,
    avatarUpdatedAt: user.profile_picture_updated_at,
    avatar: user.profile_picture
      ? `data:${user.profile_picture_mime};base64,${user.profile_picture}`
      : null
  });
});

app.put('/api/profile/display-name', auth, async (req, res) => {
  const displayName = typeof req.body.displayName === 'string' ? req.body.displayName.trim() : '';
  if (!displayName || Array.from(displayName).length > 40) {
    return res.status(400).json({ error: 'Name must be between 1 and 40 characters' });
  }
  await pool.query('UPDATE users SET display_name = $1 WHERE id = $2', [displayName, req.user.id]);
  res.json({ displayName });
});

app.put('/api/profile/theme', auth, async (req, res) => {
  const { theme } = req.body;
  const allowedThemes = ['office-light', 'office-dark', 'gamer-light', 'gamer-dark'];
  if (!allowedThemes.includes(theme)) {
    return res.status(400).json({ error: 'Theme must be one of the four supported themes' });
  }
  await pool.query('UPDATE users SET theme = $1 WHERE id = $2', [theme, req.user.id]);
  res.json({ theme });
});

app.put('/api/profile/avatar', auth, async (req, res) => {
  const { imageData } = req.body;
  const match = typeof imageData === 'string'
    ? /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(imageData)
    : null;
  if (!match) {
    return res.status(400).json({ error: 'Upload a PNG, JPEG, WebP, or GIF image' });
  }

  const image = Buffer.from(match[2], 'base64');
  if (!image.length || image.length > MAX_PROFILE_IMAGE_SIZE || image.toString('base64') !== match[2]) {
    return res.status(400).json({ error: 'Profile images must be 5 MB or smaller' });
  }
  await pool.query(
    `UPDATE users
     SET profile_picture = $1, profile_picture_mime = $2, profile_picture_updated_at = NOW()
     WHERE id = $3`,
    [image, match[1], req.user.id]
  );
  res.json({ avatar: imageData });
});

app.delete('/api/profile/avatar', auth, async (req, res) => {
  await pool.query(
    `UPDATE users
     SET profile_picture = NULL, profile_picture_mime = NULL, profile_picture_updated_at = NOW()
     WHERE id = $1`,
    [req.user.id]
  );
  res.json({ ok: true });
});

app.post('/api/profile/email', auth, async (req, res) => {
  const { email, currentPassword } = req.body;
  if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    return res.status(400).json({ error: 'Enter a valid email address' });
  }
  const userResult = await pool.query(
    'SELECT email, password_hash FROM users WHERE id = $1',
    [req.user.id]
  );
  const user = userResult.rows[0];
  if (!user || !bcrypt.compareSync(currentPassword || '', user.password_hash)) {
    return res.status(400).json({ error: 'Current password is incorrect' });
  }
  const newEmail = email.trim();
  if (newEmail.toLowerCase() === user.email.toLowerCase()) {
    return res.status(400).json({ error: 'That is already your email address' });
  }
  const existing = await pool.query(
    'SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND id <> $2',
    [newEmail, req.user.id]
  );
  if (existing.rows.length) {
    return res.status(400).json({ error: 'That email address is already in use' });
  }

  const emailChangeToken = crypto.randomBytes(24).toString('hex');
  await pool.query(
    'UPDATE users SET pending_email = $1, email_change_token = $2 WHERE id = $3',
    [newEmail, emailChangeToken, req.user.id]
  );
  try {
    const emailSent = await sendVerificationEmail(newEmail, emailChangeToken, 'email-change');
    if (!emailSent) throw new Error('Email delivery is not configured');
  } catch (error) {
    await pool.query(
      'UPDATE users SET pending_email = NULL, email_change_token = NULL WHERE id = $1 AND email_change_token = $2',
      [req.user.id, emailChangeToken]
    );
    console.error('Failed to send email-change verification:', error.message);
    return res.status(500).json({ error: 'Could not send a verification email' });
  }
  res.json({ message: 'Check your new email to confirm the change' });
});

app.post('/api/profile/password', auth, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!isStrongPassword(newPassword)) {
    return res.status(400).json({
      error: 'Password must be at least 8 characters and include a letter, a number, and a symbol.'
    });
  }

  const userResult = await pool.query(
    'SELECT password_hash FROM users WHERE id = $1',
    [req.user.id]
  );
  const user = userResult.rows[0];
  if (!user || !bcrypt.compareSync(currentPassword || '', user.password_hash)) {
    return res.status(400).json({ error: 'Current password is incorrect' });
  }

  const passwordHash = bcrypt.hashSync(newPassword, 10);
  const result = await pool.query(
    `UPDATE users SET password_hash = $1, token_version = token_version + 1
     WHERE id = $2 RETURNING token_version`,
    [passwordHash, req.user.id]
  );
  const token = jwt.sign(
    { id: req.user.id, username: req.user.username, tokenVersion: result.rows[0].token_version },
    JWT_SECRET
  );
  disconnectUserSockets(req.user.id);
  res.json({ token });
});

app.post('/api/profile/deactivate', auth, async (req, res) => {
  const { currentPassword } = req.body;
  const userResult = await pool.query(
    'SELECT password_hash FROM users WHERE id = $1',
    [req.user.id]
  );
  const user = userResult.rows[0];
  if (!user || !bcrypt.compareSync(currentPassword || '', user.password_hash)) {
    return res.status(400).json({ error: 'Current password is incorrect' });
  }

  const client = await pool.connect();
  let closedRoomIds = [];
  try {
    await client.query('BEGIN');
    const roomsResult = await client.query(
      'UPDATE rooms SET is_active = FALSE, ended_at = NOW(), empty_since = NULL WHERE owner_id = $1 AND is_active = TRUE RETURNING id',
      [req.user.id]
    );
    closedRoomIds = roomsResult.rows.map(room => room.id);
    await client.query(
      'UPDATE users SET is_active = FALSE, token_version = token_version + 1 WHERE id = $1',
      [req.user.id]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  await notifyRoomsClosed(closedRoomIds);
  disconnectUserSockets(req.user.id);
  res.json({ ok: true });
});

app.delete('/api/profile/account', auth, async (req, res) => {
  const { currentPassword } = req.body;
  const userResult = await pool.query(
    'SELECT password_hash FROM users WHERE id = $1',
    [req.user.id]
  );
  const user = userResult.rows[0];
  if (!user || !bcrypt.compareSync(currentPassword || '', user.password_hash)) {
    return res.status(400).json({ error: 'Current password is incorrect' });
  }

  const client = await pool.connect();
  let deletedRoomIds = [];
  let deletedRoomSummaries = [];
  try {
    await client.query('BEGIN');
    const roomsResult = await client.query(
      `UPDATE rooms r
       SET is_active = FALSE, empty_since = NULL, ended_at = NOW()
       FROM users u
       WHERE r.owner_id = $1 AND u.id = r.owner_id AND r.is_active = TRUE
       RETURNING r.id, r.created_at, r.ended_at, r.is_public,
                 r.peak_participants,
                 COALESCE(NULLIF(u.display_name, ''), u.username, 'Unknown') AS owner_name`,
      [req.user.id]
    );
    deletedRoomIds = roomsResult.rows.map(room => room.id);
    deletedRoomSummaries = roomsResult.rows.map(serializeRoomSummary);
    await client.query('DELETE FROM rooms WHERE owner_id = $1', [req.user.id]);
    await client.query('DELETE FROM friends WHERE user_id = $1 OR friend_id = $1', [req.user.id]);
    await client.query('DELETE FROM users WHERE id = $1', [req.user.id]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  await notifyRoomsClosed(deletedRoomIds, deletedRoomSummaries);
  disconnectUserSockets(req.user.id);
  res.json({ ok: true });
});

// ---------- Friends routes ----------
app.post('/api/friends/request', auth, async (req, res) => {
  const { username } = req.body;
  const targetResult = await pool.query(
    'SELECT id, username FROM users WHERE username = $1 AND is_active = TRUE',
    [username]
  );
  const target = targetResult.rows[0];
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (target.id === req.user.id) return res.status(400).json({ error: "Can't add yourself" });
  if (await isBlockedEither(req.user.id, target.id)) {
    return res.status(403).json({ error: 'This user cannot be contacted' });
  }

  const existingResult = await pool.query(
    `SELECT user_id, friend_id, status FROM friends
     WHERE (user_id = $1 AND friend_id = $2)
        OR (user_id = $2 AND friend_id = $1)`,
    [req.user.id, target.id]
  );
  const existingRows = existingResult.rows;
  if (existingRows.some(row => row.status === 'accepted')) {
    return res.status(400).json({ error: 'You are already friends with this user' });
  }
  if (existingRows.some(row =>
    row.status === 'pending' && row.user_id === req.user.id && row.friend_id === target.id
  )) {
    return res.json({ ok: true, pending: true });
  }
  if (existingRows.some(row =>
    row.status === 'pending' && row.user_id === target.id && row.friend_id === req.user.id
  )) {
    await pool.query(
      "UPDATE friends SET status = 'accepted' WHERE user_id = $1 AND friend_id = $2",
      [target.id, req.user.id]
    );
    await pool.query(
      `INSERT INTO friends (user_id, friend_id, status) VALUES ($1, $2, 'accepted')
       ON CONFLICT (user_id, friend_id) DO UPDATE SET status = 'accepted'`,
      [req.user.id, target.id]
    );
    io.to(`user:${target.id}`).emit('friend-relationship-updated');
    io.to(`user:${req.user.id}`).emit('friend-relationship-updated');
    return res.json({ ok: true, accepted: true });
  }

  try {
    await pool.query(
      'INSERT INTO friends (user_id, friend_id, status) VALUES ($1, $2, $3)',
      [req.user.id, target.id, 'pending']
    );
    io.to(`user:${target.id}`).emit('friend-relationship-updated');
    res.json({ ok: true, pending: true });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(400).json({ error: 'Friend request already exists' });
    }
    throw error;
  }
});

app.post('/api/friends/accept', auth, async (req, res) => {
  const { requesterUsername } = req.body;
  const requesterResult = await pool.query(
    'SELECT * FROM users WHERE username = $1 AND is_active = TRUE',
    [requesterUsername]
  );
  const requester = requesterResult.rows[0];
  if (!requester) return res.status(404).json({ error: 'User not found' });
  if (await isBlockedEither(req.user.id, requester.id)) {
    return res.status(403).json({ error: 'This user cannot be contacted' });
  }

  const rowResult = await pool.query(
    "SELECT * FROM friends WHERE user_id = $1 AND friend_id = $2 AND status = 'pending'",
    [requester.id, req.user.id]
  );
  if (!rowResult.rows.length) return res.status(404).json({ error: 'No pending request' });

  await pool.query("UPDATE friends SET status = 'accepted' WHERE id = $1", [rowResult.rows[0].id]);
  await pool.query(
    `INSERT INTO friends (user_id, friend_id, status) VALUES ($1, $2, 'accepted')
     ON CONFLICT (user_id, friend_id) DO UPDATE SET status = 'accepted'`,
    [req.user.id, requester.id]
  );
  res.json({ ok: true });
});

app.get('/api/blocks', auth, async (req, res) => {
  const result = await pool.query(`
    SELECT u.id, u.username, u.display_name AS "displayName", u.profile_picture_mime,
           replace(encode(u.profile_picture, 'base64'), E'\\n', '') AS profile_picture
    FROM blocked_users b
    JOIN users u ON u.id = b.blocked_user_id
    WHERE b.user_id = $1 AND u.is_active = TRUE
    ORDER BY u.username
  `, [req.user.id]);
  res.json({
    blocked: result.rows.map(user => ({
      id: user.id,
      username: user.username,
      displayName: user.displayName || user.username,
      avatar: user.profile_picture
        ? `data:${user.profile_picture_mime};base64,${user.profile_picture}`
        : null
    }))
  });
});

app.post('/api/blocks/:userId', auth, async (req, res) => {
  const blockedUserId = Number(req.params.userId);
  if (!Number.isInteger(blockedUserId) || blockedUserId < 1 || blockedUserId === req.user.id) {
    return res.status(400).json({ error: 'Invalid user' });
  }
  const userResult = await pool.query(
    'SELECT id FROM users WHERE id = $1 AND is_active = TRUE',
    [blockedUserId]
  );
  if (!userResult.rows.length) return res.status(404).json({ error: 'User not found' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const friendshipResult = await client.query(
      `SELECT EXISTS (
         SELECT 1 FROM friends
         WHERE status = 'accepted'
           AND ((user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1))
       ) AS was_friend`,
      [req.user.id, blockedUserId]
    );
    await client.query(
      'INSERT INTO blocked_users (user_id, blocked_user_id, was_friend) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [req.user.id, blockedUserId, friendshipResult.rows[0].was_friend]
    );
    await client.query(
      'DELETE FROM friends WHERE (user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1)',
      [req.user.id, blockedUserId]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  notifyBlockedPeers(req.user.id, blockedUserId);
  io.to(`user:${req.user.id}`).emit('friend-blocked', { userId: blockedUserId });
  io.to(`user:${blockedUserId}`).emit('friend-blocked', { userId: req.user.id });
  res.json({ ok: true, historyRetained: true });
});

app.delete('/api/blocks/:userId', auth, async (req, res) => {
  const blockedUserId = Number(req.params.userId);
  if (!Number.isInteger(blockedUserId) || blockedUserId < 1 || blockedUserId === req.user.id) {
    return res.status(400).json({ error: 'Invalid user' });
  }
  const client = await pool.connect();
  let wasFriend = false;
  try {
    await client.query('BEGIN');
    const result = await client.query(
      'DELETE FROM blocked_users WHERE user_id = $1 AND blocked_user_id = $2 RETURNING was_friend',
      [req.user.id, blockedUserId]
    );
    if (result.rows.length) wasFriend = result.rows[0].was_friend;
    if (wasFriend) {
      await client.query(
        `INSERT INTO friends (user_id, friend_id, status)
         VALUES ($1, $2, 'accepted'), ($2, $1, 'accepted')
         ON CONFLICT (user_id, friend_id) DO UPDATE SET status = 'accepted'`,
        [req.user.id, blockedUserId]
      );
    }
    await client.query('COMMIT');
    if (!result.rows.length) return res.status(404).json({ error: 'Blocked user not found' });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  res.json({ ok: true, restoredFriendship: wasFriend });
});

app.delete('/api/friends/:friendId', auth, async (req, res) => {
  const friendId = Number(req.params.friendId);
  if (!Number.isInteger(friendId) || friendId < 1 || friendId === req.user.id) {
    return res.status(400).json({ error: 'Invalid friend' });
  }
  const result = await pool.query(
    'DELETE FROM friends WHERE (user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1)',
    [req.user.id, friendId]
  );
  if (!result.rowCount) return res.status(404).json({ error: 'Friend not found' });
  res.json({ ok: true, historyRetained: true });
});

app.get('/api/friends/:friendId/profile', auth, async (req, res) => {
  const friendId = Number(req.params.friendId);
  if (!Number.isInteger(friendId) || friendId < 1 || friendId === req.user.id) {
    return res.status(400).json({ error: 'Invalid friend' });
  }
  if (!await areFriends(req.user.id, friendId)) {
    return res.status(403).json({ error: 'Profile is only available to active friends' });
  }
  const result = await pool.query(
    `SELECT username, display_name, profile_picture_mime, profile_picture_updated_at,
            replace(encode(profile_picture, 'base64'), E'\\n', '') AS profile_picture
     FROM users WHERE id = $1 AND is_active = TRUE`,
    [friendId]
  );
  const user = result.rows[0];
  if (!user) return res.status(404).json({ error: 'Friend not found' });
  res.json({
    username: user.username,
    displayName: user.display_name || user.username,
    avatarUpdatedAt: user.profile_picture_updated_at,
    avatar: user.profile_picture
      ? `data:${user.profile_picture_mime};base64,${user.profile_picture}`
      : null
  });
});

app.get('/api/friends', auth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const friendsResult = await pool.query(`
    SELECT u.id, u.username, u.display_name AS "displayName",
           u.profile_picture_updated_at AS "avatarUpdatedAt",
           (SELECT COUNT(*)::INTEGER
            FROM messages m
            WHERE m.sender_id = u.id AND m.recipient_id = $1 AND m.read_at IS NULL
           ) AS "unreadCount",
           latest_message.created_at AS "lastMessageAt",
           latest_message.id AS "lastMessageId"
    FROM friends f JOIN users u ON u.id = f.friend_id
    LEFT JOIN LATERAL (
      SELECT recent_messages.created_at, recent_messages.id
      FROM (
        (
          SELECT m.created_at, m.id
          FROM messages m
          WHERE m.sender_id = $1 AND m.recipient_id = u.id
          ORDER BY m.created_at DESC, m.id DESC
          LIMIT 1
        )
        UNION ALL
        (
          SELECT m.created_at, m.id
          FROM messages m
          WHERE m.sender_id = u.id AND m.recipient_id = $1
          ORDER BY m.created_at DESC, m.id DESC
          LIMIT 1
        )
      ) recent_messages
      ORDER BY recent_messages.created_at DESC, recent_messages.id DESC
      LIMIT 1
    ) latest_message ON TRUE
    WHERE f.user_id = $1 AND f.status = 'accepted' AND u.is_active = TRUE
      AND NOT EXISTS (
        SELECT 1 FROM blocked_users b
        WHERE (b.user_id = f.user_id AND b.blocked_user_id = f.friend_id)
           OR (b.user_id = f.friend_id AND b.blocked_user_id = f.user_id)
      )
    ORDER BY latest_message.created_at DESC NULLS LAST,
             latest_message.id DESC NULLS LAST,
             f.created_at DESC,
             u.username ASC
  `, [req.user.id]);

  const incomingResult = await pool.query(`
    SELECT u.id, u.username, u.display_name AS "displayName",
           u.profile_picture_mime,
           replace(encode(u.profile_picture, 'base64'), E'\\n', '') AS profile_picture
    FROM friends f JOIN users u ON u.id = f.user_id
    WHERE f.friend_id = $1 AND f.status = 'pending' AND u.is_active = TRUE
      AND NOT EXISTS (
        SELECT 1 FROM blocked_users b
        WHERE (b.user_id = f.user_id AND b.blocked_user_id = f.friend_id)
           OR (b.user_id = f.friend_id AND b.blocked_user_id = f.user_id)
      )
  `, [req.user.id]);

  const onlineUserIds = new Set(
    [...io.sockets.sockets.values()].map(socket => String(socket.user.id))
  );
  const withRooms = await Promise.all(friendsResult.rows.map(async (f) => {
    const roomResult = await pool.query(
      'SELECT id, password_hash, is_public, created_at FROM rooms WHERE owner_id = $1 AND is_active = TRUE',
      [f.id]
    );
    const room = roomResult.rows[0];
    const online = onlineUserIds.has(String(f.id));
    return {
      id: f.id,
      username: f.username,
      displayName: f.displayName || f.username,
      avatarUpdatedAt: f.avatarUpdatedAt,
      unreadCount: f.unreadCount,
      lastMessageAt: f.lastMessageAt,
      lastMessageId: f.lastMessageId,
      online,
      activeRoom: online && room
        ? {
          id: room.id,
          hasPassword: !!room.password_hash,
          isPublic: room.is_public,
          startedAt: room.created_at
        }
        : null
    };
  }));

  res.json({
    friends: withRooms,
    incoming: incomingResult.rows.map(user => ({
      id: user.id,
      username: user.username,
      displayName: user.displayName || user.username,
      avatar: user.profile_picture
        ? `data:${user.profile_picture_mime};base64,${user.profile_picture}`
        : null
    }))
  });
});

app.get('/api/messages/:friendId', auth, async (req, res) => {
  const friendId = Number(req.params.friendId);
  const beforeId = req.query.before;
  if (!Number.isInteger(friendId) || friendId < 1) {
    return res.status(400).json({ error: 'Invalid friend' });
  }
  if (beforeId !== undefined && (typeof beforeId !== 'string' || !/^\d+$/.test(beforeId))) {
    return res.status(400).json({ error: 'Invalid message cursor' });
  }
  if (!await areFriends(req.user.id, friendId)) {
    return res.status(403).json({ error: 'Chat is only available between active friends' });
  }

  const result = await pool.query(`
    SELECT id, sender_id, body, file_name, file_mime_type,
           octet_length(file_data) AS file_size, created_at,
           room_invite_token, room_invite_room_id, room_invite_expires_at,
           room_invite_used_at, room_invite_owner_name
    FROM messages
    WHERE ((sender_id = $1 AND recipient_id = $2)
       OR (sender_id = $2 AND recipient_id = $1))
      AND ($3::bigint IS NULL OR id < $3::bigint)
    ORDER BY created_at DESC, id DESC
    LIMIT 51
  `, [req.user.id, friendId, beforeId || null]);
  const hasMore = result.rows.length > 50;
  const messages = result.rows.slice(0, 50).reverse();
  res.json({
    messages: messages.map(row => serializeMessage(row, req.user.id)),
    hasMore
  });
});

app.post('/api/messages/:friendId/read', auth, async (req, res) => {
  const friendId = Number(req.params.friendId);
  if (!Number.isInteger(friendId) || friendId < 1) {
    return res.status(400).json({ error: 'Invalid friend' });
  }
  if (!await areFriends(req.user.id, friendId)) {
    return res.status(403).json({ error: 'Chat is only available between active friends' });
  }

  await pool.query(`
    UPDATE messages SET read_at = NOW()
    WHERE sender_id = $1 AND recipient_id = $2 AND read_at IS NULL
  `, [friendId, req.user.id]);
  res.json({ ok: true });
});

app.post('/api/messages', auth, async (req, res) => {
  const { friendId: friendIdValue, text, file } = req.body;
  const friendId = Number(friendIdValue);
  const messageText = typeof text === 'string' ? text.trim() : '';
  if (!Number.isInteger(friendId) || friendId < 1) {
    return res.status(400).json({ error: 'Invalid friend' });
  }
  if (!messageText && !file) {
    return res.status(400).json({ error: 'Add a message or attach a file' });
  }
  if (messageText.length > 4000) {
    return res.status(400).json({ error: 'Messages must be 4,000 characters or fewer' });
  }
  if (!await areFriends(req.user.id, friendId)) {
    return res.status(403).json({ error: 'Chat is only available between active friends' });
  }

  let fileName = null;
  let fileMimeType = null;
  let fileData = null;
  if (file) {
    if (
      typeof file.name !== 'string' ||
      typeof file.data !== 'string' ||
      !file.data.length ||
      file.data.length > Math.ceil(MAX_ATTACHMENT_SIZE / 3) * 4
    ) {
      return res.status(400).json({ error: 'Invalid attachment' });
    }
    fileData = Buffer.from(file.data, 'base64');
    if (
      !fileData.length ||
      fileData.length > MAX_ATTACHMENT_SIZE ||
      fileData.toString('base64') !== file.data
    ) {
      return res.status(400).json({ error: 'Attachments must be 10 MB or smaller' });
    }
    fileName = file.name.trim().replace(/[\\/\u0000-\u001f\u007f]/g, '_').slice(0, 255);
    if (!fileName) return res.status(400).json({ error: 'Attachment needs a file name' });
    fileMimeType = typeof file.type === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(file.type)
      ? file.type
      : 'application/octet-stream';
  }

  const result = await pool.query(`
    INSERT INTO messages
      (sender_id, recipient_id, body, file_name, file_mime_type, file_data)
    VALUES ($1, $2, $3, $4, $5, $6)
    RETURNING id, sender_id, body, file_name, file_mime_type,
              octet_length(file_data) AS file_size, created_at
  `, [
    req.user.id,
    friendId,
    messageText || null,
    fileName,
    fileMimeType,
    fileData
  ]);
  const message = serializeMessage(result.rows[0], req.user.id);
  io.to(`user:${friendId}`).emit('direct-message', { ...message, isMine: false });
  res.status(201).json({ message });
});

app.get('/api/messages/:messageId/file', auth, async (req, res) => {
  const messageId = req.params.messageId;
  if (!/^\d+$/.test(messageId)) {
    return res.status(400).json({ error: 'Invalid attachment' });
  }
  const result = await pool.query(`
    SELECT m.file_name, m.file_data
    FROM messages m
    WHERE m.id = $1 AND m.file_data IS NOT NULL
      AND (m.sender_id = $2 OR m.recipient_id = $2)
      AND EXISTS (
        SELECT 1
        FROM friends f
        JOIN users u ON u.id = f.friend_id AND u.is_active = TRUE
        WHERE f.user_id = $2
          AND f.friend_id = CASE WHEN m.sender_id = $2 THEN m.recipient_id ELSE m.sender_id END
          AND f.status = 'accepted'
      )
  `, [messageId, req.user.id]);
  const file = result.rows[0];
  if (!file) return res.status(404).json({ error: 'Attachment not found' });

  const fallbackName = file.file_name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${fallbackName}"; filename*=UTF-8''${encodeURIComponent(file.file_name)}`
  );
  res.send(file.file_data);
});

// ---------- Room routes ----------
app.post('/api/rooms/create', auth, async (req, res) => {
  const { password } = req.body;
  const isPublic = req.body.isPublic === true;
  const id = genRoomCode();
  const passwordHash = password ? bcrypt.hashSync(password, 10) : null;
  const client = await pool.connect();
  let closedRoomIds = [];
  let startedAt = null;
  try {
    await client.query('BEGIN');
    const closedRooms = await client.query(
      'UPDATE rooms SET is_active = FALSE, empty_since = NULL, ended_at = NOW() WHERE owner_id = $1 AND is_active = TRUE RETURNING id',
      [req.user.id]
    );
    closedRoomIds = closedRooms.rows.map(room => room.id);
    const createdRoom = await client.query(
      'INSERT INTO rooms (id, owner_id, password_hash, is_public, is_active, empty_since) VALUES ($1, $2, $3, $4, TRUE, NOW()) RETURNING created_at',
      [id, req.user.id, passwordHash, isPublic]
    );
    startedAt = createdRoom.rows[0].created_at;
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  await notifyRoomsClosed(closedRoomIds);
  res.json({ roomId: id, hasPassword: !!passwordHash, isPublic, startedAt });
});

app.get('/api/rooms/mine', auth, async (req, res) => {
  const result = await pool.query(
    `SELECT r.id, r.password_hash, r.is_public, r.created_at, u.username, u.display_name
     FROM rooms r
     JOIN users u ON u.id = r.owner_id
     WHERE r.owner_id = $1 AND r.is_active = TRUE
     LIMIT 1`,
    [req.user.id]
  );
  const room = result.rows[0];
  res.json({
    room: room ? {
      roomId: room.id,
      hasPassword: !!room.password_hash,
      isPublic: room.is_public,
      ownerName: room.display_name || room.username,
      startedAt: room.created_at
    } : null
  });
});

app.post('/api/rooms/close', auth, async (req, res) => {
  const result = await pool.query(
    'UPDATE rooms SET is_active = FALSE, empty_since = NULL, ended_at = NOW() WHERE owner_id = $1 AND is_active = TRUE RETURNING id',
    [req.user.id]
  );
  const summaries = await notifyRoomsClosed(result.rows.map(room => room.id));
  res.json({ ok: true, summary: summaries[0] || null });
});

app.post('/api/rooms/join', auth, async (req, res) => {
  const { ownerUsername, password } = req.body;
  const ownerResult = await pool.query(
    'SELECT * FROM users WHERE username = $1 AND is_active = TRUE',
    [ownerUsername]
  );
  const owner = ownerResult.rows[0];
  if (!owner) return res.status(404).json({ error: 'User not found' });
  if (owner.id !== req.user.id && !await areFriends(req.user.id, owner.id)) {
    return res.status(403).json({ error: 'Rooms are only available to active friends' });
  }

  const roomResult = await pool.query(
    'SELECT * FROM rooms WHERE owner_id = $1 AND is_active = TRUE',
    [owner.id]
  );
  const room = roomResult.rows[0];
  if (!room) return res.status(404).json({ error: 'No active room' });

  if (room.password_hash) {
    if (!password || !bcrypt.compareSync(password, room.password_hash)) {
      return res.status(403).json({ error: 'Incorrect password' });
    }
  }

  res.json({ roomId: room.id, startedAt: room.created_at });
});

app.post('/api/rooms/join-by-code', auth, async (req, res) => {
  const { roomCode, password } = req.body;
  if (typeof roomCode !== 'string' || !/^[a-f0-9]{8}$/i.test(roomCode.trim())) {
    return res.status(400).json({ error: 'Enter a valid 8-character room code' });
  }
  const roomResult = await pool.query(`
    SELECT r.id, r.owner_id, r.password_hash, r.is_public, r.created_at,
           u.username, u.display_name
    FROM rooms r
    JOIN users u ON u.id = r.owner_id AND u.is_active = TRUE
    WHERE r.id = $1 AND r.is_active = TRUE
  `, [roomCode.trim().toLowerCase()]);
  const room = roomResult.rows[0];
  if (!room) return res.status(404).json({ error: 'Room not found or no longer active' });
  if (room.owner_id === req.user.id) {
    return res.status(400).json({ error: 'You already own this room' });
  }
  if (await isBlockedEither(req.user.id, room.owner_id)) {
    return res.status(403).json({ error: 'This user cannot be contacted' });
  }
  if (!room.is_public && !await areFriends(req.user.id, room.owner_id)) {
    return res.status(403).json({ error: 'This is a private room for friends only' });
  }
  if (room.password_hash) {
    if (!password) return res.status(403).json({ error: 'Room password is required' });
    if (!bcrypt.compareSync(password, room.password_hash)) {
      return res.status(403).json({ error: 'Incorrect room password' });
    }
  }
  res.json({
    roomId: room.id,
    hasPassword: !!room.password_hash,
    isPublic: room.is_public,
    ownerName: room.display_name || room.username,
    startedAt: room.created_at
  });
});

// ---------- WebRTC signaling via Socket.IO ----------
io.use(async (socket, next) => {
  const token = socket.handshake.auth?.token;
  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET);
  } catch (e) {
    return next(new Error('Unauthorized'));
  }

  try {
    const result = await pool.query(
      `SELECT is_active, token_version, username, display_name, profile_picture_mime,
              replace(encode(profile_picture, 'base64'), E'\\n', '') AS profile_picture
       FROM users WHERE id = $1`,
      [decoded.id]
    );
    const user = result.rows[0];
    if (!user || !user.is_active || Number(decoded.tokenVersion || 0) !== user.token_version) {
      return next(new Error('Unauthorized'));
    }
    socket.user = {
      ...decoded,
      username: user.username,
      displayName: user.display_name.trim() || user.username,
      avatar: user.profile_picture
        ? `data:${user.profile_picture_mime};base64,${user.profile_picture}`
        : null
    };
    next();
  } catch (error) {
    next(error);
  }
});

function peerSummary(peerSocket) {
  return {
    socketId: peerSocket.id,
    userId: peerSocket.user.id,
    username: peerSocket.user.username,
    displayName: peerSocket.user.displayName || peerSocket.user.username,
    avatar: peerSocket.user.avatar || null,
    isOwner: Boolean(peerSocket.isRoomOwner),
    micOn: peerSocket.micOn !== false,
    hostMuted: Boolean(peerSocket.hostMuted),
    sharingScreen: Boolean(peerSocket.sharingScreen),
    isSpeaking: Boolean(peerSocket.isSpeaking)
  };
}

// Returns the socket for `targetSocketId` only if it is currently in the same
// room as `ownerSocket`, and `ownerSocket` really is that room's owner.
function getOwnedPeerSocket(ownerSocket, roomId, targetSocketId) {
  if (!roomId || !ownerSocket.isRoomOwner || ownerSocket.activeRoomId !== roomId) return null;
  const roomSockets = io.sockets.adapter.rooms.get(roomId);
  if (!roomSockets || !roomSockets.has(targetSocketId)) return null;
  const target = io.sockets.sockets.get(targetSocketId);
  if (!target || target.id === ownerSocket.id) return null;
  return target;
}

io.on('connection', (socket) => {
  // socket.activeRoomId (rather than a local closure variable) is the single
  // source of truth for which room this socket is in, because owner actions
  // below need to update a *target* socket's room state from the outside.
  socket.activeRoomId = null;
  socket.micOn = true;
  socket.hostMuted = false;
  socket.sharingScreen = false;
  socket.isSpeaking = false;
  socket.isRoomOwner = false;
  socket.join(`user:${socket.user.id}`);

  function leaveCurrentRoom(roomId, { silent = false } = {}) {
    if (!silent) socket.to(roomId).emit('peer-left', { socketId: socket.id });
    socket.leave(roomId);
    socket.activeRoomId = null;
    socket.isRoomOwner = false;
    socket.micOn = true;
    socket.hostMuted = false;
    socket.sharingScreen = false;
    socket.isSpeaking = false;
    markRoomEmpty(roomId).catch(error =>
      console.error('Could not mark room empty:', error)
    );
  }

  socket.on('join-room', async (roomId, inviteToken, acknowledge) => {
    const finish = result => {
      if (typeof acknowledge === 'function') acknowledge(result);
    };
    try {
      const roomResult = await pool.query(
        `SELECT r.owner_id, r.is_public, r.password_hash, r.created_at,
                u.username, u.display_name
         FROM rooms r
         JOIN users u ON u.id = r.owner_id AND u.is_active = TRUE
         WHERE r.id = $1 AND r.is_active = TRUE`,
        [roomId]
      );
      const room = roomResult.rows[0];
      const blocked = room && room.owner_id !== socket.user.id
        ? await isBlockedEither(socket.user.id, room.owner_id)
        : false;
      const invitation = await getRoomInvitation(inviteToken, socket.user.id, roomId);
      const invitedByFriend = invitation
        ? await areFriends(invitation.inviter_id, socket.user.id)
        : false;
      const allowed = room && (room.owner_id === socket.user.id ||
        (!blocked && (room.is_public ||
          await areFriends(socket.user.id, room.owner_id) ||
          Boolean(invitation && invitedByFriend))));
      if (!allowed) {
        const error = 'Room is unavailable or you no longer have access.';
        socket.emit('room-error', { error });
        finish({ ok: false, error });
        return;
      }
      if (socket.activeRoomId && socket.activeRoomId !== roomId) {
        leaveCurrentRoom(socket.activeRoomId);
      }
      const joinedRoom = await pool.query(
        `UPDATE rooms SET empty_since = NULL
         WHERE id = $1 AND is_active = TRUE
         RETURNING id`,
        [roomId]
      );
      if (!joinedRoom.rowCount) {
        if (socket.activeRoomId === roomId) leaveCurrentRoom(roomId, { silent: true });
        const error = 'Room is unavailable or you no longer have access.';
        socket.emit('room-error', { error });
        finish({ ok: false, error });
        return;
      }
      if (invitation && invitedByFriend) {
        const claimedInvite = await pool.query(`
          UPDATE messages
          SET room_invite_used_at = COALESCE(room_invite_used_at, NOW())
          WHERE id = $1 AND recipient_id = $2
            AND room_invite_room_id = $3 AND room_invite_expires_at > NOW()
          RETURNING sender_id
        `, [invitation.id, socket.user.id, roomId]);
        if (!claimedInvite.rowCount) {
          const error = 'This room invitation has already expired.';
          socket.emit('room-error', { error });
          finish({ ok: false, error });
          return;
        }
        io.to(`user:${invitation.inviter_id}`).emit('room-invite-accepted', {
          roomId,
          userId: socket.user.id
        });
      }
      const roomSockets = io.sockets.adapter.rooms.get(roomId);
      const participantIds = new Set([String(socket.user.id)]);
      if (roomSockets) {
        for (const socketId of roomSockets) {
          const member = io.sockets.sockets.get(socketId);
          if (member) participantIds.add(String(member.user.id));
        }
      }
      await pool.query(
        `UPDATE rooms
         SET peak_participants = GREATEST(peak_participants, $2)
         WHERE id = $1 AND is_active = TRUE`,
        [roomId, participantIds.size]
      );
      socket.activeRoomId = roomId;
      socket.isRoomOwner = room.owner_id === socket.user.id;
      socket.micOn = true;
      socket.hostMuted = false;
      socket.sharingScreen = false;
      socket.isSpeaking = false;
      socket.join(roomId);
      socket.to(roomId).emit('peer-joined', peerSummary(socket));
      const others = [...(io.sockets.adapter.rooms.get(roomId) || [])]
        .filter(id => id !== socket.id)
        .map(id => io.sockets.sockets.get(id))
        .filter(Boolean)
        .map(peerSummary);
      socket.emit('existing-peers', others);
      socket.emit('room-role', { roomId, isOwner: socket.isRoomOwner });
      finish({
        ok: true,
        startedAt: room.created_at,
        ownerName: room.display_name || room.username,
        isPublic: room.is_public,
        hasPassword: Boolean(room.password_hash)
      });
    } catch (error) {
      console.error('Could not join room socket:', error);
      const message = 'Could not join room. Please try again.';
      socket.emit('room-error', { error: message });
      finish({ ok: false, error: message });
    }
  });

  socket.on('room-invite-send', async (payload = {}) => {
    const roomId = socket.activeRoomId;
    const roomSockets = roomId && io.sockets.adapter.rooms.get(roomId);
    if (!roomId || !roomSockets || !roomSockets.has(socket.id)) {
      socket.emit('room-invite-error', { error: 'Join a room before inviting friends.' });
      return;
    }

    const inviteeId = Number(payload && payload.friendId);
    if (!Number.isInteger(inviteeId) || inviteeId < 1 || inviteeId === socket.user.id) {
      socket.emit('room-invite-error', { error: 'Choose a valid friend to invite.' });
      return;
    }
    if (Date.now() - (socket.lastRoomInviteAt || 0) < 750) {
      socket.emit('room-invite-error', { friendId: inviteeId, error: 'Please wait before sending another invite.' });
      return;
    }

    try {
      if (!await areFriends(socket.user.id, inviteeId)) {
        socket.emit('room-invite-error', { friendId: inviteeId, error: 'You can only invite active friends.' });
        return;
      }

      const roomResult = await pool.query(
        `SELECT r.owner_id, u.username, u.display_name
         FROM rooms r JOIN users u ON u.id = r.owner_id AND u.is_active = TRUE
         WHERE r.id = $1 AND r.is_active = TRUE`,
        [roomId]
      );
      const room = roomResult.rows[0];
      if (!room) {
        socket.emit('room-invite-error', { friendId: inviteeId, error: 'This room is no longer active.' });
        return;
      }
      if (room.owner_id !== inviteeId && await isBlockedEither(room.owner_id, inviteeId)) {
        socket.emit('room-invite-error', { friendId: inviteeId, error: 'That friend cannot join this room.' });
        return;
      }

      const inviteeSockets = io.sockets.adapter.rooms.get(`user:${inviteeId}`);
      const alreadyInRoom = inviteeSockets && [...inviteeSockets].some(socketId => {
        const inviteeSocket = io.sockets.sockets.get(socketId);
        return inviteeSocket && inviteeSocket.activeRoomId === roomId;
      });
      if (alreadyInRoom) {
        socket.emit('room-invite-error', { friendId: inviteeId, error: 'That friend is already in this room.' });
        return;
      }

      const friendResult = await pool.query(
        'SELECT username, display_name FROM users WHERE id = $1 AND is_active = TRUE',
        [inviteeId]
      );
      const friend = friendResult.rows[0];
      if (!friend) {
        socket.emit('room-invite-error', { friendId: inviteeId, error: 'Friend not found.' });
        return;
      }

      const now = Date.now();
      const inviteToken = crypto.randomBytes(24).toString('hex');
      const expiresAt = new Date(now + ROOM_INVITATION_TTL_MS);
      const inviteMessageResult = await pool.query(`
        INSERT INTO messages (
          sender_id, recipient_id, body,
          room_invite_token, room_invite_room_id, room_invite_expires_at,
          room_invite_owner_name
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING id, sender_id, body, file_name, file_mime_type,
                  octet_length(file_data) AS file_size, created_at,
                  room_invite_token, room_invite_room_id, room_invite_expires_at,
                  room_invite_used_at, room_invite_owner_name
      `, [
        socket.user.id,
        inviteeId,
        `I invited you to join ${room.display_name || room.username}'s room.`,
        inviteToken,
        roomId,
        expiresAt,
        room.display_name || room.username
      ]);
      const message = serializeMessage(inviteMessageResult.rows[0], socket.user.id);
      socket.lastRoomInviteAt = now;
      const isOnline = Boolean(inviteeSockets && inviteeSockets.size);
      io.to(`user:${inviteeId}`).emit('direct-message', { ...message, isMine: false });
      socket.emit('room-invite-sent', {
        friendId: inviteeId,
        friendName: friend.display_name || friend.username,
        offline: !isOnline,
        expiresAt: expiresAt.getTime(),
        message
      });
    } catch (error) {
      console.error('Could not send room invitation:', error);
      socket.emit('room-invite-error', { friendId: inviteeId, error: 'Could not send the room invitation.' });
    }
  });

  socket.on('room-chat-send', (payload = {}) => {
    const roomId = socket.activeRoomId;
    const roomSockets = roomId && io.sockets.adapter.rooms.get(roomId);
    if (!roomId || !roomSockets || !roomSockets.has(socket.id)) {
      socket.emit('room-chat-error', { error: 'Join a room before sending messages.' });
      return;
    }

    const text = payload && payload.text;
    if (typeof text !== 'string' || !text.trim()) {
      socket.emit('room-chat-error', { error: 'Enter a message before sending.' });
      return;
    }
    const trimmedText = text.trim();
    if (trimmedText.length > 1000) {
      socket.emit('room-chat-error', { error: 'Room messages must be 1,000 characters or fewer.' });
      return;
    }
    if (Date.now() - (socket.lastRoomChatAt || 0) < 400) {
      socket.emit('room-chat-error', { error: 'Please wait a moment before sending another message.' });
      return;
    }

    socket.lastRoomChatAt = Date.now();
    io.to(roomId).emit('room-chat-message', {
      roomId,
      socketId: socket.id,
      username: socket.user.username,
      displayName: socket.user.displayName || socket.user.username,
      text: trimmedText,
      sentAt: socket.lastRoomChatAt
    });
  });

  socket.on('signal', ({ to, data }) => {
    io.to(to).emit('signal', { from: socket.id, data });
  });

  // A participant reports their own mic/screen-share state so everyone else's
  // participant list stays accurate.
  socket.on('state-update', ({ micOn, sharingScreen, isSpeaking } = {}) => {
    if (!socket.activeRoomId) return;
    if (typeof micOn === 'boolean') socket.micOn = socket.hostMuted ? false : micOn;
    if (typeof sharingScreen === 'boolean') socket.sharingScreen = sharingScreen;
    if (typeof isSpeaking === 'boolean') {
      socket.isSpeaking = Boolean(socket.micOn && !socket.hostMuted && isSpeaking);
    } else if (!socket.micOn || socket.hostMuted) {
      socket.isSpeaking = false;
    }
    io.to(socket.activeRoomId).emit('peer-state', {
      socketId: socket.id,
      micOn: socket.micOn,
      hostMuted: socket.hostMuted,
      sharingScreen: socket.sharingScreen,
      isSpeaking: socket.isSpeaking
    });
  });

  // ---------- Room owner moderation ----------
  socket.on('owner-mute-peer', ({ socketId } = {}) => {
    const target = getOwnedPeerSocket(socket, socket.activeRoomId, socketId);
    if (!target || !target.micOn) return;
    target.micOn = false;
    target.hostMuted = true;
    target.isSpeaking = false;
    target.emit('force-mute');
    io.to(socket.activeRoomId).emit('peer-state', {
      socketId: target.id,
      micOn: false,
      hostMuted: true,
      sharingScreen: target.sharingScreen,
      isSpeaking: false
    });
  });

  socket.on('owner-unmute-peer', ({ socketId } = {}) => {
    const target = getOwnedPeerSocket(socket, socket.activeRoomId, socketId);
    if (!target || !target.hostMuted) return;
    target.hostMuted = false;
    target.micOn = true;
    target.isSpeaking = false;
    target.emit('force-unmute');
    io.to(socket.activeRoomId).emit('peer-state', {
      socketId: target.id,
      micOn: true,
      hostMuted: false,
      sharingScreen: target.sharingScreen,
      isSpeaking: false
    });
  });

  socket.on('owner-close-stream', ({ socketId } = {}) => {
    const target = getOwnedPeerSocket(socket, socket.activeRoomId, socketId);
    if (!target) return;
    target.sharingScreen = false;
    target.emit('force-stop-share');
    io.to(socket.activeRoomId).emit('peer-state', {
      socketId: target.id,
      micOn: target.micOn,
      hostMuted: target.hostMuted,
      sharingScreen: false,
      isSpeaking: Boolean(target.isSpeaking)
    });
  });

  socket.on('owner-kick-peer', ({ socketId } = {}) => {
    const roomId = socket.activeRoomId;
    const target = getOwnedPeerSocket(socket, roomId, socketId);
    if (!target) return;
    target.emit('kicked');
    io.to(roomId).emit('peer-left', { socketId: target.id });
    target.leave(roomId);
    target.activeRoomId = null;
    target.isRoomOwner = false;
    target.micOn = true;
    target.hostMuted = false;
    target.sharingScreen = false;
    target.isSpeaking = false;
    markRoomEmpty(roomId).catch(error => console.error('Could not mark room empty:', error));
  });

  socket.on('leave-room', () => {
    if (socket.activeRoomId) leaveCurrentRoom(socket.activeRoomId);
  });

  socket.on('disconnect', () => {
    if (socket.activeRoomId) leaveCurrentRoom(socket.activeRoomId);
  });
});

init()
  .then(() => {
    expireEmptyRooms().catch(error => console.error('Could not expire empty rooms:', error));
    setInterval(() => {
      expireEmptyRooms().catch(error => console.error('Could not expire empty rooms:', error));
    }, 10_000);
    server.listen(PORT, () => console.log(`Backend running on http://localhost:${PORT}`));
  })
  .catch((err) => {
    console.error('Failed to initialize database:', err.message);
    process.exit(1);
  });