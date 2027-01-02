import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/relay-worker', () => ({
  // Real Schnorr verification, so signature checks still run for gift wraps.
  verifyEventSignature: vi.fn(async (event: any) => {
    const { schnorr } = await import('@noble/curves/secp256k1.js');
    const { createHash } = await import('node:crypto');
    const serialized = JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content]);
    const id = createHash('sha256').update(serialized).digest('hex');
    return id === event.id && schnorr.verify(event.sig, id, event.pubkey);
  }),
  // Mirrors upstream: ephemeral kinds are broadcast, never stored.
  processEvent: vi.fn(async (event: any) =>
    event.kind >= 20000 && event.kind < 30000 ? { success: true, message: 'Ephemeral event broadcast' } : { success: true, message: '' }),
  queryEvents: vi.fn(async () => ({ events: [], bookmark: null })),
  hasPaidForRelay: vi.fn(async () => false),
}));

import * as worker from '../src/relay-worker';
import { RelayWebSocket } from '../src/durable-object';
import { RateLimiter } from '../src/types';
import { syncAllowlist } from '../src/tollbooth';
import { makeD1, keypair, signEvent, fakeSocket, fakeState, fakeNamespace, installCacheStub, nostrJson, SEED_URL } from './helpers';

const writer = keypair();     // on tollbooth-dpyc.org nostr.json
const stranger = keypair();   // not on the allowlist
const recipient = keypair();  // a Secure Courier operator receiving gift wraps

