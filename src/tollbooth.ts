// Tollbooth DPYC relay customizations.
//
// Everything Tollbooth-specific lives here so the diff against upstream
// Nosflare stays small and reviewable:
//   * runtime flags from wrangler.toml [vars] (AUTH, pay-to-relay, allowlist)
//   * the D1-backed write allowlist (also the home of tollbooth-dpyc.org NIP-05 names, see src/nip05.ts)
//   * the per-IP fixed-window limiter for open kind-1059 / kind-5 writes
//   * the kind-1059 (NIP-59 gift wrap) read gate
//   * NIP-11 document shaping
//   * NIP-59 recipient deletion of gift wraps

import type { NostrEvent, NostrFilter, RelayInfo } from './types';

export const GIFT_WRAP_KIND = 1059;
export const DELETION_KIND = 5;

// NIP05_SOURCE_URL is an optional one-way import. tollbooth-relay itself serves
// tollbooth-dpyc.org/.well-known/nostr.json from D1, so syncing from that URL would only
// read our own output back; leave it empty (the default) unless importing from elsewhere.

// ---------------------------------------------------------------------------
// Runtime flags
// ---------------------------------------------------------------------------

/** The subset of the Worker env this module reads. All values are strings from [vars]. */
export interface TollboothVars {
  ENABLE_AUTH?: string;
  PAY_TO_RELAY_ENABLED?: string;
  WRITE_ALLOWLIST_ENABLED?: string;
  NIP05_SOURCE_URL?: string;
  EXTRA_ALLOWED_PUBKEYS?: string;
  GIFT_WRAP_IP_LIMIT_PER_MIN?: string;
  ADMIN_TOKEN?: string;
}

export interface RuntimeFlags {
  /** NIP-42 AUTH required for REQ/EVENT. Off at launch (tollbooth-dpyc has no AUTH client yet). */
  authRequired: boolean;
  /** Pay-to-relay (zap for admission). Off for Tollbooth. */
  payToRelay: boolean;
  /** Enforce the D1 write allowlist for non-open kinds. On by default. */
  writeAllowlist: boolean;
  /** Max open-kind (1059 / 5-from-unknown) writes per client IP per minute, per DO. */
  giftWrapIpLimitPerMin: number;
}

export function parseFlag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  const v = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off', ''].includes(v)) return false;
  return fallback;
}

export function resolveRuntimeFlags(env: TollboothVars | undefined): RuntimeFlags {
  const e = env || {};
  const limit = Number.parseInt(e.GIFT_WRAP_IP_LIMIT_PER_MIN ?? '', 10);
  return {
    authRequired: parseFlag(e.ENABLE_AUTH, false),
    payToRelay: parseFlag(e.PAY_TO_RELAY_ENABLED, false),
    writeAllowlist: parseFlag(e.WRITE_ALLOWLIST_ENABLED, true),
    giftWrapIpLimitPerMin: Number.isFinite(limit) && limit > 0 ? limit : 600,
  };
}

// ---------------------------------------------------------------------------
// Pubkey helpers
// ---------------------------------------------------------------------------

const HEX64 = /^[0-9a-f]{64}$/;

export function normalizePubkey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  return HEX64.test(v) ? v : null;
}

/** Parse a comma/space/newline separated list of hex pubkeys, dropping anything malformed. */
export function parsePubkeyList(value: string | undefined): string[] {
  if (!value) return [];
  const out = new Set<string>();
  for (const part of value.split(/[\s,]+/)) {
    const pk = normalizePubkey(part);
    if (pk) out.add(pk);
  }
  return [...out];
}

/** Extract { name -> hex pubkey } from a NIP-05 nostr.json document. Throws if the shape is wrong. */
export function extractNip05Pubkeys(doc: unknown): Map<string, string> {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('nostr.json is not an object');
  }
  const names = (doc as { names?: unknown }).names;
  if (!names || typeof names !== 'object' || Array.isArray(names)) {
    throw new Error('nostr.json has no "names" object');
  }
  const out = new Map<string, string>();
  for (const [name, raw] of Object.entries(names as Record<string, unknown>)) {
    const pk = normalizePubkey(raw);
    if (pk) out.set(name, pk);
  }
  return out;
}

