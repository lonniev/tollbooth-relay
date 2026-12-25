import { describe, it, expect, vi } from 'vitest';
import { syncAllowlist } from '../src/tollbooth';
import { makeD1, fakeNamespace, installCacheStub, nostrJson, SEED_URL } from './helpers';

const A = 'a'.repeat(64), B = 'b'.repeat(64);

async function makeRelay(vars: Record<string, string> = {}) {
  installCacheStub();
  const db = makeD1();
  await syncAllowlist(db, { sourceUrl: SEED_URL, fetchImpl: (async () => nostrJson({ a: A, b: B })) as any });
  const env: any = { RELAY_DATABASE: db, RELAY_WEBSOCKET: fakeNamespace(), ...vars };
  return { env, db };
}

describe('worker: NIP-11 + pay-to-relay off', () => {
  it('serves a NIP-11 doc with no payment fields and hides payment endpoints', async () => {
    const { env } = await makeRelay();
    const mod: any = await vi.importActual('../src/relay-worker');
    const ctx: any = { waitUntil: () => {} };
    const res = await mod.default.fetch(new Request('https://relay.tollbooth-dpyc.org/', { headers: { Accept: 'application/nostr+json' } }), env, ctx);
    const info = await res.json();
    expect(info.name).toBe('Tollbooth DPYC Relay');
    expect(info.payments_url).toBeUndefined();
    expect(info.fees).toBeUndefined();
    expect(info.limitation.payment_required).toBe(false);
    expect(info.limitation.auth_required).toBe(false);
    const pay = await mod.default.fetch(new Request('https://relay.tollbooth-dpyc.org/api/check-payment?npub=x'), env, ctx);
    expect(pay.status).toBe(400);
  });
});

describe('admin + cron sync', () => {
  it('admin endpoint is hidden without ADMIN_TOKEN and works with it', async () => {
    const { env } = await makeRelay();
    const mod: any = await vi.importActual('../src/relay-worker');
    const ctx: any = { waitUntil: () => {} };
    const url = 'https://relay.tollbooth-dpyc.org/admin/sync-allowlist';
    expect((await mod.default.fetch(new Request(url, { method: 'POST' }), env, ctx)).status).toBe(404);
    env.ADMIN_TOKEN = 'secret-for-test';
    env.NIP05_SOURCE_URL = SEED_URL;
    expect((await mod.default.fetch(new Request(url, { method: 'POST', headers: { Authorization: 'Bearer wrong' } }), env, ctx)).status).toBe(404);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => nostrJson({ x: 'e'.repeat(64) })) as any;
    try {
      const res = await mod.default.fetch(new Request(url, { method: 'POST', headers: { Authorization: 'Bearer secret-for-test' } }), env, ctx);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, synced: 1 });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('with NIP05_SOURCE_URL empty (production) no cron or admin call fetches anything', async () => {
    const { env, db } = await makeRelay({ ADMIN_TOKEN: 'secret-for-test' });
    const mod: any = await vi.importActual('../src/relay-worker');
    const realFetch = globalThis.fetch;
    const spy = vi.fn(async () => nostrJson({}));
    globalThis.fetch = spy as any;
    try {
      await mod.default.scheduled({ cron: '0 0 * * *' }, env, { waitUntil: () => {} });
      const res = await mod.default.fetch(new Request('https://relay.tollbooth-dpyc.org/admin/sync-allowlist', { method: 'POST', headers: { Authorization: 'Bearer secret-for-test' } }), env, { waitUntil: () => {} });
      expect(await res.json()).toMatchObject({ ok: true, skipped: true });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(spy).not.toHaveBeenCalled();
    expect(db.raw.prepare('SELECT COUNT(*) AS n FROM allowed_pubkeys').get().n).toBe(2);
  });

  it('the 15-minute cron only syncs (no maintenance), and a failed fetch keeps rows', async () => {
    const { env, db } = await makeRelay({ NIP05_SOURCE_URL: SEED_URL });
    const mod: any = await vi.importActual('../src/relay-worker');
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error('offline'); }) as any;
    const prepare = vi.spyOn(db, 'prepare');
    try {
      await mod.default.scheduled({ cron: '*/15 * * * *' }, env, { waitUntil: () => {} });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(prepare.mock.calls.some(([sql]: any) => /PRAGMA optimize|ANALYZE/.test(sql))).toBe(false);
    const rows = db.raw.prepare('SELECT COUNT(*) AS n FROM allowed_pubkeys').get();
    expect(rows.n).toBe(2);
  });
});
