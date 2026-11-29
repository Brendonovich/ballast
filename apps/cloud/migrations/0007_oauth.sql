-- 0017: the cloud is an OAuth authorization server. Machines sign in with
-- the device grant and receive access/refresh tokens instead of a permanent
-- machine token.
--
-- `machines.token_hash` is left in place as an inert column: rebuilding the
-- table would have to drop a target of several foreign keys, and no code
-- reads or writes a meaningful value there after this migration.

ALTER TABLE machines ADD COLUMN machine_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS machines_account_key ON machines(account_id, machine_key);

CREATE TABLE oauth_device_authorizations (
  device_code_hash TEXT PRIMARY KEY,
  user_code_hash TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL,
  machine_name TEXT NOT NULL,
  platform TEXT,
  machine_key TEXT NOT NULL,
  scopes TEXT NOT NULL,
  status TEXT NOT NULL,
  account_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  machine_id TEXT REFERENCES machines(id) ON DELETE CASCADE,
  interval_seconds INTEGER NOT NULL,
  last_polled_at INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  approved_at INTEGER
);

CREATE INDEX oauth_device_authorizations_expiry ON oauth_device_authorizations(expires_at);

CREATE TABLE oauth_tokens (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  family_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  machine_id TEXT REFERENCES machines(id) ON DELETE CASCADE,
  scopes TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);

CREATE INDEX oauth_tokens_family ON oauth_tokens(family_id);
CREATE INDEX oauth_tokens_account ON oauth_tokens(account_id);
CREATE INDEX oauth_tokens_expiry ON oauth_tokens(expires_at);
