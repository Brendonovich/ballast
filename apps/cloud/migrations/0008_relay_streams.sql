-- 0019: relay streams. Every Twitch connection and every hook gets a random,
-- server-only relay_stream_id addressing its own Durable Object, and routing
-- is by account instead of by machine.
--
-- SQLite cannot drop a column that participates in a foreign key, so
-- event_subscriptions and webhook_hooks are rebuilt. event_subscription_owners
-- is snapshotted across the rebuild because dropping its parent would cascade
-- the rows away. twitch_accounts only loses a plain column.

ALTER TABLE twitch_accounts ADD COLUMN relay_stream_id TEXT;
UPDATE twitch_accounts SET relay_stream_id = lower(hex(randomblob(16)));
CREATE UNIQUE INDEX twitch_accounts_relay_stream_id ON twitch_accounts(relay_stream_id);
ALTER TABLE twitch_accounts DROP COLUMN machine_id;

-- event_subscriptions: shared provider subscriptions belong to the
-- connection's account, not to the machine that reconciled them.
CREATE TABLE event_subscription_owners_backup AS SELECT * FROM event_subscription_owners;
DROP TABLE event_subscription_owners;

CREATE TABLE event_subscriptions_new (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES twitch_accounts(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  version INTEGER NOT NULL,
  condition_json TEXT NOT NULL,
  cost INTEGER NOT NULL,
  provider_subscription_id TEXT UNIQUE,
  status TEXT NOT NULL,
  on_stale TEXT NOT NULL,
  max_age_ms INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (account_id, type, version, condition_json)
);

INSERT INTO event_subscriptions_new
  (id, account_id, type, version, condition_json, cost, provider_subscription_id, status, on_stale, max_age_ms, last_error, created_at, updated_at)
SELECT id, account_id, type, version, condition_json, cost, provider_subscription_id, status, on_stale, max_age_ms, last_error, created_at, updated_at
FROM event_subscriptions;

DROP TABLE event_subscriptions;
ALTER TABLE event_subscriptions_new RENAME TO event_subscriptions;

CREATE INDEX event_subscriptions_account_id ON event_subscriptions(account_id);

CREATE TABLE event_subscription_owners (
  subscription_id TEXT NOT NULL REFERENCES event_subscriptions(id) ON DELETE CASCADE,
  owner TEXT NOT NULL,
  on_stale TEXT NOT NULL,
  max_age_ms INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, owner)
);

CREATE INDEX event_subscription_owners_owner ON event_subscription_owners(owner);

INSERT INTO event_subscription_owners
  (subscription_id, owner, on_stale, max_age_ms, created_at, updated_at)
SELECT subscription_id, owner, on_stale, max_age_ms, created_at, updated_at
FROM event_subscription_owners_backup;

DROP TABLE event_subscription_owners_backup;

-- webhook_hooks: a hook is an account-owned, globally unique capability with
-- its own stream. Rows used to belong to a machine through a foreign key, so
-- the table is rebuilt; the account comes from the machine's owner.
CREATE TABLE webhook_hooks_new (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  relay_stream_id TEXT NOT NULL UNIQUE,
  hook_id TEXT NOT NULL UNIQUE,
  label TEXT,
  verification_json TEXT,
  secret_ciphertext TEXT,
  secret_iv TEXT,
  response_json TEXT,
  max_age_ms INTEGER NOT NULL,
  on_stale TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO webhook_hooks_new
  (id, account_id, relay_stream_id, hook_id, label, verification_json, secret_ciphertext, secret_iv, response_json, max_age_ms, on_stale, created_at, updated_at)
SELECT h.id, m.account_id, lower(hex(randomblob(16))), h.hook_id, h.label, h.verification_json, h.secret_ciphertext, h.secret_iv, h.response_json, h.max_age_ms, h.on_stale, h.created_at, h.updated_at
FROM webhook_hooks h
JOIN machines m ON m.id = h.machine_id
WHERE h.rowid = (SELECT MIN(repeat.rowid) FROM webhook_hooks repeat WHERE repeat.hook_id = h.hook_id);

DROP TABLE webhook_hooks;
ALTER TABLE webhook_hooks_new RENAME TO webhook_hooks;

CREATE INDEX webhook_hooks_account_id ON webhook_hooks(account_id);
CREATE INDEX webhook_hooks_updated_at ON webhook_hooks(updated_at);
