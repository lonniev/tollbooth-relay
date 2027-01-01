import { describe, it, expect, vi } from 'vitest';
import {
  syncAllowlist, loadAllowedPubkeys, extractNip05Pubkeys, parsePubkeyList, AllowlistCache,
  resolveRuntimeFlags, parseFlag, FixedWindowLimiter, giftWrapFilterError, giftWrapVisible,
  canDeleteEvent, buildRelayInfo, isOpenWriteKind,
} from '../src/tollbooth';
import { relayInfo } from '../src/config';
import { makeD1, nostrJson, SEED_URL } from './helpers';

const A = 'a'.repeat(64), B = 'b'.repeat(64), C = 'c'.repeat(64), D = 'd'.repeat(64);

describe('nostr.json parsing', () => {
  it('keeps only valid hex pubkeys and lowercases them', () => {
    const m = extractNip05Pubkeys({ names: { alice: A, bob: B.toUpperCase(), bad: 'npub1xyz', short: 'abc' } });
    expect([...m.entries()]).toEqual([['alice', A], ['bob', B]]);
  });
  it('rejects documents without a names object', () => {
    expect(() => extractNip05Pubkeys({})).toThrow();
    expect(() => extractNip05Pubkeys([])).toThrow();
    expect(() => extractNip05Pubkeys({ names: [] })).toThrow();
  });
  it('parses env pubkey lists', () => {
    expect(parsePubkeyList(`${A}, ${B}\n${A} junk`)).toEqual([A, B]);
    expect(parsePubkeyList(undefined)).toEqual([]);
  });
});

describe('D1 allowlist sync', () => {
  it('fetches tollbooth-dpyc.org nostr.json by default and upserts every name', async () => {
    const db = makeD1();
    const fetchImpl = vi.fn(async () => nostrJson({ 'lonnie-patron': A, 'prime-curator': B }));
    const r = await syncAllowlist(db, { sourceUrl: SEED_URL, fetchImpl: fetchImpl as any });
    expect(fetchImpl).toHaveBeenCalledWith(SEED_URL, expect.anything());
    expect(r).toMatchObject({ ok: true, synced: 2, removed: 0 });
    expect(await loadAllowedPubkeys(db)).toEqual(new Set([A, B]));
  });

  it('adds env extras and keeps manual rows', async () => {
    const db = makeD1();
    await syncAllowlist(db, { sourceUrl: SEED_URL, fetchImpl: (async () => nostrJson({ a: A })) as any, extraPubkeys: [C] });
    db.raw.prepare("INSERT INTO allowed_pubkeys (pubkey, source, updated_at) VALUES (?, 'manual', 0)").run(D);
    const r = await syncAllowlist(db, { sourceUrl: SEED_URL, fetchImpl: (async () => nostrJson({ b: B })) as any, extraPubkeys: [C] });
    expect(r).toMatchObject({ ok: true, synced: 1, extra: 1, removed: 1 }); // A dropped out of nostr.json
    expect(await loadAllowedPubkeys(db)).toEqual(new Set([B, C, D]));
  });

  it.each([
    ['network error', async () => { throw new Error('ECONNRESET'); }],
    ['HTTP 503', async () => new Response('down', { status: 503 })],
    ['invalid JSON', async () => new Response('<html>', { status: 200 })],
    ['missing names', async () => new Response('{}', { status: 200 })],
    ['zero valid names', async () => nostrJson({ x: 'not-a-key' })],
  ])('never wipes the table on fetch failure: %s', async (_label, failing) => {
    const db = makeD1();
    await syncAllowlist(db, { sourceUrl: SEED_URL, fetchImpl: (async () => nostrJson({ a: A, b: B })) as any });
    const r = await syncAllowlist(db, { sourceUrl: SEED_URL, fetchImpl: failing as any });
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
    expect(await loadAllowedPubkeys(db)).toEqual(new Set([A, B]));
  });

  it('does not follow redirects (manual) when fetching', async () => {
    const db = makeD1();
    const fetchImpl = vi.fn(async (_u: string, init: any) => { expect(init.redirect).toBe('manual'); return new Response(null, { status: 301 }); });
    const r = await syncAllowlist(db, { sourceUrl: SEED_URL, fetchImpl: fetchImpl as any });
    expect(r.ok).toBe(false);
  });
});

describe('AllowlistCache', () => {
  it('bootstraps with a sync when the table is empty, then caches', async () => {
    const db = makeD1();
    const loader = vi.fn(async () => { try { return await loadAllowedPubkeys(db); } catch { return new Set<string>(); } });
    const boot = vi.fn(() => syncAllowlist(db, { sourceUrl: SEED_URL, fetchImpl: (async () => nostrJson({ a: A })) as any }));
    const cache = new AllowlistCache(loader, boot);
    expect(await cache.has(A)).toBe(true);
    expect(await cache.has(B)).toBe(false);
    expect(boot).toHaveBeenCalledTimes(1);
    expect(loader).toHaveBeenCalledTimes(2); // empty -> bootstrap -> reload; then cached
  });

  it('keeps serving the last good set when D1 reads fail', async () => {
    let t = 0;
    let fail = false;
    const cache = new AllowlistCache(async () => { if (fail) throw new Error('D1 down'); return new Set([A]); }, async () => {}, 1000, () => t);
    expect(await cache.has(A)).toBe(true);
    fail = true; t = 5000;
    expect(await cache.has(A)).toBe(true);
  });

  it('fails closed when nothing has ever loaded', async () => {
    const cache = new AllowlistCache(async () => { throw new Error('D1 down'); }, async () => {});
    expect(await cache.has(A)).toBe(false);
  });
});

