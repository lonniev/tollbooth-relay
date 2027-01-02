# Deploying the Tollbooth DPYC Relay

`wss://relay.tollbooth-dpyc.org` runs this Worker on Cloudflare account `858dd671dd36a5d62ddb03c1f305c64c`.

## Before you start

1. **Workers Paid ($5/mo)** is on for the account. `wrangler.toml` sets `cpu_ms = 300000`, which Workers Free rejects.
2. **The `tollbooth-dpyc.org` zone is Active** in the same account (the Gandi nameservers point at Cloudflare). The `relay.tollbooth-dpyc.org` custom domain cannot attach before then. `workers_dev` is `false`; preview on the custom domain, not `*.workers.dev`.

## Deploy in 3 steps

```bash
npm ci

# 1. Create the D1 database, then paste the printed database_id into wrangler.toml
npx wrangler d1 create tollbooth-relay

# 2. Apply the schema migration (creates allowed_pubkeys)
npx wrangler d1 migrations apply tollbooth-relay --remote

# 3. Build and deploy
npm run build && npx wrangler deploy
```

## Right after deploying

- Open `https://relay.tollbooth-dpyc.org/` once in a browser. As upstream does, the landing page creates the event tables on first load.
- `allowed_pubkeys` in D1 is the source of truth for writers and for NIP-05 names. With `NIP05_SOURCE_URL` empty (the default) nothing is fetched.
- Optional one-way import: set `NIP05_SOURCE_URL` to an external nostr.json (never `tollbooth-dpyc.org` itself, which this Worker serves) and `npx wrangler secret put ADMIN_TOKEN`, then:
  `curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://relay.tollbooth-dpyc.org/admin/sync-allowlist`
- Check it: `curl -H 'Accept: application/nostr+json' https://relay.tollbooth-dpyc.org/` should return `"name": "Tollbooth DPYC Relay"` with `auth_required: false` and `payment_required: false`.

## Finding out why a message is missing

Workers Logs are on (`[observability.logs]` in wrangler.toml) and kept for up to 7 days. In the Cloudflare dashboard open Workers & Pages > tollbooth-relay > Logs, pick the time, and search for the event id or for `Event refused`. Each refusal logs its reason; each stored event logs `saved directly to database`. No line at all means the event never reached the relay. The lines hold event ids, pubkeys and, for the per-IP limit, client IPs.

## Runtime switches (`[vars]` in wrangler.toml, redeploy to apply)

| Var | Default | Meaning |
|---|---|---|
| `ENABLE_AUTH` | `"false"` | NIP-42 AUTH for every REQ/EVENT. When it is on, kind-1059 reads also require the `#p` recipient to be the authenticated pubkey. |
| `PAY_TO_RELAY_ENABLED` | `"false"` | Upstream zap-for-admission flow. |
| `WRITE_ALLOWLIST_ENABLED` | `"true"` | Only `allowed_pubkeys` (plus static `allowedPubkeys` in `src/config.ts`) may write. Kinds 1059 and 5 are open. |
| `NIP05_SOURCE_URL` | `""` | Optional external nostr.json to import operator keys from (daily cron, first use, or admin call). Empty = disabled. Redirects are not followed. |
| `NIP05_DOMAIN` | `"tollbooth-dpyc.org"` | Domain `setnip05` accepts (`name@domain`). |
| `NIP05_RELAYS` | the 8 relays of dpyc-community `relays.json` 1.5.0 | Relay list advertised for every name, in order. |
| `NIP05_APEX_HOSTS` / `NIP05_APEX_REDIRECT` | `tollbooth-dpyc.org` / `https://tollbooth-dpyc.com` | Hosts that act as the identity apex, and where their other paths 301. |
| `EXTRA_ALLOWED_PUBKEYS` | `""` | Comma-separated hex pubkeys that may always write. |
| `GIFT_WRAP_IP_LIMIT_PER_MIN` | `"600"` | Open-kind writes per client IP per minute, per regional DO. |
| `RETENTION_GIFT_WRAP_DAYS` | `"7"` | Kind-1059 gift wraps older than this many days are deleted by the daily cron. |

To add a writer by hand without touching nostr.json, insert a row with `source = 'manual'`. The sync never prunes those rows:
`npx wrangler d1 execute tollbooth-relay --remote --command "INSERT INTO allowed_pubkeys (pubkey, name, source, updated_at) VALUES ('<hex>', 'note', 'manual', strftime('%s','now'))"`

## NIP-05 names

Add, rename or clear a name live with NIP-86 `setnip05` (signed by any `source = 'nip05'` operator key), e.g. from eXcalibur's `provision_nostr_agent`. By hand:
`npx wrangler d1 execute tollbooth-relay --remote --command "UPDATE allowed_pubkeys SET nip05_name = 'new-name' WHERE pubkey = '<hex>'"`

A new trusted operator (an MCP service key that may call NIP-86) is a row with `source = 'nip05'`:
`npx wrangler d1 execute tollbooth-relay --remote --command "INSERT INTO allowed_pubkeys (pubkey, name, source, updated_at, nip05_name) VALUES ('<hex>', 'svc', 'nip05', strftime('%s','now'), 'svc')"`

## NIP-05 on the apex

Done on 2026-12-24: migration 0002 applied, the zone route `tollbooth-dpyc.org/*` moved from the
retired `tollbooth-dpyc-nip05` Worker (now deleted) to this Worker, and `wrangler.toml` lists that
route so later deploys keep it. Check after any deploy:
`curl -i https://tollbooth-dpyc.org/.well-known/nostr.json?name=lonnie-patron` (200, CORS `*`),
`curl -I https://tollbooth-dpyc.org/` (301 to https://tollbooth-dpyc.com).
