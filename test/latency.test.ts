import { describe, it, expect, vi } from 'vitest';

import { RelayWebSocket } from '../src/durable-object';
import { RateLimiter } from '../src/types';
import { AllowlistCache, ALLOWLIST_NEGATIVE_TTL_MS, syncAllowlist } from '../src/tollbooth';
import {
  makeD1, initEventSchema, keypair, signEvent, fakeSocket, fakeState, fakeNamespace,
  installCacheStub, nostrJson, SEED_URL,
} from './helpers';

const RELAY = 'https://relay.tollbooth-dpyc.org/';
const APEX = 'https://tollbooth-dpyc.org';
const writer = keypair();
const stranger = keypair();
const recipient = keypair();
const operator = keypair();

function flushingCtx() {
  const pending: Promise<unknown>[] = [];
  return {
    pending,
    waitUntil: (p: Promise<unknown>) => { pending.push(Promise.resolve(p)); },
    flush: async () => { await Promise.all(pending.splice(0)); },
  };
}

async function makeRelay(vars: Record<string, string> = {}, ns = fakeNamespace(), state = fakeState()) {
  installCacheStub();
  const db = makeD1();
  await syncAllowlist(db, { sourceUrl: SEED_URL, fetchImpl: (async () => nostrJson({ 'lonnie-patron': writer.pk, operator: recipient.pk })) as any });
  initEventSchema(db);
  const env: any = { RELAY_DATABASE: db, RELAY_WEBSOCKET: ns, ...vars };
  const relay: any = new RelayWebSocket(state, env);
  return { relay, env, db, state, ns };
}

function makeSession(relay: any, ip = '203.0.113.7') {
  const ws = fakeSocket();
  const session = {
    id: crypto.randomUUID(), webSocket: ws, subscriptions: new Map(),
    pubkeyRateLimiter: new RateLimiter(100 / 60000, 100), reqRateLimiter: new RateLimiter(100 / 60000, 100),
    bookmark: 'first-unconstrained', host: 'relay.tollbooth-dpyc.org',
    challenge: undefined, authenticatedPubkeys: new Set<string>(), ip,
  };
  relay.sessions.set(session.id, session);
  return { session, ws };
}

describe('NIP-05 / NIP-11 edge cache', () => {
  async function setup() {
    const cache = installCacheStub();
    const db = makeD1();
    await syncAllowlist(db, {
      sourceUrl: SEED_URL,
      fetchImpl: (async () => nostrJson({ excalibur: operator.pk, 'lonnie-patron': writer.pk })) as any,
    });
    const mod: any = await vi.importActual('../src/relay-worker');
    const env: any = { RELAY_DATABASE: db, RELAY_WEBSOCKET: fakeNamespace() };
    const ctx = flushingCtx();
    const fetch = (url: string, init?: RequestInit) => mod.default.fetch(new Request(url, init), env, ctx) as Promise<Response>;
    return { db, env, fetch, ctx, cache };
  }

  it('caches NIP-05 on apex and relay hosts, including ?name=, and skips D1 on a hit', async () => {
    const { db, fetch, ctx } = await setup();
    db.resetLog();
    const first = await fetch(APEX + '/.well-known/nostr.json?name=lonnie-patron');
    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toBe('public, max-age=60, s-maxage=60');
    const firstBody = await first.json();
    await ctx.flush();
    const selectsAfterMiss = db.sqlLog.filter(e => /FROM allowed_pubkeys/i.test(e.sql)).length;
    expect(selectsAfterMiss).toBeGreaterThan(0);

    db.resetLog();
    const second = await fetch(APEX + '/.well-known/nostr.json?name=lonnie-patron');
    expect(await second.json()).toEqual(firstBody);
    expect(db.sqlLog.filter(e => /FROM allowed_pubkeys/i.test(e.sql))).toHaveLength(0);

    const relay = await fetch('https://relay.tollbooth-dpyc.org/.well-known/nostr.json');
    expect(relay.status).toBe(200);
    await ctx.flush();
    db.resetLog();
    const relayHit = await fetch('https://relay.tollbooth-dpyc.org/.well-known/nostr.json');
    expect(relayHit.status).toBe(200);
    expect(db.sqlLog.filter(e => /FROM allowed_pubkeys/i.test(e.sql))).toHaveLength(0);
  });

  it('does not run ensureAllowlistTable on the NIP-05 hot path', async () => {
    const { db, fetch } = await setup();
    db.resetLog();
    await fetch(APEX + '/.well-known/nostr.json');
    expect(db.sqlLog.some(e => /PRAGMA table_info|CREATE TABLE IF NOT EXISTS allowed_pubkeys/i.test(e.sql))).toBe(false);
  });

  it('falls back to ensureAllowlistTable only when the table is missing', async () => {
    installCacheStub();
    const db = makeD1();
    const mod: any = await vi.importActual('../src/relay-worker');
    const env: any = { RELAY_DATABASE: db, RELAY_WEBSOCKET: fakeNamespace() };
    const res = await mod.default.fetch(new Request(APEX + '/.well-known/nostr.json'), env, flushingCtx());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ names: {}, relays: {} });
  });

  it('caches NIP-11 with Vary and the 300s Cache-Control', async () => {
    const { fetch, ctx, db } = await setup();
    const first = await fetch(RELAY, { headers: { Accept: 'application/nostr+json' } });
    expect(first.headers.get('Cache-Control')).toBe('public, max-age=300, s-maxage=300');
    expect(first.headers.get('Vary')).toBe('Accept');
    expect((await first.json() as any).name).toBe('Tollbooth DPYC Relay');
    await ctx.flush();
    db.resetLog();
    const second = await fetch(RELAY, { headers: { Accept: 'application/nostr+json' } });
    expect((await second.json() as any).name).toBe('Tollbooth DPYC Relay');
    expect(db.sqlLog).toHaveLength(0);
  });
});

