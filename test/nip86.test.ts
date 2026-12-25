import { describe, it, expect, vi } from 'vitest';
import { schnorr } from '@noble/curves/secp256k1.js';
import { createHash } from 'node:crypto';
import { syncAllowlist, loadAllowedPubkeys } from '../src/tollbooth';
import { verifyNip98, normalizeAuthUrl } from '../src/nip86';
import { makeD1, keypair, nostrJson, fakeNamespace, installCacheStub, SEED_URL } from './helpers';

const RELAY = 'https://relay.tollbooth-dpyc.org/';
const sha256hex = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

type KP = { sk: Uint8Array; pk: string };

function nip98(kp: KP, body: string, opts: { url?: string; method?: string; created_at?: number; tags?: string[][]; kind?: number; tamperId?: boolean; badSig?: boolean } = {}) {
  const tags = opts.tags ?? [['u', opts.url ?? RELAY], ['method', opts.method ?? 'POST'], ['payload', sha256hex(body)]];
  const created_at = opts.created_at ?? Math.floor(Date.now() / 1000);
  const kind = opts.kind ?? 27235;
  let id = sha256hex(JSON.stringify([0, kp.pk, created_at, kind, tags, '']));
  if (opts.tamperId) id = (id[0] === 'a' ? 'b' : 'a') + id.slice(1);
  let sig = hex(schnorr.sign(id, kp.sk));
  if (opts.badSig) sig = (sig[0] === 'a' ? 'b' : 'a') + sig.slice(1);
  const event = { id, pubkey: kp.pk, created_at, kind, tags, content: '', sig };
  return 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64');
}

function rpc(body: object, auth: string | null, extra: Record<string, string> = {}) {
  const text = JSON.stringify(body);
  const headers: Record<string, string> = { Accept: 'application/nostr+json+rpc', 'Content-Type': 'application/nostr+json+rpc', ...extra };
  if (auth) headers.Authorization = auth;
  return new Request(RELAY, { method: 'POST', headers, body: text });
}

const service = keypair();
const patron = keypair();
const agent = keypair();
const trader = keypair();
const outsider = keypair();

async function setup() {
  installCacheStub();
  const db = makeD1();
  await syncAllowlist(db, { sourceUrl: SEED_URL,
    fetchImpl: (async () => nostrJson({ excalibur: service.pk, 'lonnie-patron': patron.pk, 'lonnie-agent': agent.pk })) as any,
  });
  const mod: any = await vi.importActual('../src/relay-worker');
  const env: any = { RELAY_DATABASE: db, RELAY_WEBSOCKET: fakeNamespace() };
  const call = async (kp: KP, body: object, opts: Parameters<typeof nip98>[2] = {}, rawBody?: string) => {
    const text = rawBody ?? JSON.stringify(body);
    const auth = nip98(kp, text, opts);
    const res = await mod.default.fetch(new Request(opts.url && opts.url.startsWith('https://relay.tollbooth') ? opts.url : RELAY, {
      method: 'POST', headers: { Accept: 'application/nostr+json+rpc', Authorization: auth }, body: text,
    }), env, { waitUntil: () => {} });
    return { status: res.status, body: await res.json().catch(() => null), type: res.headers.get('Content-Type') };
  };
  const rows = () => db.raw.prepare('SELECT pubkey, name, source FROM allowed_pubkeys ORDER BY pubkey').all() as any[];
  return { db, env, mod, call, rows };
}

describe('NIP-98 verification', () => {
  const body = JSON.stringify({ method: 'supportedmethods', params: [] });
  const req = (auth: string | null, b = body, url = RELAY) => {
    const h: Record<string, string> = { Accept: 'application/nostr+json+rpc' };
    if (auth) h.Authorization = auth;
    return { request: new Request(url, { method: 'POST', headers: h, body: b }), bytes: new TextEncoder().encode(b) };
  };

  it('accepts a valid signed request', async () => {
    const { request, bytes } = req(nip98(service, body));
    expect((await verifyNip98(request, bytes)).ok).toBe(true);
  });
  it('accepts u without trailing slash and uppercase method', async () => {
    const { request, bytes } = req(nip98(service, body, { url: 'https://relay.tollbooth-dpyc.org', method: 'post' }));
    expect((await verifyNip98(request, bytes)).ok).toBe(true);
    expect(normalizeAuthUrl('https://relay.tollbooth-dpyc.org')).toBe(normalizeAuthUrl(RELAY));
  });
  it.each([
    ['missing header', () => null],
    ['bad signature', () => nip98(service, body, { badSig: true })],
    ['tampered id', () => nip98(service, body, { tamperId: true })],
    ['wrong kind', () => nip98(service, body, { kind: 1 })],
    ['expired (past)', () => nip98(service, body, { created_at: Math.floor(Date.now() / 1000) - 120 })],
    ['expired (future)', () => nip98(service, body, { created_at: Math.floor(Date.now() / 1000) + 120 })],
    ['wrong host', () => nip98(service, body, { url: 'https://evil.example/' })],
    ['wrong path', () => nip98(service, body, { url: 'https://relay.tollbooth-dpyc.org/admin' })],
    ['wrong scheme', () => nip98(service, body, { url: 'http://relay.tollbooth-dpyc.org/' })],
    ['wrong method', () => nip98(service, body, { method: 'GET' })],
    ['missing payload', () => nip98(service, body, { tags: [['u', RELAY], ['method', 'POST']] })],
    ['wrong payload hash', () => nip98(service, JSON.stringify({ method: 'banpubkey' }))],
    ['garbage base64', () => 'Nostr !!!not-base64'],
  ])('rejects %s', async (_label, make) => {
    const { request, bytes } = req(make());
    const r = await verifyNip98(request, bytes);
    expect(r.ok).toBe(false);
  });
  it('rejects a body that differs from the signed payload', async () => {
    const { request, bytes } = req(nip98(service, body), body + ' ');
    expect((await verifyNip98(request, bytes)).ok).toBe(false);
  });
});

