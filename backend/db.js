require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL DEFAULT '',
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      email_verified BOOLEAN NOT NULL DEFAULT FALSE,
      verification_token TEXT,
      reset_token TEXT,
      reset_token_expires TIMESTAMP,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      token_version INTEGER NOT NULL DEFAULT 0,
      theme TEXT NOT NULL DEFAULT 'office-light',
      profile_picture BYTEA,
      profile_picture_mime TEXT,
      profile_picture_updated_at TIMESTAMPTZ,
      pending_email TEXT,
      email_change_token TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS login_challenges (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      challenge_id TEXT UNIQUE NOT NULL,
      token_version INTEGER NOT NULL,
      code_hash TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS login_challenges_expiry_idx
      ON login_challenges (expires_at);

    CREATE TABLE IF NOT EXISTS email_login_tickets (
      ticket_hash TEXT PRIMARY KEY,
      user_id INTEGER UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS email_login_tickets_expiry_idx
      ON email_login_tickets (expires_at);

    CREATE TABLE IF NOT EXISTS friends (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      friend_id INTEGER NOT NULL REFERENCES users(id),
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(user_id, friend_id)
    );

    CREATE TABLE IF NOT EXISTS blocked_users (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      blocked_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      was_friend BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT NOW(),
      PRIMARY KEY (user_id, blocked_user_id),
      CHECK (user_id <> blocked_user_id)
    );

    ALTER TABLE blocked_users ADD COLUMN IF NOT EXISTS was_friend BOOLEAN NOT NULL DEFAULT TRUE;

    CREATE INDEX IF NOT EXISTS blocked_users_reverse_idx
      ON blocked_users (blocked_user_id, user_id);

    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      owner_id INTEGER NOT NULL REFERENCES users(id),
      password_hash TEXT,
      is_public BOOLEAN NOT NULL DEFAULT FALSE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      empty_since TIMESTAMPTZ,
      ended_at TIMESTAMPTZ,
      peak_participants INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT NOW()
    );

    ALTER TABLE rooms ADD COLUMN IF NOT EXISTS is_public BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE rooms ADD COLUMN IF NOT EXISTS empty_since TIMESTAMPTZ;
    ALTER TABLE rooms ADD COLUMN IF NOT EXISTS ended_at TIMESTAMPTZ;
    ALTER TABLE rooms ADD COLUMN IF NOT EXISTS peak_participants INTEGER NOT NULL DEFAULT 0;
    UPDATE rooms SET empty_since = NOW() WHERE is_active = TRUE AND empty_since IS NULL;

    WITH ranked_rooms AS (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY owner_id ORDER BY created_at DESC, id DESC) AS room_rank
      FROM rooms
      WHERE is_active = TRUE
    )
    UPDATE rooms
    SET is_active = FALSE, empty_since = NULL
    FROM ranked_rooms
    WHERE rooms.id = ranked_rooms.id AND ranked_rooms.room_rank > 1;

    CREATE UNIQUE INDEX IF NOT EXISTS rooms_one_active_per_owner_idx
      ON rooms (owner_id) WHERE is_active = TRUE;

    CREATE INDEX IF NOT EXISTS rooms_empty_active_idx
      ON rooms (empty_since) WHERE is_active = TRUE;

    CREATE TABLE IF NOT EXISTS messages (
      id BIGSERIAL PRIMARY KEY,
      sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT,
      file_name TEXT,
      file_mime_type TEXT,
      file_data BYTEA,
      room_invite_token TEXT,
      room_invite_room_id TEXT,
      room_invite_expires_at TIMESTAMPTZ,
      room_invite_used_at TIMESTAMPTZ,
      room_invite_owner_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK (body IS NOT NULL OR file_data IS NOT NULL),
      CHECK (
        (file_data IS NULL AND file_name IS NULL AND file_mime_type IS NULL) OR
        (file_data IS NOT NULL AND file_name IS NOT NULL AND file_mime_type IS NOT NULL)
      )
    );

    ALTER TABLE messages ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS room_invite_token TEXT;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS room_invite_room_id TEXT;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS room_invite_expires_at TIMESTAMPTZ;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS room_invite_used_at TIMESTAMPTZ;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS room_invite_owner_name TEXT;

    CREATE INDEX IF NOT EXISTS messages_conversation_created_idx
      ON messages (sender_id, recipient_id, created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS messages_reverse_conversation_created_idx
      ON messages (recipient_id, sender_id, created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS messages_unread_idx
      ON messages (recipient_id, sender_id) WHERE read_at IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS messages_room_invite_token_idx
      ON messages (room_invite_token) WHERE room_invite_token IS NOT NULL;
  `);

  // In case this is an existing database from before email support was added,
  // make sure the new columns exist (safe no-ops if they're already there).
  await pool.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT NOT NULL DEFAULT '';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS verification_token TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_token TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_token_expires TIMESTAMP;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS theme TEXT NOT NULL DEFAULT 'office-light';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_picture BYTEA;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_picture_mime TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_picture_updated_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_email TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS email_change_token TEXT;
    ALTER TABLE users ALTER COLUMN theme SET DEFAULT 'office-light';
  `);
  await pool.query(`
    UPDATE users SET theme = 'office-light' WHERE theme = 'light';
    UPDATE users SET theme = 'office-dark' WHERE theme = 'dark';
  `);
}

module.exports = { pool, init };