describe('REQ hot path', () => {
  it('sends EOSE before Durable Object storage persists the subscription', async () => {
    const { relay, state } = await makeRelay();
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const origPut = state.storage.put.bind(state.storage);
    state.storage.put = async (k: string, v: any) => {
      if (String(k).startsWith('subs:')) await blocked;
      return origPut(k, v);
    };

    const { session, ws } = makeSession(relay);
    const req = relay.handleMessage(session, ['REQ', 'inbox', { kinds: [1], authors: [writer.pk] }]);
    await vi.waitFor(() => expect(ws.sent.some((m: any) => m[0] === 'EOSE')).toBe(true));
    expect(state.store.has(`subs:${session.id}`)).toBe(false);
    release();
    await req;
    await state.flushWaitUntil();
    expect(state.store.get(`subs:${session.id}`)).toBeTruthy();
  });

  it('does not rewrite storage when the subscription set is unchanged', async () => {
    const { relay, state } = await makeRelay();
    const { session } = makeSession(relay);
    await relay.handleMessage(session, ['REQ', 's', { kinds: [1] }]);
    await state.flushWaitUntil();
    const putsAfterFirst = state.puts.filter((p: any) => String(p.key).startsWith('subs:')).length;
    await relay.handleMessage(session, ['REQ', 's', { kinds: [1] }]);
    await state.flushWaitUntil();
    expect(state.puts.filter((p: any) => String(p.key).startsWith('subs:')).length).toBe(putsAfterFirst);
  });

  it('restores subscriptions from the WebSocket attachment after hibernation', async () => {
    const { relay, state } = await makeRelay();
    const { session, ws } = makeSession(relay);
    await relay.handleMessage(session, ['REQ', 'live', { kinds: [1], '#p': [recipient.pk] }]);
    await state.flushWaitUntil();
    const attachment = ws.deserializeAttachment();
    expect(attachment.subscriptions).toEqual([['live', [{ kinds: [1], '#p': [recipient.pk], limit: 500 }]]]);

    relay.sessions.delete(session.id);
    state.store.delete(`subs:${session.id}`);
    await relay.webSocketMessage(ws, JSON.stringify(['CLOSE', 'live']));
    expect(ws.sent.some((m: any) => m[0] === 'CLOSED' && m[1] === 'live' && m[2] === 'Subscription closed')).toBe(true);
  });
});