async function makeRelay(vars: Record<string, string> = {}, state = fakeState()) {
  installCacheStub();
  const db = makeD1();
  await syncAllowlist(db, { sourceUrl: SEED_URL, fetchImpl: (async () => nostrJson({ 'lonnie-patron': writer.pk, operator: recipient.pk })) as any });
  const env: any = { RELAY_DATABASE: db, RELAY_WEBSOCKET: fakeNamespace(), ...vars };
  const relay: any = new RelayWebSocket(state, env);
  return { relay, env, db };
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

const ok = (ws: any) => ws.sent.filter((m: any) => m[0] === 'OK').map((m: any) => [m[2], m[3]]);

beforeEach(() => {
  vi.mocked(worker.processEvent).mockClear();
  vi.mocked(worker.hasPaidForRelay).mockClear();
  vi.mocked(worker.queryEvents).mockReset().mockResolvedValue({ events: [], bookmark: null });
});

describe('write allowlist', () => {
  it('accepts kind 1 from a nostr.json pubkey and rejects strangers', async () => {
    const { relay } = await makeRelay();
    const { session, ws } = makeSession(relay);
    await relay.handleMessage(session, ['EVENT', signEvent(writer.sk, 1)]);
    await relay.handleMessage(session, ['EVENT', signEvent(stranger.sk, 1)]);
    expect(ok(ws)).toEqual([[true, ''], [false, 'blocked: pubkey not allowed']]);
  });

  it('keeps 30023 articles, 10002 relay lists and ephemeral 24101 working for allowlisted keys', async () => {
    const { relay } = await makeRelay();
    const { session, ws } = makeSession(relay);
    await relay.handleMessage(session, ['EVENT', signEvent(writer.sk, 30023, [['d', 'post-1'], ['title', 'Hello']], '# long form')]);
    await relay.handleMessage(session, ['EVENT', signEvent(writer.sk, 10002, [['r', 'wss://relay.tollbooth-dpyc.org']], '')]);
    await relay.handleMessage(session, ['EVENT', signEvent(writer.sk, 24101, [['p', recipient.pk]], 'wake')]);
    expect(ok(ws)).toEqual([[true, ''], [true, ''], [true, 'Ephemeral event broadcast']]);
  });

  it('accepts kind 5 deletions from allowlisted keys without touching the IP limiter', async () => {
    const { relay } = await makeRelay({ GIFT_WRAP_IP_LIMIT_PER_MIN: '1' });
    const { session, ws } = makeSession(relay);
    for (let i = 0; i < 3; i++) await relay.handleMessage(session, ['EVENT', signEvent(writer.sk, 5, [['e', 'f'.repeat(64)]], '', 1700000000 + i)]);
    expect(ok(ws).every(([s]: any) => s === true)).toBe(true);
  });
});

describe('refusal log', () => {
  it('logs the event id and reason for a refused event, and nothing for an accepted one', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { relay } = await makeRelay();
      const { session } = makeSession(relay);
      await relay.handleMessage(session, ['EVENT', signEvent(writer.sk, 1)]);
      expect(warn).not.toHaveBeenCalled();
      const refused = signEvent(stranger.sk, 1);
      await relay.handleMessage(session, ['EVENT', refused]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain(`Event refused: ${refused.id}`);
      expect(warn.mock.calls[0][0]).toContain('blocked: pubkey not allowed');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('open, IP-rate-limited gift wraps', () => {
  it('accepts kind 1059 from any (throwaway) pubkey, limited per client IP', async () => {
    const { relay } = await makeRelay({ GIFT_WRAP_IP_LIMIT_PER_MIN: '3' });
    const a = makeSession(relay, '198.51.100.1');
    const b = makeSession(relay, '198.51.100.2');
    for (let i = 0; i < 4; i++) {
      await relay.handleMessage(a.session, ['EVENT', signEvent(keypair().sk, 1059, [['p', recipient.pk]], 'sealed')]);
    }
    await relay.handleMessage(b.session, ['EVENT', signEvent(keypair().sk, 1059, [['p', recipient.pk]], 'sealed')]);
    expect(ok(a.ws).map(([s]: any) => s)).toEqual([true, true, true, false]);
    expect(ok(a.ws)[3][1]).toMatch(/^rate-limited:/);
    expect(ok(b.ws)).toEqual([[true, '']]);
  });

  it('shares one budget across sessions from the same IP', async () => {
    const { relay } = await makeRelay({ GIFT_WRAP_IP_LIMIT_PER_MIN: '2' });
    const s1 = makeSession(relay, '192.0.2.9');
    const s2 = makeSession(relay, '192.0.2.9');
    await relay.handleMessage(s1.session, ['EVENT', signEvent(keypair().sk, 1059, [['p', recipient.pk]])]);
    await relay.handleMessage(s2.session, ['EVENT', signEvent(keypair().sk, 1059, [['p', recipient.pk]])]);
    await relay.handleMessage(s2.session, ['EVENT', signEvent(keypair().sk, 1059, [['p', recipient.pk]])]);
    expect(ok(s2.ws).map(([s]: any) => s)).toEqual([true, false]);
  });

  it('still verifies signatures on gift wraps', async () => {
    const { relay } = await makeRelay();
    const { session, ws } = makeSession(relay);
    const ev = signEvent(keypair().sk, 1059, [['p', recipient.pk]]);
    ev.content = 'tampered';
    await relay.handleMessage(session, ['EVENT', ev]);
    expect(ok(ws)).toEqual([[false, 'invalid: signature verification failed']]);
  });
});

describe('gift-wrap reads require #p', () => {
  const wrap = () => signEvent(keypair().sk, 1059, [['p', recipient.pk]], 'sealed');

  it('closes a kind-1059 REQ without #p', async () => {
    const { relay } = await makeRelay();
    const { session, ws } = makeSession(relay);
    await relay.handleMessage(session, ['REQ', 'dm', { kinds: [1059] }]);
    expect(ws.sent).toEqual([['CLOSED', 'dm', 'restricted: kind 1059 (gift wrap) subscriptions require a #p filter']]);
    expect(worker.queryEvents).not.toHaveBeenCalled();
  });

  it('strips 1059s from broad queries but serves them to the #p recipient', async () => {
    const { relay } = await makeRelay();
    const w = wrap();
    const note = signEvent(writer.sk, 1, [], 'public');
    vi.mocked(worker.queryEvents).mockResolvedValue({ events: [w, note], bookmark: null });

    const broad = makeSession(relay);
    await relay.handleMessage(broad.session, ['REQ', 'all', { limit: 10 }]);
    expect(broad.ws.sent).toEqual([['EVENT', 'all', note], ['EOSE', 'all']]);

    const mine = makeSession(relay);
    await relay.handleMessage(mine.session, ['REQ', 'inbox', { kinds: [1059], '#p': [recipient.pk] }]);
    expect(mine.ws.sent.map((m: any) => m[0])).toEqual(['EVENT', 'EVENT', 'EOSE']);
    expect(mine.ws.sent[0][2].kind).toBe(1059);
  });

  it('does not broadcast live gift wraps to subscriptions without a matching #p', async () => {
    const state = fakeState();
    const { relay } = await makeRelay({}, state);
    const watcherBroad = makeSession(relay);
    const watcherMine = makeSession(relay);
    watcherBroad.session.subscriptions.set('firehose', [{}]);
    watcherMine.session.subscriptions.set('inbox', [{ kinds: [1059], '#p': [recipient.pk] }]);
    state.getWebSockets = () => [watcherBroad, watcherMine].map(({ session, ws }) => ({ ...ws, send: ws.send, deserializeAttachment: () => ({ sessionId: session.id }) }));

    const sender = makeSession(relay);
    await relay.handleMessage(sender.session, ['EVENT', wrap()]);
    expect(watcherBroad.ws.sent).toEqual([]);
    expect(watcherMine.ws.sent.map((m: any) => m[1])).toEqual(['inbox']);
  });

  it('does not block REQs for 30023 / 10002 / ephemeral kinds', async () => {
    const { relay } = await makeRelay();
    const { session, ws } = makeSession(relay);
    await relay.handleMessage(session, ['REQ', 'mix', { kinds: [30023, 10002, 24101, 5], authors: [writer.pk] }]);
    expect(ws.sent).toEqual([['EOSE', 'mix']]);
  });
});

describe('AUTH off at launch', () => {
  it('accepts EVENT and REQ with no NIP-42 handshake', async () => {
    const { relay } = await makeRelay();
    const { session, ws } = makeSession(relay);
    await relay.handleMessage(session, ['EVENT', signEvent(writer.sk, 1)]);
    await relay.handleMessage(session, ['REQ', 's', { kinds: [1] }]);
    expect(ws.sent.map((m: any) => m[0])).toEqual(['OK', 'EOSE']);
    expect(ws.sent.some((m: any) => m[0] === 'AUTH')).toBe(false);
  });

  it('ENABLE_AUTH="true" re-enables the intact NIP-42 gate', async () => {
    const { relay } = await makeRelay({ ENABLE_AUTH: 'true' });
    const { session, ws } = makeSession(relay);
    await relay.handleMessage(session, ['EVENT', signEvent(writer.sk, 1)]);
    await relay.handleMessage(session, ['REQ', 's', { kinds: [1] }]);
    expect(ok(ws)).toEqual([[false, 'auth-required: authenticate to publish events']]);
    expect(ws.sent[1]).toEqual(['CLOSED', 's', 'auth-required: authentication required to subscribe']);
  });
});

describe('pay-to-relay off', () => {
  it('never consults payment records by default', async () => {
    const { relay } = await makeRelay();
    const { session, ws } = makeSession(relay);
    await relay.handleMessage(session, ['EVENT', signEvent(writer.sk, 1)]);
    expect(ok(ws)).toEqual([[true, '']]);
    expect(worker.hasPaidForRelay).not.toHaveBeenCalled();
  });

  it('PAY_TO_RELAY_ENABLED="true" brings the upstream payment gate back', async () => {
    const { relay } = await makeRelay({ PAY_TO_RELAY_ENABLED: 'true' });
    const { session, ws } = makeSession(relay);
    await relay.handleMessage(session, ['EVENT', signEvent(writer.sk, 1)]);
    expect(worker.hasPaidForRelay).toHaveBeenCalled();
    expect(ok(ws)[0][1]).toMatch(/^blocked: payment required/);
  });
});

describe('closing handshake', () => {
  it("answers the client's closing frame, also when it carried no code", async () => {
    const { relay } = await makeRelay();
    const close = vi.fn();
    const ws: any = { close, deserializeAttachment: () => null };
    await relay.webSocketClose(ws, 1000, 'bye', true);
    await relay.webSocketClose(ws, 1005, '', true);
    expect(close.mock.calls).toEqual([[1000, 'bye'], []]);
  });

  it('still forgets the session when the socket is already closed', async () => {
    const { relay } = await makeRelay();
    const { session } = makeSession(relay);
    const ws: any = {
      close: () => { throw new Error('already closed'); },
      deserializeAttachment: () => ({ sessionId: session.id }),
    };
    await relay.webSocketClose(ws, 1000, '', true);
    expect(relay.sessions.has(session.id)).toBe(false);
  });
});