describe('runtime flags', () => {
  it('defaults: AUTH off, pay-to-relay off, allowlist on, 600/min gift-wrap IP limit', () => {
    expect(resolveRuntimeFlags({})).toEqual({ authRequired: false, payToRelay: false, writeAllowlist: true, giftWrapIpLimitPerMin: 600 });
  });
  it('flipping ENABLE_AUTH is a one-line change', () => {
    expect(resolveRuntimeFlags({ ENABLE_AUTH: 'true' }).authRequired).toBe(true);
  });
  it('parses flag spellings', () => {
    expect(parseFlag('ON', false)).toBe(true);
    expect(parseFlag('0', true)).toBe(false);
    expect(parseFlag('maybe', true)).toBe(true);
  });
});

describe('FixedWindowLimiter', () => {
  it('limits per key per window', () => {
    let t = 0;
    const l = new FixedWindowLimiter(2, 60_000, () => t);
    expect([l.allow('1.1.1.1'), l.allow('1.1.1.1'), l.allow('1.1.1.1')]).toEqual([true, true, false]);
    expect(l.allow('2.2.2.2')).toBe(true);
    t = 60_000;
    expect(l.allow('1.1.1.1')).toBe(true);
  });
});

describe('gift-wrap read gate', () => {
  const wrap = { id: '1', pubkey: C, created_at: 1, kind: 1059, tags: [['p', A]], content: 'x', sig: 's' };
  const note = { ...wrap, kind: 1, tags: [] };
  it('requires #p when a filter asks for kind 1059', () => {
    expect(giftWrapFilterError([{ kinds: [1059] }])).toMatch(/#p/);
    expect(giftWrapFilterError([{ kinds: [1, 1059], '#p': [] }])).toMatch(/#p/);
    expect(giftWrapFilterError([{ kinds: [1059], '#p': [A] }])).toBeNull();
    expect(giftWrapFilterError([{ kinds: [1, 30023, 10002] }, { authors: [A] }])).toBeNull();
  });
  it('hides 1059s from broad queries and from other recipients', () => {
    expect(giftWrapVisible(wrap, [{}], false, new Set())).toBe(false);
    expect(giftWrapVisible(wrap, [{ ids: ['1'] }], false, new Set())).toBe(false);
    expect(giftWrapVisible(wrap, [{ '#p': [B] }], false, new Set())).toBe(false);
    expect(giftWrapVisible(wrap, [{ '#p': [A] }], false, new Set())).toBe(true);
    expect(giftWrapVisible(note, [{}], false, new Set())).toBe(true);
  });
  it('with AUTH on, only the authenticated recipient may read', () => {
    expect(giftWrapVisible(wrap, [{ '#p': [A] }], true, new Set())).toBe(false);
    expect(giftWrapVisible(wrap, [{ '#p': [A] }], true, new Set([A]))).toBe(true);
  });
});

describe('deletion rules', () => {
  it('author may delete; the p-tagged recipient may delete a gift wrap (NIP-59)', () => {
    expect(canDeleteEvent({ pubkey: A, kind: 1, tags: '[]' }, A)).toBe(true);
    expect(canDeleteEvent({ pubkey: A, kind: 1, tags: JSON.stringify([['p', B]]) }, B)).toBe(false);
    expect(canDeleteEvent({ pubkey: C, kind: 1059, tags: JSON.stringify([['p', B]]) }, B)).toBe(true);
    expect(canDeleteEvent({ pubkey: C, kind: 1059, tags: JSON.stringify([['p', B]]) }, D)).toBe(false);
    expect(canDeleteEvent({ pubkey: C, kind: 1059, tags: 'not json' }, B)).toBe(false);
  });
  it('open write kinds are exactly 1059 and 5', () => {
    expect([5, 1059, 1, 4, 14, 30023, 10002, 24101].map(isOpenWriteKind)).toEqual([true, true, false, false, false, false, false, false]);
  });
});

describe('NIP-11', () => {
  it('is branded and reflects AUTH-off / pay-off at runtime', () => {
    const info = buildRelayInfo(relayInfo, resolveRuntimeFlags({}));
    expect(info.name).toBe('Tollbooth DPYC Relay');
    expect(info.contact).toBe('lonnie-patron@tollbooth-dpyc.org');
    expect(info.supported_nips).not.toContain(42);
    expect(info.supported_nips).not.toContain(57);
    expect(info.supported_nips).toEqual(expect.arrayContaining([1, 9, 11, 17, 33, 40, 59]));
    expect(info.limitation).toMatchObject({ auth_required: false, payment_required: false, restricted_writes: true });
    expect(buildRelayInfo(relayInfo, resolveRuntimeFlags({ ENABLE_AUTH: 'true' })).supported_nips).toContain(42);
  });
});
