import { describe, it, expect, vi } from 'vitest';
import { schnorr } from '@noble/curves/secp256k1.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { syncAllowlist, ensureAllowlistTable } from '../src/tollbooth';
import { normalizeLocalPart, nip05Relays, DEFAULT_NIP05_RELAYS } from '../src/nip05';
import { makeD1, keypair, nostrJson, fakeNamespace, installCacheStub, SEED_URL } from './helpers';

const RELAY = 'https://relay.tollbooth-dpyc.org/';
const APEX = 'https://tollbooth-dpyc.org';
const sha256hex = (b: string) => createHash('sha256').update(b).digest('hex');
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
type KP = { sk: Uint8Array; pk: string };

function nip98(kp: KP, body: string) {
  const tags = [['u', RELAY], ['method', 'POST'], ['payload', sha256hex(body)]];
  const created_at = Math.floor(Date.now() / 1000);
  const id = sha256hex(JSON.stringify([0, kp.pk, created_at, 27235, tags, '']));
  const event = { id, pubkey: kp.pk, created_at, kind: 27235, tags, content: '', sig: hex(schnorr.sign(id, kp.sk)) };
  return 'Nostr ' + Buffer.from(JSON.stringify(event)).toString('base64');
}

const service = keypair();
const patron = keypair();
const agent = keypair();
const other = keypair();

async function setup(vars: Record<string, string> = {}) {
  installCacheStub();
  const db = makeD1();
  await syncAllowlist(db, {
    sourceUrl: SEED_URL,
    fetchImpl: (async () => nostrJson({ excalibur: service.pk, 'Lonnie-Patron': patron.pk })) as any,
  });
  const mod: any = await vi.importActual('../src/relay-worker');
  const env: any = { RELAY_DATABASE: db, RELAY_WEBSOCKET: fakeNamespace(), ...vars };
  const ctx: any = { waitUntil: () => {} };
  const fetch = (url: string, init?: RequestInit) => mod.default.fetch(new Request(url, init), env, ctx) as Promise<Response>;
  const call = async (kp: KP, method: string, params: unknown[]) => {
    const text = JSON.stringify({ method, params });
    const res = await fetch(RELAY, { method: 'POST', headers: { Accept: 'application/nostr+json+rpc', Authorization: nip98(kp, text) }, body: text });
    return { status: res.status, body: await res.json() as any };
  };
  const doc = async (host = APEX, query = '') => {
    const res = await fetch(host + '/.well-known/nostr.json' + query);
    return { res, body: await res.json() as any };
  };
  return { db, env, fetch, call, doc };
}

