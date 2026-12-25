// Test helpers: a D1 adapter over node:sqlite, signed events, and a fake DO harness.
import { DatabaseSync } from 'node:sqlite';
import { schnorr } from '@noble/curves/secp256k1.js';
import { createHash } from 'node:crypto';

const bytesToHex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const sha256 = (b: Uint8Array) => new Uint8Array(createHash('sha256').update(b).digest());

export function makeD1() {
  const db = new DatabaseSync(':memory:');
  let failNext = 0;
  const stmt = (sql: string, params: unknown[] = []): any => ({
    bind: (...values: unknown[]) => stmt(sql, values),
    run: async () => { if (failNext > 0) { failNext--; throw new Error('D1 unavailable'); } db.prepare(sql).run(...(params as any[])); return { success: true }; },
    all: async () => { if (failNext > 0) { failNext--; throw new Error('D1 unavailable'); } return { results: db.prepare(sql).all(...(params as any[])) }; },
    first: async () => (db.prepare(sql).get(...(params as any[])) ?? null),
  });
  const d1: any = {
    prepare: (sql: string) => stmt(sql),
    batch: async (stmts: any[]) => { const out = []; for (const s of stmts) out.push(await s.run()); return out; },
    withSession: () => d1,
    getBookmark: () => null,
    raw: db,
    failNextCalls: (n: number) => { failNext = n; },
  };
  return d1;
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
  return { sent, send: (m: string) => sent.push(JSON.parse(m)), close: () => {}, serializeAttachment: () => {}, deserializeAttachment: () => null } as any;
}

export function fakeState() {
  const store = new Map<string, any>();
  return {
    storage: {
      get: async (k: string) => store.get(k),
      put: async (k: string, v: any) => { store.set(k, v); },
      delete: async (k: string) => store.delete(k),
      setAlarm: async () => {}, getAlarm: async () => null, deleteAlarm: async () => {},
    },
    blockConcurrencyWhile: async (fn: any) => fn(),
    acceptWebSocket: () => {},
    getWebSockets: () => [],
  } as any;
}

export function fakeNamespace() {
  return { idFromName: (n: string) => ({ toString: () => n }), get: () => ({ fetch: async () => new Response('ok') }) } as any;
}

export function installCacheStub() {
  (globalThis as any).caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => true } };
}

export function nostrJson(names: Record<string, string>) {
  return new Response(JSON.stringify({ names }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

/** External nostr.json the tests import operator keys from (production leaves NIP05_SOURCE_URL empty). */
export const SEED_URL = 'https://seed.example/nostr.json';