describe('NIP-86 authorization', () => {
  it('lets a source=nip05 key call supportedmethods', async () => {
    const { call } = await setup();
    const r = await call(service, { method: 'supportedmethods', params: [] });
    expect(r.status).toBe(200);
    expect(r.type).toBe('application/nostr+json+rpc');
    expect(r.body.result).toEqual(['supportedmethods', 'allowpubkey', 'banpubkey', 'listallowedpubkeys', 'setnip05']);
  });

  it.each([
    ['a service-style name', () => service],
    ['a -patron name', () => patron],
    ['a -agent name', () => agent],
  ])('authorizes any source=nip05 entry regardless of name: %s', async (_l, kp) => {
    const { call } = await setup();
    const r = await call(kp(), { method: 'supportedmethods', params: [] });
    expect(r.status).toBe(200);
    expect(r.body.result).toContain('allowpubkey');
  });

  it('authorizes a source=nip05 entry with no name at all', async () => {
    const { call, db } = await setup();
    db.raw.prepare("UPDATE allowed_pubkeys SET name = NULL WHERE pubkey = ?").run(patron.pk);
    expect((await call(patron, { method: 'supportedmethods', params: [] })).status).toBe(200);
  });

  it('rejects an unknown key with 403', async () => {
    const { call } = await setup();
    expect((await call(outsider, { method: 'supportedmethods', params: [] })).status).toBe(403);
  });

  it('rejects a vouched (source=nip86) pubkey with 403', async () => {
    const { call } = await setup();
    const mary = keypair();
    expect((await call(service, { method: 'allowpubkey', params: [mary.pk, 'excalibur-agent:mary'] })).body).toEqual({ result: true });
    expect((await call(mary, { method: 'supportedmethods', params: [] })).status).toBe(403);
    expect((await call(mary, { method: 'allowpubkey', params: [outsider.pk] })).status).toBe(403);
  });

  it.each(['manual', 'env'])('rejects a %s row (not source=nip05) with 403', async (source) => {
    const { call, db } = await setup();
    db.raw.prepare("INSERT INTO allowed_pubkeys (pubkey, name, source, updated_at) VALUES (?, 'excalibur', ?, 0)").run(trader.pk, source);
    expect((await call(trader, { method: 'supportedmethods', params: [] })).status).toBe(403);
  });

  it('returns 401 for an unsigned or badly signed call', async () => {
    const { env, mod } = await setup();
    const res = await mod.default.fetch(rpc({ method: 'supportedmethods' }, null), env, { waitUntil: () => {} });
    expect(res.status).toBe(401);
    const bad = await mod.default.fetch(rpc({ method: 'supportedmethods' }, nip98(service, '{}', { badSig: true })), env, { waitUntil: () => {} });
    expect(bad.status).toBe(401);
  });
});

