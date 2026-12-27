// Test helpers: a D1 adapter over node:sqlite, signed events, and a fake DO harness.
import { DatabaseSync } from 'node:sqlite';
import { schnorr } from '@noble/curves/secp256k1.js';
import { createHash } from 'node:crypto';

const bytesToHex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const sha256 = (b: Uint8Array) => new Uint8Array(createHash('sha256').update(b).digest());

export interface SqlLogEntry {
  sql: string;
  params: unknown[];
}

export function makeD1() {
  const db = new DatabaseSync(':memory:');
  let failNext = 0;
  let bookmarkSeq = 0;
  const sqlLog: SqlLogEntry[] = [];
  const sessions: string[] = [];

  const bumpBookmark = () => {
    bookmarkSeq += 1;
    return `bm-${bookmarkSeq}`;
  };

  const exec = (sql: string, params: unknown[]) => {
    if (failNext > 0) {
      failNext--;
      throw new Error('D1 unavailable');
    }
    sqlLog.push({ sql, params });
    return db.prepare(sql);
  };

  const stmt = (sql: string, params: unknown[] = []): any => ({
    bind: (...values: unknown[]) => stmt(sql, values),
    run: async () => {
      const result = exec(sql, params).run(...(params as any[]));
      bumpBookmark();
      return { success: true, meta: { changes: Number(result.changes ?? 0) }, results: [] };
    },
    all: async () => {
      const results = exec(sql, params).all(...(params as any[]));
      bumpBookmark();
      return { success: true, results, meta: { changes: 0 } };
    },
    first: async () => {
      const row = exec(sql, params).get(...(params as any[])) ?? null;
      bumpBookmark();
      return row;
    },
  });

  const d1: any = {
    prepare: (sql: string) => stmt(sql),
    batch: async (stmts: any[]) => {
      const out = [];
      for (const s of stmts) {
        // D1 batch returns `{ success, results, meta }` per statement. SELECT needs `.all()`.
        try {
          const selected = await s.all();
          out.push(selected);
        } catch {
          out.push(await s.run());
        }
      }
      return out;
    },
    withSession: (constraint?: string) => {
      sessions.push(constraint ?? 'first-unconstrained');
      return d1;
    },
    getBookmark: () => (bookmarkSeq === 0 ? null : `bm-${bookmarkSeq}`),
    raw: db,
    sqlLog,
    sessions,
    failNextCalls: (n: number) => { failNext = n; },
    resetLog: () => { sqlLog.length = 0; sessions.length = 0; },
  };
  return d1;
}

/** Minimal events schema used by processEvent / queryEvents tests. */
export function initEventSchema(db: { raw: DatabaseSync }) {
  db.raw.exec(`
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      pubkey TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      kind INTEGER NOT NULL,
      tags TEXT NOT NULL,
      content TEXT NOT NULL,
      sig TEXT NOT NULL,
      created_timestamp INTEGER DEFAULT (strftime('%s', 'now')),
      tag_p TEXT, tag_e TEXT, tag_a TEXT, tag_t TEXT, tag_d TEXT, tag_r TEXT,
      tag_L TEXT, tag_s TEXT, tag_u TEXT,
      reply_to_event_id TEXT, root_event_id TEXT, content_preview TEXT
    );
    CREATE TABLE IF NOT EXISTS tags (
      event_id TEXT NOT NULL,
      tag_name TEXT NOT NULL,
      tag_value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS event_tags_cache_multi (
      event_id TEXT NOT NULL,
      pubkey TEXT NOT NULL,
      kind INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      tag_type TEXT NOT NULL,
      tag_value TEXT NOT NULL,
      PRIMARY KEY (event_id, tag_type, tag_value)
    );
    CREATE TABLE IF NOT EXISTS content_hashes (
      hash TEXT PRIMARY KEY,
      event_id TEXT NOT NULL,
      pubkey TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cache_multi_type_value_time ON event_tags_cache_multi(tag_type, tag_value, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_cache_multi_kind_type_value ON event_tags_cache_multi(kind, tag_type, tag_value, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_events_created_at ON events(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_events_kind_created_at ON events(kind, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_events_pubkey_created_at ON events(pubkey, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_events_pubkey_kind_created_at ON events(pubkey, kind, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_events_kind_pubkey_created_at ON events(kind, pubkey, created_at DESC);
  `);
}