describe('bounded #p queries skip the COUNT precheck', () => {
  it('runs a single SELECT for a limited #p gift-wrap filter', async () => {
    installCacheStub();
    const db = makeD1();
    initEventSchema(db);
    const actual: any = await vi.importActual('../src/relay-worker');
    const wrap = signEvent(keypair().sk, 1059, [['p', recipient.pk]], 'sealed');
    await actual.processEvent(wrap, 'sess', { RELAY_DATABASE: db });
    db.resetLog();
    const result = await actual.queryEvents(
      [{ kinds: [1059], '#p': [recipient.pk], limit: 50 }],
      'first-unconstrained',
      { RELAY_DATABASE: db },
    );
    expect(result.events.map((e: any) => e.id)).toEqual([wrap.id]);
    expect(db.sqlLog.filter(e => /COUNT\s*\(/i.test(e.sql))).toHaveLength(0);
    expect(db.sqlLog.filter(e => /^\s*SELECT/i.test(e.sql)).length).toBe(1);
    expect(db.sessions[0]).toBe('first-unconstrained');
  });
});

describe('EVENT fan-out', () => {
  it('delivers to local subscribers and returns OK without waiting on remote DOs', async () => {
    let remoteStarted = 0;
    let releaseRemote!: () => void;
    const remoteGate = new Promise<void>(resolve => { releaseRemote = resolve; });
    const ns = fakeNamespace({
      onFetch: () => { remoteStarted++; },
    });
    ns.get = () => ({
      fetch: async () => {
        remoteStarted++;
        await remoteGate;
        return new Response('ok');
      },
    });

    const state = fakeState();
    const { relay } = await makeRelay({}, ns, state);
    const watcher = makeSession(relay);
    watcher.session.subscriptions.set('all', [{ kinds: [1] }]);
    state.getWebSockets = () => [{
      ...watcher.ws,
      send: watcher.ws.send,
      deserializeAttachment: () => ({ sessionId: watcher.session.id }),
    }];

    const sender = makeSession(relay);
    const event = signEvent(writer.sk, 1, [], 'fanout');
    const done = relay.handleMessage(sender.session, ['EVENT', event]);
    await vi.waitFor(() => expect(sender.ws.sent.some((m: any) => m[0] === 'OK' && m[2] === true)).toBe(true));
    expect(watcher.ws.sent.some((m: any) => m[0] === 'EVENT' && m[2].id === event.id)).toBe(true);
    expect(remoteStarted).toBeGreaterThan(0);
    releaseRemote();
    await done;
    await state.flushWaitUntil();
  });

  it('updates the session bookmark from the write so later REQs can read their writes', async () => {
    const { relay, db } = await makeRelay();
    const { session } = makeSession(relay);
    const event = signEvent(writer.sk, 1, [], 'ryow');
    await relay.handleMessage(session, ['EVENT', event]);
    expect(session.bookmark).toBeTruthy();
    expect(session.bookmark).not.toBe('first-unconstrained');
    const written = session.bookmark;
    db.resetLog();
    await relay.handleMessage(session, ['REQ', 'after', { ids: [event.id] }]);
    expect(db.sessions).toContain(written);
    expect(session.webSocket.sent.some((m: any) => m[0] === 'EVENT' && m[2].id === event.id)).toBe(true);
  });
});


describe('negative allowlist cache', () => {
  it('caches misses for 60s and drops them on invalidate', async () => {
    let t = 0;
    const cache = new AllowlistCache(async () => new Set([writer.pk]), async () => {}, 300_000, () => t, ALLOWLIST_NEGATIVE_TTL_MS);
    expect(await cache.has(stranger.pk)).toBe(false);
    cache.rememberNegative(stranger.pk);
    expect(cache.isNegative(stranger.pk)).toBe(true);
    t = 59_000;
    expect(cache.isNegative(stranger.pk)).toBe(true);
    t = 60_000;
    expect(cache.isNegative(stranger.pk)).toBe(false);
    cache.rememberNegative(stranger.pk);
    cache.invalidate();
    expect(cache.isNegative(stranger.pk)).toBe(false);
  });

  it('does not hit D1 again for a repeated rejected write within the negative TTL', async () => {
    const { relay, db } = await makeRelay();
    const { session, ws } = makeSession(relay);
    await relay.handleMessage(session, ['EVENT', signEvent(stranger.sk, 1, [], 'nope', 1_700_000_001)]);
    const lookupsAfterFirst = db.sqlLog.filter(e => /FROM allowed_pubkeys WHERE pubkey/i.test(e.sql)).length;
    expect(lookupsAfterFirst).toBeGreaterThan(0);
    db.resetLog();
    await relay.handleMessage(session, ['EVENT', signEvent(stranger.sk, 1, [], 'nope-again', 1_700_000_002)]);
    expect(db.sqlLog.filter(e => /FROM allowed_pubkeys WHERE pubkey/i.test(e.sql))).toHaveLength(0);
    expect(ws.sent.filter((m: any) => m[0] === 'OK').map((m: any) => m[3])).toEqual([
      'blocked: pubkey not allowed',
      'blocked: pubkey not allowed',
    ]);
  });
});
