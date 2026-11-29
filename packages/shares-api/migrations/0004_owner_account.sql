-- 0015: shares belong to cloud accounts, not "share users".
ALTER TABLE shares RENAME COLUMN owner_user_id TO owner_account_id;