describe('NIP-86 methods', () => {
  it('allowpubkey inserts a source=nip86 row with the reason', async () => {
    const { call, rows } = await setup();
    const mary = keypair();
    const r = await call(service, { method: 'allowpubkey', params: [mary.pk, 'excalibur-agent:npub1mary00'] });
    expect(r.body).toEqual({ result: true });
    expect(rows().find(x => x.pubkey === mary.pk)).toMatchObject({ source: 'nip86', name: 'excalibur-agent:npub1mary00' });
  });

  it('allowpubkey without a reason labels the voucher', async () => {
    const { call, rows } = await setup();
    const mary = keypair();
    await call(service, { method: 'allowpubkey', params: [mary.pk] });
    expect(rows().find(x => x.pubkey === mary.pk)).toMatchObject({ source: 'nip86', name: 'vouched-by:excalibur' });
  });

  it('allowpubkey never downgrades a nostr.json (nip05) row', async () => {
    const { call, rows } = await setup();
    expect((await call(service, { method: 'allowpubkey', params: [patron.pk, 'whatever'] })).body).toEqual({ result: true });
    expect(rows().find(x => x.pubkey === patron.pk)).toMatchObject({ source: 'nip05', name: 'lonnie-patron' });
  });

  it.each([['A'.repeat(64)], ['abc'], [42], [undefined]])('allowpubkey rejects invalid pubkey %s', async (bad) => {
    const { call } = await setup();
    const r = await call(service, { method: 'allowpubkey', params: [bad] });
    expect(r.body.error).toMatch(/lowercase hex/);
  });

  it('banpubkey removes only nip86 rows and refuses nip05 rows', async () => {
    const { call, rows } = await setup();
    const mary = keypair();
    await call(service, { method: 'allowpubkey', params: [mary.pk] });
    expect((await call(service, { method: 'banpubkey', params: [mary.pk, 'rotated'] })).body).toEqual({ result: true });
    expect(rows().some(x => x.pubkey === mary.pk)).toBe(false);
    const refused = await call(service, { method: 'banpubkey', params: [service.pk] });
    expect(refused.body.error).toMatch(/nip05/);
    expect(rows().some(x => x.pubkey === service.pk)).toBe(true);
    expect((await call(service, { method: 'banpubkey', params: [outsider.pk] })).body).toEqual({ result: true });
  });

  it('listallowedpubkeys returns pubkey + reason', async () => {
    const { call } = await setup();
    const mary = keypair();
    await call(service, { method: 'allowpubkey', params: [mary.pk, 'excalibur-agent:mary'] });
    const r = await call(service, { method: 'listallowedpubkeys', params: [] });
    expect(r.body.result).toEqual(expect.arrayContaining([
      { pubkey: service.pk, reason: 'excalibur' },
      { pubkey: mary.pk, reason: 'excalibur-agent:mary' },
    ]));
  });

  it('unknown methods return an error, and echoes JSON-RPC id', async () => {
    const { call } = await setup();
    const r = await call(service, { method: 'banevent', params: [], id: 7 });
    expect(r.body).toMatchObject({ id: 7 });
    expect(r.body.error).toMatch(/unsupported/);
  });

  it('answers CORS preflight and leaves normal GET / alone', async () => {
    const { env, mod } = await setup();
    const pre = await mod.default.fetch(new Request(RELAY, { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'POST' } }), env, { waitUntil: () => {} });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('Access-Control-Allow-Headers')).toMatch(/Authorization/);
    const info = await mod.default.fetch(new Request(RELAY, { headers: { Accept: 'application/nostr+json' } }), env, { waitUntil: () => {} });
    expect((await info.json()).supported_nips).toContain(86);
  });
});

describe('cron sync vs NIP-86 rows', () => {
  it('the nostr.json sync never prunes source=nip86 rows', async () => {
    const db = makeD1();
    await syncAllowlist(db, { sourceUrl: SEED_URL, fetchImpl: (async () => nostrJson({ excalibur: service.pk, a: 'a'.repeat(64) })) as any });
    const mary = keypair();
    db.raw.prepare("INSERT INTO allowed_pubkeys (pubkey, name, source, updated_at) VALUES (?, 'excalibur-agent:mary', 'nip86', 1)").run(mary.pk);
    const r = await syncAllowlist(db, { sourceUrl: SEED_URL, fetchImpl: (async () => nostrJson({ excalibur: service.pk })) as any });
    expect(r).toMatchObject({ ok: true, removed: 1 });
    const set = await loadAllowedPubkeys(db);
    expect(set.has(mary.pk)).toBe(true);
    expect(set.has('a'.repeat(64))).toBe(false);
  });

  it('a vouched pubkey later added to nostr.json is promoted to nip05, not duplicated', async () => {
    const db = makeD1();
    const mary = keypair();
    await syncAllowlist(db, { sourceUrl: SEED_URL, fetchImpl: (async () => nostrJson({ excalibur: service.pk })) as any });
    db.raw.prepare("INSERT INTO allowed_pubkeys (pubkey, name, source, updated_at) VALUES (?, 'vouch', 'nip86', 1)").run(mary.pk);
    await syncAllowlist(db, { sourceUrl: SEED_URL, fetchImpl: (async () => nostrJson({ 'mary-agent': mary.pk })) as any });
    const row = db.raw.prepare('SELECT source, name FROM allowed_pubkeys WHERE pubkey = ?').get(mary.pk) as any;
    expect(row).toMatchObject({ source: 'nip05', name: 'mary-agent' });
  });
});
