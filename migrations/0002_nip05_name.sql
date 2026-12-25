-- Tollbooth DPYC: tollbooth-relay owns tollbooth-dpyc.org/.well-known/nostr.json.
-- Separate the NIP-05 handle from the free-text label in `name`:
--   name        stays a label (imported nostr.json name for 'nip05' rows, vouch reason for 'nip86')
--   nip05_name  lowercase local-part served at /.well-known/nostr.json; unique when set
-- Backfill: every existing source='nip05' row keeps its published name.
--
-- Apply BEFORE deploying the Worker that reads nip05_name:
--   npx wrangler d1 execute tollbooth-relay --remote --file migrations/0002_nip05_name.sql
-- (The Worker also performs this same upgrade idempotently on first use via
-- ensureAllowlistTable, so if it already ran, skip this file: ALTER TABLE would fail with
-- "duplicate column name: nip05_name" and change nothing.)
ALTER TABLE allowed_pubkeys ADD COLUMN nip05_name TEXT;
UPDATE allowed_pubkeys SET nip05_name = LOWER(name)
  WHERE source = 'nip05' AND name IS NOT NULL AND nip05_name IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_allowed_pubkeys_nip05_name
  ON allowed_pubkeys(nip05_name) WHERE nip05_name IS NOT NULL;
