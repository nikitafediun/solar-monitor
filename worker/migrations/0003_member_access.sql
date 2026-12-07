-- Member access (owner = TELEGRAM_ALLOWED_CHAT_ID secret, never stored here).
-- Deliberately no "last seen" or activity columns: only who has access.
CREATE TABLE IF NOT EXISTS members (
  user_id    INTEGER PRIMARY KEY,           -- Telegram user id (= private chat id)
  name       TEXT,                          -- first + last name from Telegram
  username   TEXT,
  status     TEXT NOT NULL CHECK (status IN ('pending', 'active')),
  invite_id  TEXT,                          -- which invite they used
  added_at   INTEGER NOT NULL               -- unix seconds
);

CREATE TABLE IF NOT EXISTS invites (
  id          TEXT PRIMARY KEY,             -- short public id for the owner's list
  token_hash  TEXT NOT NULL UNIQUE,         -- SHA-256 of the code in the link; the code itself is not stored
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  used_by     INTEGER,                      -- user id, set once: the link works one time
  revoked     INTEGER NOT NULL DEFAULT 0
);
