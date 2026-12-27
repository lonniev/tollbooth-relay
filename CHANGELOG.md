# Changelog (Tollbooth DPYC fork)

## 7.9.45-tollbooth.1 (unreleased)

Forked from Nosflare v7.9.45.

- Latency: NIP-05 and NIP-11 responses are stored in `caches.default` (`s-maxage` 60s / 300s). NIP-05 no longer runs `ensureAllowlistTable` unless D1 reports a missing table, and admin mutations drop the cached documents. REQ no longer waits on Durable Object storage before EOSE; subscriptions stay in memory and the WebSocket hibernation attachment, then persist asynchronously when the set changes. Bounded `#p` / tag REQs skip the COUNT precheck (one D1 round trip). EVENT fan-out delivers locally before OK returns to waiting on remote DOs; cross-DO broadcast uses `waitUntil`. Duplicate event IDs still return `OK false` / `duplicate: event already exists` via `INSERT OR IGNORE` without a preceding SELECT. Unallowed write pubkeys are negative-cached for 60s. D1 reads keep using Sessions API bookmarks (`first-unconstrained`, then the post-write bookmark). `compatibility_date` is `2026-04-01`.

- tollbooth-relay owns `https://tollbooth-dpyc.org/.well-known/nostr.json`: served live from D1 (`allowed_pubkeys.nip05_name`, `migrations/0002_nip05_name.sql`) on the apex and relay hosts with the old Worker's contract (`?name=`, relays map, CORS, apex 404/301). NIP-86 gains `setnip05([pubkey, name])` (409 on a name held by another pubkey; `""`/`null` clears; `banpubkey` frees the name). The 15-minute self-sync is gone: `NIP05_SOURCE_URL` defaults to empty and only imports from an external URL when set.

- D1-backed write allowlist (`allowed_pubkeys`, `migrations/0001_allowed_pubkeys.sql`). It syncs from tollbooth-dpyc.org nostr.json every 15 min, on first use, or via `POST /admin/sync-allowlist`. A failed fetch never wipes it.
- Kind 1059 gift wraps and kind 5 deletions are open to any pubkey, with a per-IP fixed-window limit.
- Kind-1059 REQs require `#p`, and wraps are hidden from broad queries and live broadcasts. NIP-59 recipient deletion is added.
- NIP-42 AUTH (`ENABLE_AUTH`) and pay-to-relay (`PAY_TO_RELAY_ENABLED`) are runtime `[vars]`, both off.
- NIP-11 is branded "Tollbooth DPYC Relay", and `supported_nips` follows the live flags (adds 59; drops 42 and 57 while off).
- New wrangler.toml for account 858dd671…, custom domain `relay.tollbooth-dpyc.org`, DEPLOY.md, vitest suite, and GitHub Actions CI.