describe('NIP-05 document served from D1', () => {
  it('serves every name, sorted, with the relay list and the old Worker headers', async () => {
    const { doc } = await setup();
    const { res, body } = await doc();
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(res.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60, s-maxage=60');
    expect(Object.keys(body.names)).toEqual(['excalibur', 'lonnie-patron']);
    expect(body.names['lonnie-patron']).toBe(patron.pk);
    expect(body.relays[service.pk]).toEqual(DEFAULT_NIP05_RELAYS);
    expect(body.relays[service.pk][0]).toBe('wss://relay.tollbooth-dpyc.org');
  });

  it('filters by ?name= case-insensitively and returns empty maps for an unknown name', async () => {
    const { doc } = await setup();
    const one = await doc(APEX, '?name=LONNIE-PATRON');
    expect(one.body).toEqual({ names: { 'lonnie-patron': patron.pk }, relays: { [patron.pk]: DEFAULT_NIP05_RELAYS } });
    expect((await doc(APEX, '?name=nobody')).body).toEqual({ names: {}, relays: {} });
    expect((await doc(APEX, '?name=_')).body).toEqual({ names: {}, relays: {} });
    expect((await doc(APEX, '?name=bad%20name')).body).toEqual({ names: {}, relays: {} });
  });

  it('is served on the relay host too, and honours NIP05_RELAYS', async () => {
    const { doc } = await setup({ NIP05_RELAYS: 'wss://a.example, wss://b.example' });
    const { body } = await doc('https://relay.tollbooth-dpyc.org');
    expect(body.relays[service.pk]).toEqual(['wss://a.example', 'wss://b.example']);
  });

  it('handles HEAD, OPTIONS, trailing slash and other methods like the old Worker', async () => {
    const { fetch } = await setup();
    const head = await fetch(APEX + '/.well-known/nostr.json', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    const opt = await fetch(APEX + '/.well-known/nostr.json', { method: 'OPTIONS' });
    expect(opt.status).toBe(204);
    expect(opt.headers.get('Access-Control-Allow-Methods')).toBe('GET, HEAD, OPTIONS');
    expect((await fetch(APEX + '/.well-known/nostr.json/')).status).toBe(200);
    expect((await fetch(APEX + '/.well-known/nostr.json', { method: 'POST', body: '{}' })).status).toBe(405);
  });

  it('keeps the apex behaviour: 404 other /.well-known/*, 301 everything else home', async () => {
    const { fetch } = await setup();
    expect((await fetch(APEX + '/.well-known/lnurlp/x')).status).toBe(404);
    const home = await fetch(APEX + '/', { redirect: 'manual' });
    expect(home.status).toBe(301);
    expect(home.headers.get('Location')).toBe('https://tollbooth-dpyc.com');
    expect((await fetch(APEX + '/anything?x=1', { redirect: 'manual' })).status).toBe(301);
  });

  it('leaves the relay host landing page and NIP-11 alone', async () => {
    const { fetch } = await setup();
    const info = await fetch(RELAY, { headers: { Accept: 'application/nostr+json' } });
    expect((await info.json() as any).name).toBe('Tollbooth DPYC Relay');
    const landing = await fetch(RELAY);
    expect(landing.status).toBe(200);
    expect(landing.headers.get('Location')).toBeNull();
  });

  it('answers 503 (not an empty identity list) when D1 is down', async () => {
    const { db, doc } = await setup();
    await doc(); // table ensured
    installCacheStub(); // drop the cached document so the next request reaches D1
    db.failNextCalls(1);
    const { res } = await doc();
    expect(res.status).toBe(503);
  });
});

describe('NIP-86 setnip05', () => {
  it('is advertised by supportedmethods', async () => {
    const { call } = await setup();
    expect((await call(service, 'supportedmethods', [])).body.result).toContain('setnip05');
  });

  it('sets a vouched key name, which nostr.json serves immediately', async () => {
    const { call, doc } = await setup();
    expect((await call(service, 'allowpubkey', [agent.pk, 'agent of lonnie-patron'])).body.result).toBe(true);
    const r = await call(service, 'setnip05', [agent.pk, 'Lonnie-Agent@Tollbooth-DPYC.org']);
    expect(r.status).toBe(200);
    expect(r.body.result).toEqual({ pubkey: agent.pk, name: 'lonnie-agent', nip05: 'lonnie-agent@tollbooth-dpyc.org' });
    expect((await doc(APEX, '?name=lonnie-agent')).body.names).toEqual({ 'lonnie-agent': agent.pk });
  });

  it('renames (freeing the old name) and clears with "" or null', async () => {
    const { call, doc } = await setup();
    await call(service, 'allowpubkey', [agent.pk]);
    await call(service, 'setnip05', [agent.pk, 'old-name']);
    await call(service, 'setnip05', [agent.pk, 'new-name']);
    let names = (await doc()).body.names;
    expect(names['old-name']).toBeUndefined();
    expect(names['new-name']).toBe(agent.pk);
    expect((await call(service, 'setnip05', [agent.pk, ''])).body.result.name).toBeNull();
    expect((await doc()).body.names['new-name']).toBeUndefined();
    await call(service, 'setnip05', [agent.pk, 'again']);
    expect((await call(service, 'setnip05', [agent.pk, null])).body.result.nip05).toBeNull();
    expect((await doc()).body.names.again).toBeUndefined();
  });

  it('never lets one pubkey take a name another pubkey holds (409)', async () => {
    const { call, doc } = await setup();
    await call(service, 'allowpubkey', [agent.pk]);
    const r = await call(service, 'setnip05', [agent.pk, 'lonnie-patron']);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/already claimed/);
    expect((await doc()).body.names['lonnie-patron']).toBe(patron.pk);
    // Re-asserting your own name is fine.
    expect((await call(service, 'setnip05', [patron.pk, 'lonnie-patron'])).status).toBe(200);
  });

  it('validates input: other domains, bad characters, missing name, unknown pubkey', async () => {
    const { call } = await setup();
    await call(service, 'allowpubkey', [agent.pk]);
    expect((await call(service, 'setnip05', [agent.pk, 'x@example.com'])).body.error).toMatch(/must be a local-part or end with @tollbooth-dpyc.org/);
    expect((await call(service, 'setnip05', [agent.pk, 'no spaces'])).body.error).toMatch(/\^\[a-z0-9._-\]\+\$/);
    expect((await call(service, 'setnip05', [agent.pk])).body.error).toMatch(/required/);
    expect((await call(service, 'setnip05', [agent.pk.toUpperCase(), 'x'])).body.error).toMatch(/lowercase hex/);
    const unknown = await call(service, 'setnip05', [other.pk, 'stranger']);
    expect(unknown.status).toBe(404);
  });

  it('is refused to vouched (nip86) keys whatever their NIP-05 name', async () => {
    const { call } = await setup();
    await call(service, 'allowpubkey', [agent.pk]);
    await call(service, 'setnip05', [agent.pk, 'looks-like-an-operator']);
    const r = await call(agent, 'setnip05', [agent.pk, 'mine']);
    expect(r.status).toBe(403);
  });

  it('banpubkey frees the banned key name', async () => {
    const { call, doc } = await setup();
    await call(service, 'allowpubkey', [agent.pk]);
    await call(service, 'setnip05', [agent.pk, 'lonnie-agent']);
    expect((await call(service, 'banpubkey', [agent.pk])).body.result).toBe(true);
    expect((await doc()).body.names['lonnie-agent']).toBeUndefined();
    await call(service, 'allowpubkey', [other.pk]);
    expect((await call(service, 'setnip05', [other.pk, 'lonnie-agent'])).status).toBe(200);
  });
});

describe('schema upgrade + sync', () => {
  const legacy = (db: any) => {
    db.raw.exec("CREATE TABLE allowed_pubkeys (pubkey TEXT PRIMARY KEY, name TEXT, source TEXT NOT NULL DEFAULT 'manual', updated_at INTEGER NOT NULL)");
    db.raw.exec('CREATE INDEX idx_allowed_pubkeys_source ON allowed_pubkeys(source)');
    db.raw.prepare("INSERT INTO allowed_pubkeys VALUES (?, 'excalibur', 'nip05', 1)").run(service.pk);
    db.raw.prepare("INSERT INTO allowed_pubkeys VALUES (?, 'Lonnie-Patron', 'nip05', 1)").run(patron.pk);
    db.raw.prepare("INSERT INTO allowed_pubkeys VALUES (?, 'vouched-by:excalibur', 'nip86', 1)").run(agent.pk);
  };
  const names = (db: any) => db.raw.prepare('SELECT nip05_name, source FROM allowed_pubkeys ORDER BY pubkey').all().map((r: any) => [r.source, r.nip05_name]);

  it('migrations/0002 backfills nip05 names only, keeping every row', () => {
    const db = makeD1();
    legacy(db);
    db.raw.exec(readFileSync(new URL('../migrations/0002_nip05_name.sql', import.meta.url), 'utf8'));
    const rows = db.raw.prepare('SELECT pubkey, name, source, nip05_name FROM allowed_pubkeys').all() as any[];
    expect(rows).toHaveLength(3);
    const by = Object.fromEntries(rows.map(r => [r.pubkey, r]));
    expect(by[service.pk].nip05_name).toBe('excalibur');
    expect(by[patron.pk]).toMatchObject({ name: 'Lonnie-Patron', nip05_name: 'lonnie-patron' });
    expect(by[agent.pk]).toMatchObject({ name: 'vouched-by:excalibur', nip05_name: null });
    expect(() => db.raw.prepare("UPDATE allowed_pubkeys SET nip05_name = 'excalibur' WHERE pubkey = ?").run(agent.pk)).toThrow(/UNIQUE/);
  });

  it('the Worker performs the same upgrade idempotently on a pre-0002 table', async () => {
    const db = makeD1();
    legacy(db);
    await ensureAllowlistTable(db);
    await ensureAllowlistTable(db);
    const fresh = makeD1();
    legacy(fresh);
    await ensureAllowlistTable(fresh);
    expect(names(db)).toEqual(names(fresh));
    expect(names(db).filter((r: any) => r[1] !== null)).toHaveLength(2);
  });

  it('an empty NIP05_SOURCE_URL fetches nothing and keeps every row', async () => {
    const db = makeD1();
    legacy(db);
    const fetchImpl = vi.fn();
    const r = await syncAllowlist(db, { sourceUrl: '', fetchImpl: fetchImpl as any });
    expect(r).toMatchObject({ ok: true, skipped: true, synced: 0, removed: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(db.raw.prepare('SELECT COUNT(*) AS n FROM allowed_pubkeys').get().n).toBe(3);
  });

  it('an explicit external import is authoritative for operator names', async () => {
    const db = makeD1();
    await syncAllowlist(db, { sourceUrl: SEED_URL, fetchImpl: (async () => nostrJson({ excalibur: service.pk })) as any });
    await db.prepare("INSERT INTO allowed_pubkeys (pubkey, name, source, updated_at, nip05_name) VALUES (?, 'v', 'nip86', 1, 'taken')").bind(agent.pk).run();
    await syncAllowlist(db, { sourceUrl: SEED_URL, fetchImpl: (async () => nostrJson({ excalibur: service.pk, taken: other.pk })) as any });
    const rows = Object.fromEntries((db.raw.prepare('SELECT pubkey, nip05_name FROM allowed_pubkeys').all() as any[]).map(r => [r.pubkey, r.nip05_name]));
    expect(rows[other.pk]).toBe('taken');
    expect(rows[agent.pk]).toBeNull();
  });
});

describe('helpers', () => {
  it('normalizeLocalPart', () => {
    expect(normalizeLocalPart('A.b_c-1')).toEqual({ ok: true, local: 'a.b_c-1' });
    expect(normalizeLocalPart(' x@TOLLBOOTH-DPYC.ORG ')).toEqual({ ok: true, local: 'x' });
    expect(normalizeLocalPart('')).toEqual({ ok: true, local: null });
    expect(normalizeLocalPart(null)).toEqual({ ok: true, local: null });
    expect(normalizeLocalPart('@tollbooth-dpyc.org').ok).toBe(false);
    expect(normalizeLocalPart('x@other.org').ok).toBe(false);
    expect(normalizeLocalPart('a'.repeat(65)).ok).toBe(false);
    expect(normalizeLocalPart(5).ok).toBe(false);
  });
  it('nip05Relays falls back to the default list', () => {
    expect(nip05Relays({})).toEqual(DEFAULT_NIP05_RELAYS);
    expect(nip05Relays({ NIP05_RELAYS: 'not-a-url' })).toEqual(DEFAULT_NIP05_RELAYS);
  });
});