// ---------------------------------------------------------------------------
// D1 allowlist
// ---------------------------------------------------------------------------

/** Minimal D1 surface used here, so tests can supply an in-memory SQLite adapter. */
export interface D1Like {
  prepare(sql: string): D1StatementLike;
  batch(statements: D1StatementLike[]): Promise<unknown[]>;
  withSession?(constraint?: string): D1Like;
}

/** Prefer a read-replica session when the binding supports the Sessions API. */
export function d1Reader(db: D1Like, bookmark: string = 'first-unconstrained'): D1Like {
  return typeof db.withSession === 'function' ? db.withSession(bookmark) : db;
}

export function isMissingTableError(error: unknown): boolean {
  return /no such table/i.test(String((error as { message?: string } | undefined)?.message || error));
}
export interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike;
  run(): Promise<unknown>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
}

// allowed_pubkeys columns:
//   pubkey      64-char lowercase hex, primary key
//   name        free-text label: the imported nostr.json name for source='nip05' rows, the
//               vouch reason for source='nip86' rows. Never used for authorization.
//   source      'nip05' trusted operator (may call NIP-86), 'nip86' vouched writer,
//               'manual' added by hand, 'env' from EXTRA_ALLOWED_PUBKEYS
//   nip05_name  lowercase NIP-05 local-part served at /.well-known/nostr.json (unique when set)
export const ALLOWLIST_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS allowed_pubkeys (
    pubkey TEXT PRIMARY KEY,
    name TEXT,
    source TEXT NOT NULL DEFAULT 'manual',
    updated_at INTEGER NOT NULL,
    nip05_name TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_allowed_pubkeys_source ON allowed_pubkeys(source)`,
];

export const NIP05_NAME_INDEX =
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_allowed_pubkeys_nip05_name ON allowed_pubkeys(nip05_name) WHERE nip05_name IS NOT NULL`;

/** Same backfill as migrations/0002_nip05_name.sql: imported nostr.json names become NIP-05 names. */
export const NIP05_NAME_BACKFILL =
  `UPDATE allowed_pubkeys SET nip05_name = LOWER(name)
   WHERE source = 'nip05' AND name IS NOT NULL AND nip05_name IS NULL`;

const ensuredDbs = new WeakSet<object>();

/**
 * Create the table, or bring a pre-0002 table forward (add nip05_name, backfill it from
 * source='nip05' names, add the unique index). Idempotent; runs once per isolate per binding.
 */
export async function ensureAllowlistTable(db: D1Like): Promise<void> {
  if (ensuredDbs.has(db as object)) return;
  for (const sql of ALLOWLIST_SCHEMA) {
    await db.prepare(sql).run();
  }
  const cols = await db.prepare('PRAGMA table_info(allowed_pubkeys)').all<{ name: string }>();
  if (!cols.results.some(c => c.name === 'nip05_name')) {
    try {
      await db.prepare('ALTER TABLE allowed_pubkeys ADD COLUMN nip05_name TEXT').run();
    } catch (e: any) {
      // Another isolate won the race.
      if (!/duplicate column/i.test(String(e?.message || e))) throw e;
    }
    await db.prepare(NIP05_NAME_BACKFILL).run();
  }
  await db.prepare(NIP05_NAME_INDEX).run();
  ensuredDbs.add(db as object);
}

export interface SyncResult {
  ok: boolean;
  /** Number of pubkeys upserted from nostr.json. */
  synced: number;
  /** Number of env-configured extra pubkeys upserted. */
  extra: number;
  /** Stale nip05-sourced rows removed (only after a successful, non-empty fetch). */
  removed: number;
  /** True when NIP05_SOURCE_URL is empty: no fetch, only env extras were refreshed. */
  skipped?: boolean;
  error?: string;
}

export interface SyncOptions {
  sourceUrl?: string;
  extraPubkeys?: string[];
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

/**
 * Optional one-way import of operator pubkeys from an external nostr.json.
 *
 * With no sourceUrl (the production default) nothing is fetched: env extras are refreshed
 * and the result is { ok: true, skipped: true }. D1 is the source of truth.
 *
 * When a sourceUrl is set, the imported document is authoritative for source='nip05' rows:
 * each listed pubkey becomes a 'nip05' row whose nip05_name is the imported name (a row
 * holding that name under a different pubkey loses it), and unlisted 'nip05' rows are pruned.
 *
 * Safety rules:
 *   * Any fetch / HTTP / JSON / shape error, or a document with zero valid names,
 *     leaves every existing row untouched (ok: false).
 *   * Only rows with source = 'nip05' are ever removed, and only after a successful sync.
 *     Rows added by hand (source = 'manual'), from env (source = 'env'), or vouched via
 *     NIP-86 (source = 'nip86', see src/nip86.ts) are never pruned by a fetch.
 */
export async function syncAllowlist(db: D1Like, opts: SyncOptions = {}): Promise<SyncResult> {
  const sourceUrl = (opts.sourceUrl || '').trim();
  const doFetch = opts.fetchImpl || fetch;
  const now = Math.floor((opts.now ? opts.now() : Date.now()) / 1000);
  const extra = opts.extraPubkeys || [];

  await ensureAllowlistTable(db);

  // Env extras are config, not fetched data: always keep them in sync.
  if (extra.length > 0) {
    await db.batch(extra.map(pk =>
      db.prepare(
        `INSERT INTO allowed_pubkeys (pubkey, name, source, updated_at) VALUES (?, NULL, 'env', ?)
         ON CONFLICT(pubkey) DO UPDATE SET updated_at = excluded.updated_at`
      ).bind(pk, now)
    ));
  }

  if (!sourceUrl) {
    return { ok: true, synced: 0, extra: extra.length, removed: 0, skipped: true };
  }

  let names: Map<string, string>;
  try {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
    const timer = controller ? setTimeout(() => controller.abort(), opts.timeoutMs ?? 10000) : undefined;
    let res: Response;
    try {
      res = await doFetch(sourceUrl, {
        headers: { Accept: 'application/json' },
        redirect: 'manual',
        signal: controller?.signal,
      } as RequestInit);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${sourceUrl}`);
    names = extractNip05Pubkeys(await res.json());
    if (names.size === 0) throw new Error('nostr.json contained no valid hex pubkeys');
  } catch (err: any) {
    return { ok: false, synced: 0, extra: extra.length, removed: 0, error: String(err?.message || err) };
  }

  const upserts = [...names.entries()].flatMap(([name, pk]) => {
    const handle = name.toLowerCase();
    const nip05Name = /^[a-z0-9._-]{1,64}$/.test(handle) ? handle : null;
    return [
      db.prepare(`UPDATE allowed_pubkeys SET nip05_name = NULL WHERE nip05_name = ? AND pubkey <> ?`).bind(nip05Name, pk),
      db.prepare(
        `INSERT INTO allowed_pubkeys (pubkey, name, source, updated_at, nip05_name) VALUES (?, ?, 'nip05', ?, ?)
         ON CONFLICT(pubkey) DO UPDATE SET
           name = excluded.name,
           source = CASE WHEN allowed_pubkeys.source = 'manual' THEN 'manual' ELSE 'nip05' END,
           nip05_name = excluded.nip05_name,
           updated_at = excluded.updated_at`
      ).bind(pk, name, now, nip05Name),
    ];
  });
  for (let i = 0; i < upserts.length; i += 50) {
    await db.batch(upserts.slice(i, i + 50));
  }

  // Prune nip05 rows that disappeared from nostr.json (only now that we have a good copy).
  const current = new Set(names.values());
  const existing = await db.prepare(`SELECT pubkey FROM allowed_pubkeys WHERE source = 'nip05'`).all<{ pubkey: string }>();
  const stale = existing.results.map(r => r.pubkey).filter(pk => !current.has(pk) && !extra.includes(pk));
  if (stale.length > 0) {
    await db.batch(stale.map(pk => db.prepare(`DELETE FROM allowed_pubkeys WHERE pubkey = ? AND source = 'nip05'`).bind(pk)));
  }

  return { ok: true, synced: names.size, extra: extra.length, removed: stale.length };
}

export async function loadAllowedPubkeys(db: D1Like): Promise<Set<string>> {
  const reader = d1Reader(db);
  const rows = await reader.prepare('SELECT pubkey FROM allowed_pubkeys').all<{ pubkey: string }>();
  return new Set(rows.results.map(r => r.pubkey));
}

/**
 * In-isolate cache of the D1 allowlist (default TTL 5 min).
 * If a refresh fails, the last good set keeps serving. With no good set yet, writes fail closed.
 * If the table is empty on first load (fresh deploy), it runs one sync before answering.
 */
export const ALLOWLIST_NEGATIVE_TTL_MS = 60_000;

export class AllowlistCache {
  private set: Set<string> | null = null;
  private loadedAt = 0;
  private inflight: Promise<void> | null = null;
  private negatives = new Map<string, number>();

  constructor(
    private readonly loader: () => Promise<Set<string>>,
    private readonly bootstrap: () => Promise<unknown>,
    private readonly ttlMs = 5 * 60 * 1000,
    private readonly now: () => number = () => Date.now(),
    private readonly negativeTtlMs = ALLOWLIST_NEGATIVE_TTL_MS,
  ) {}

  async has(pubkey: string): Promise<boolean> {
    await this.refreshIfStale();
    return this.set ? this.set.has(pubkey) : false;
  }

  isNegative(pubkey: string): boolean {
    const expires = this.negatives.get(pubkey);
    if (expires === undefined) return false;
    if (this.now() >= expires) {
      this.negatives.delete(pubkey);
      return false;
    }
    return true;
  }

  rememberNegative(pubkey: string): void {
    this.negatives.set(pubkey, this.now() + this.negativeTtlMs);
  }

  rememberPositive(pubkey: string): void {
    this.negatives.delete(pubkey);
    this.set?.add(pubkey);
  }

  invalidate(): void {
    this.loadedAt = 0;
    this.negatives.clear();
  }

  private async refreshIfStale(): Promise<void> {
    if (this.set && this.now() - this.loadedAt < this.ttlMs) return;
    if (!this.inflight) {
      this.inflight = (async () => {
        try {
          let next = await this.loader();
          if (next.size === 0) {
            try { await this.bootstrap(); } catch (e) { console.error('allowlist bootstrap sync failed:', e); }
            next = await this.loader();
          }
          if (next.size > 0 || !this.set) this.set = next;
          this.loadedAt = this.now();
          if (this.set) {
            for (const pk of this.negatives.keys()) {
              if (this.set.has(pk)) this.negatives.delete(pk);
            }
          }
        } catch (e) {
          console.error('allowlist load failed; keeping last good set:', e);
          if (this.set) this.loadedAt = this.now() - this.ttlMs + 30_000; // retry in ~30s
        } finally {
          this.inflight = null;
        }
      })();
    }
    await this.inflight;
  }
}

// ---------------------------------------------------------------------------
// Open-kind writes + per-IP limiter
// ---------------------------------------------------------------------------

/**
 * Kinds any pubkey may write without being on the allowlist:
 *   * 1059 gift wraps: signed by a fresh throwaway key per message (NIP-59).
 *   * 5 deletions: a non-allowlisted key only ever owns its own 1059s here, so its deletion
 *     can only remove its own wraps (NIP-09). Recipients delete via the NIP-59 rule below.
 * Both are throttled per client IP.
 */
export function isOpenWriteKind(kind: number): boolean {
  return kind === GIFT_WRAP_KIND || kind === DELETION_KIND;
}

export class FixedWindowLimiter {
  private windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs = 60_000,
    private readonly now: () => number = () => Date.now(),
    private readonly maxKeys = 10_000,
  ) {}

  allow(key: string): boolean {
    const t = this.now();
    const w = this.windows.get(key);
    if (!w || t - w.start >= this.windowMs) {
      if (this.windows.size >= this.maxKeys) this.sweep(t);
      this.windows.set(key, { start: t, count: 1 });
      return true;
    }
    if (w.count >= this.max) return false;
    w.count++;
    return true;
  }

  private sweep(t: number): void {
    for (const [k, w] of this.windows) {
      if (t - w.start >= this.windowMs) this.windows.delete(k);
    }
    if (this.windows.size >= this.maxKeys) this.windows.clear();
  }
}

// ---------------------------------------------------------------------------
// Gift-wrap read gate
// ---------------------------------------------------------------------------

function filterPValues(filter: NostrFilter): string[] {
  const v = filter['#p'];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
}

/** Returns a CLOSED reason if a filter asks for kind 1059 without a #p filter, else null. */
export function giftWrapFilterError(filters: NostrFilter[]): string | null {
  for (const f of filters) {
    if (Array.isArray(f?.kinds) && f.kinds.includes(GIFT_WRAP_KIND) && filterPValues(f).length === 0) {
      return 'restricted: kind 1059 (gift wrap) subscriptions require a #p filter';
    }
  }
  return null;
}

/**
 * Whether a kind-1059 event may be delivered to a subscription with these filters.
 * Non-1059 events always pass. A 1059 passes only if some filter carries a #p that matches
 * the wrap's p tag. With AUTH on, that #p must also be a pubkey the client authenticated as,
 * so only the recipient can read its wraps.
 */
export function giftWrapVisible(
  event: NostrEvent,
  filters: NostrFilter[],
  authRequired: boolean,
  authenticatedPubkeys: Set<string>,
): boolean {
  if (event.kind !== GIFT_WRAP_KIND) return true;
  const recipients = new Set(event.tags.filter(t => t[0] === 'p' && typeof t[1] === 'string').map(t => t[1]));
  for (const f of filters) {
    for (const p of filterPValues(f)) {
      if (!recipients.has(p)) continue;
      if (authRequired && !authenticatedPubkeys.has(p)) continue;
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// NIP-59 recipient deletion
// ---------------------------------------------------------------------------

/**
 * NIP-09: the author may delete. NIP-59: the p-tagged recipient of a gift wrap may also
 * delete it (Secure Courier deletes consumed wraps with its own key).
 */
export function canDeleteEvent(
  target: { pubkey: string; kind: number; tags: string | string[][] },
  deleterPubkey: string,
): boolean {
  if (target.pubkey === deleterPubkey) return true;
  if (target.kind !== GIFT_WRAP_KIND) return false;
  let tags: string[][] = [];
  try {
    tags = typeof target.tags === 'string' ? JSON.parse(target.tags) : target.tags;
  } catch {
    return false;
  }
  return Array.isArray(tags) && tags.some(t => Array.isArray(t) && t[0] === 'p' && t[1] === deleterPubkey);
}

// ---------------------------------------------------------------------------
// NIP-11
// ---------------------------------------------------------------------------

export function buildRelayInfo(base: RelayInfo, flags: RuntimeFlags): RelayInfo {
  const nips = new Set(base.supported_nips);
  if (!flags.authRequired) nips.delete(42);
  if (!flags.payToRelay) nips.delete(57);
  return {
    ...base,
    supported_nips: [...nips].sort((a, b) => a - b),
    limitation: {
      ...(base.limitation || {}),
      auth_required: flags.authRequired,
      payment_required: flags.payToRelay,
      restricted_writes: flags.writeAllowlist || flags.payToRelay,
    },
  };
}

/** Direct D1 lookup of one pubkey (used to re-check a cache miss after a NIP-86 vouch). */
export async function isPubkeyInAllowlistTable(db: D1Like, pubkey: string): Promise<boolean> {
  const reader = d1Reader(db);
  const rows = await reader.prepare('SELECT 1 AS ok FROM allowed_pubkeys WHERE pubkey = ? LIMIT 1').bind(pubkey).all();
  return rows.results.length > 0;
}
