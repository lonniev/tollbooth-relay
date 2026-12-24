# Deploying the Tollbooth DPYC Relay

`wss://relay.tollbooth-dpyc.org` runs this Worker on Cloudflare account `858dd671dd36a5d62ddb03c1f305c64c`.

## Before you start

1. **Workers Paid ($5/mo)** is on for the account. `wrangler.toml` sets `cpu_ms = 300000`, which Workers Free rejects.
2. **The `tollbooth-dpyc.org` zone is Active** in the same account (the Gandi nameservers point at Cloudflare). The `relay.tollbooth-dpyc.org` custom domain cannot attach before then. To preview on `*.workers.dev` first, comment out the `routes` block.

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
- The allowlist fills itself. The first write after deploy, or the next `*/15` cron tick, syncs `https://tollbooth-dpyc.org/.well-known/nostr.json` into `allowed_pubkeys`.
- Optional: `npx wrangler secret put ADMIN_TOKEN` enables an on-demand sync:
  `curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://relay.tollbooth-dpyc.org/admin/sync-allowlist`
- Check it: `curl -H 'Accept: application/nostr+json' https://relay.tollbooth-dpyc.org/` should return `"name": "Tollbooth DPYC Relay"` with `auth_required: false` and `payment_required: false`.

## Runtime switches (`[vars]` in wrangler.toml, redeploy to apply)

| Var | Default | Meaning |
|---|---|---|
| `ENABLE_AUTH` | `"false"` | NIP-42 AUTH for every REQ/EVENT. When it is on, kind-1059 reads also require the `#p` recipient to be the authenticated pubkey. |
| `PAY_TO_RELAY_ENABLED` | `"false"` | Upstream zap-for-admission flow. |
| `WRITE_ALLOWLIST_ENABLED` | `"true"` | Only `allowed_pubkeys` (plus static `allowedPubkeys` in `src/config.ts`) may write. Kinds 1059 and 5 are open. |
| `NIP05_SOURCE_URL` | tollbooth-dpyc.org nostr.json | Source the allowlist syncs from. Redirects are not followed. |
| `EXTRA_ALLOWED_PUBKEYS` | `""` | Comma-separated hex pubkeys that may always write. |
| `GIFT_WRAP_IP_LIMIT_PER_MIN` | `"30"` | Open-kind writes per client IP per minute, per regional DO. |

To add a writer by hand without touching nostr.json, insert a row with `source = 'manual'`. The sync never prunes those rows:
`npx wrangler d1 execute tollbooth-relay --remote --command "INSERT INTO allowed_pubkeys (pubkey, name, source, updated_at) VALUES ('<hex>', 'note', 'manual', strftime('%s','now'))"`
