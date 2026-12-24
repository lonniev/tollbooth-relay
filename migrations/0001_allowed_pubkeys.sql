-- Tollbooth DPYC: D1-backed write allowlist.
-- source: 'nip05'  synced from tollbooth-dpyc.org/.well-known/nostr.json (pruned when a name is removed)
--         'env'    from the EXTRA_ALLOWED_PUBKEYS var
--         'manual' inserted by hand; never pruned by the sync
CREATE TABLE IF NOT EXISTS allowed_pubkeys (
  pubkey TEXT PRIMARY KEY,
  name TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_allowed_pubkeys_source ON allowed_pubkeys(source);
