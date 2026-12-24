# Changelog (Tollbooth DPYC fork)

## 7.9.45-tollbooth.1 (unreleased)

Forked from Nosflare v7.9.45.

- D1-backed write allowlist (`allowed_pubkeys`, `migrations/0001_allowed_pubkeys.sql`). It syncs from tollbooth-dpyc.org nostr.json every 15 min, on first use, or via `POST /admin/sync-allowlist`. A failed fetch never wipes it.
- Kind 1059 gift wraps and kind 5 deletions are open to any pubkey, with a per-IP fixed-window limit.
- Kind-1059 REQs require `#p`, and wraps are hidden from broad queries and live broadcasts. NIP-59 recipient deletion is added.
- NIP-42 AUTH (`ENABLE_AUTH`) and pay-to-relay (`PAY_TO_RELAY_ENABLED`) are runtime `[vars]`, both off.
- NIP-11 is branded "Tollbooth DPYC Relay", and `supported_nips` follows the live flags (adds 59; drops 42 and 57 while off).
- New wrangler.toml for account 858dd671…, custom domain `relay.tollbooth-dpyc.org`, DEPLOY.md, vitest suite, and GitHub Actions CI.
