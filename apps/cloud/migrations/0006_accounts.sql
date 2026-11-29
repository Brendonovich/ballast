-- 0015: one account root. Sign in with Anomaly (0014) creates accounts;
-- Twitch is a linked connection, and pairing uses the same OIDC handoff.
--
-- The existing `users` table becomes the account table. Its name is kept so
-- every foreign key in machines/twitch_accounts (and their consumers) stays
-- valid without table rebuilds; only its columns are renamed.

ALTER TABLE users RENAME COLUMN login TO username;
ALTER TABLE users RENAME COLUMN display_name TO name;

CREATE TABLE account_identities (
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (issuer, subject)
);

CREATE INDEX account_identities_account ON account_identities(account_id);

-- People who signed in to sharing keep their ids, so existing shares (stored
-- by owner id in the shares database) still belong to them.
INSERT OR IGNORE INTO users (id, username, name, email, created_at, updated_at)
SELECT id, COALESCE(username, id), COALESCE(name, username, id), NULL, created_at, updated_at
FROM share_users;

INSERT OR IGNORE INTO account_identities (account_id, issuer, subject, created_at, updated_at)
SELECT id, issuer, subject, created_at, updated_at FROM share_users;

ALTER TABLE machines RENAME COLUMN user_id TO account_id;
ALTER TABLE twitch_accounts RENAME COLUMN user_id TO account_id;

DROP INDEX IF EXISTS machines_user_id;
CREATE INDEX machines_account ON machines(account_id);

DROP INDEX IF EXISTS twitch_accounts_user_id;
CREATE INDEX twitch_accounts_account ON twitch_accounts(account_id);
CREATE UNIQUE INDEX twitch_accounts_twitch_user ON twitch_accounts(twitch_user_id);

-- A Twitch login is an identity as well as a connection, so the same Twitch
-- account cannot be silently attached to two Ballast accounts.
INSERT OR IGNORE INTO account_identities (account_id, issuer, subject, created_at, updated_at)
SELECT account_id, 'https://twitch.tv', twitch_user_id, created_at, updated_at
FROM twitch_accounts;

-- Sessions are person sessions for this server; the issuer records which
-- identity provider the session was created by.
CREATE TABLE account_sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  issuer TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  device_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);

CREATE INDEX account_sessions_account ON account_sessions(account_id);

INSERT INTO account_sessions (id, account_id, issuer, token_hash, device_name, created_at, last_used_at)
SELECT s.id, s.user_id, u.issuer, s.token_hash, s.device_name, s.created_at, s.last_used_at
FROM share_sessions s JOIN share_users u ON u.id = s.user_id;

-- In-flight sign-ins and two-minute codes are ephemeral; recreate them with
-- their new shape rather than carrying them across.
CREATE TABLE auth_sign_ins (
  state TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE auth_codes (
  code_hash TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  issuer TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  machine_name TEXT,
  platform TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX auth_codes_account ON auth_codes(account_id);

DROP TABLE share_auth_codes;
DROP TABLE share_sign_ins;
DROP TABLE share_sessions;
DROP TABLE share_users;
DROP TABLE pairing_codes;

-- OAuth states are now bound to the account that started the Twitch link.
ALTER TABLE oauth_states ADD COLUMN account_id TEXT;