export function keypair() {
  const sk = schnorr.utils.randomPrivateKey();
  return { sk, pk: bytesToHex(schnorr.getPublicKey(sk)) };
}

export function signEvent(sk: Uint8Array, kind: number, tags: string[][] = [], content = 'hi', created_at = Math.floor(Date.now() / 1000)) {
  const pubkey = bytesToHex(schnorr.getPublicKey(sk));
  const serialized = JSON.stringify([0, pubkey, created_at, kind, tags, content]);
  const id = bytesToHex(sha256(new TextEncoder().encode(serialized)));
  const sig = bytesToHex(schnorr.sign(id, sk));
  return { id, pubkey, created_at, kind, tags, content, sig };
}

export function fakeSocket() {
  const sent: any[] = [];
  let attachment: any = null;
  return {
    sent,
    send: (m: string) => sent.push(JSON.parse(m)),
    close: () => {},
    serializeAttachment: (v: any) => { attachment = v; },
    deserializeAttachment: () => attachment,
  } as any;
}

export function fakeState() {
  const store = new Map<string, any>();
  const pending: Promise<unknown>[] = [];
  const puts: Array<{ key: string; value: any }> = [];
  const state: any = {
    storage: {
      get: async (k: string) => store.get(k),
      put: async (k: string, v: any) => { store.set(k, v); puts.push({ key: k, value: v }); },
      delete: async (k: string | string[]) => {
        if (Array.isArray(k)) { let n = 0; for (const key of k) if (store.delete(key)) n++; return n; }
        return store.delete(k);
      },
      list: async () => new Map(store),
      setAlarm: async () => {}, getAlarm: async () => null, deleteAlarm: async () => {},
    },
    blockConcurrencyWhile: async (fn: any) => fn(),
    acceptWebSocket: () => {},
    getWebSockets: () => [],
    waitUntil: (p: Promise<unknown>) => { pending.push(Promise.resolve(p)); },
    flushWaitUntil: async () => { await Promise.all(pending.splice(0)); },
    pending,
    puts,
    store,
  };
  return state;
}

export function fakeNamespace(opts: { delayMs?: number; onFetch?: (req: Request) => void } = {}) {
  const fetches: Request[] = [];
  return {
    fetches,
    idFromName: (n: string) => ({ toString: () => n }),
    get: () => ({
      fetch: async (req: Request) => {
        fetches.push(req);
        opts.onFetch?.(req);
        if (opts.delayMs) await new Promise(r => setTimeout(r, opts.delayMs));
        return new Response('ok');
      },
    }),
  } as any;
}

/** In-memory Cache API stand-in. Keys on method + URL so GET/HEAD share an entry. */
export function installCacheStub() {
  const store = new Map<string, Response>();
  const keyOf = (req: Request | string) => {
    const r = typeof req === 'string' ? new Request(req) : req;
    const url = new URL(r.url);
    return `${url.origin}${url.pathname}${url.search}`;
  };
  const cache = {
    store,
    match: async (req: Request | string) => {
      const hit = store.get(keyOf(req));
      return hit ? hit.clone() : undefined;
    },
    put: async (req: Request | string, res: Response) => {
      store.set(keyOf(req), res.clone());
    },
    delete: async (req: Request | string) => store.delete(keyOf(req)),
  };
  (globalThis as any).caches = { default: cache };
  return cache;
}

export function nostrJson(names: Record<string, string>) {
  return new Response(JSON.stringify({ names }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

/** External nostr.json the tests import operator keys from (production leaves NIP05_SOURCE_URL empty). */
export const SEED_URL = 'https://seed.example/nostr.json';
