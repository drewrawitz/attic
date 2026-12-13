-- One key identifies one intended save, even after its Change is undone.
-- Only keyed saves keep a fingerprint and the original list of records written.
ALTER TABLE changes ADD COLUMN idempotency_key TEXT;
ALTER TABLE changes ADD COLUMN request_hash TEXT;
ALTER TABLE changes ADD COLUMN save_result TEXT;

CREATE UNIQUE INDEX changes_idempotency_key ON changes (idempotency_key)
 WHERE idempotency_key IS NOT NULL;
