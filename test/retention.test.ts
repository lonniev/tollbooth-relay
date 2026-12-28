// NIP-40 write rejection, daily retention deletes, kind-1059 age cap, and protected kinds.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { processEvent, pruneRetention, pruneOldEvents } from '../src/relay-worker';
import { expirationOf, giftWrapRetentionSeconds, pruneProtectedKinds, DB_SIZE_THRESHOLD_GB } from '../src/config';
import { makeD1, initEventSchema, keypair, signEvent, installCacheStub } from './helpers';

const writer = keypair();
const recipient = keypair();
const DAY = 86_400;

function envFor(db: any, vars: Record<string, string> = {}) {
  return { RELAY_DATABASE: db, RELAY_WEBSOCKET: {}, ...vars } as any;
}

function insertStored(
  db: ReturnType<typeof makeD1>,
  event: { id: string; pubkey: string; created_at: number; kind: number; tags: string[][]; content: string; sig: string },
) {
  db.raw.prepare(
    'INSERT INTO events (id, pubkey, created_at, kind, tags, content, sig) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(event.id, event.pubkey, event.created_at, event.kind, JSON.stringify(event.tags), event.content, event.sig);
  for (const tag of event.tags) {
    if (!tag[0]) continue;
    db.raw.prepare('INSERT INTO tags (event_id, tag_name, tag_value) VALUES (?, ?, ?)').run(event.id, tag[0], tag[1] || '');
    if (['p', 'e', 'a', 't', 'd', 'r', 'L', 's', 'u'].includes(tag[0])) {
      db.raw.prepare(
        'INSERT INTO event_tags_cache_multi (event_id, pubkey, kind, created_at, tag_type, tag_value) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(event.id, event.pubkey, event.kind, event.created_at, tag[0], tag[1] || '');
    }
  }
}

const ids = (db: ReturnType<typeof makeD1>) =>
  (db.raw.prepare('SELECT id FROM events ORDER BY id').all() as Array<{ id: string }>).map(r => r.id);
const tagCount = (db: ReturnType<typeof makeD1>, eventId: string) =>
  (db.raw.prepare('SELECT COUNT(*) AS n FROM tags WHERE event_id = ?').get(eventId) as { n: number }).n;
const cacheCount = (db: ReturnType<typeof makeD1>, eventId: string) =>
  (db.raw.prepare('SELECT COUNT(*) AS n FROM event_tags_cache_multi WHERE event_id = ?').get(eventId) as { n: number }).n;

describe('NIP-40 expirationOf', () => {
  it('reads the first numeric expiration tag and ignores malformed ones', () => {
    expect(expirationOf([['expiration', '1700000000']])).toBe(1_700_000_000);
    expect(expirationOf([['p', 'a'.repeat(64)], ['expiration', '99']])).toBe(99);
    expect(expirationOf([['expiration', 'soon']])).toBeNull();
    expect(expirationOf([])).toBeNull();
  });
});

describe('expired-write rejection', () => {
  let db: ReturnType<typeof makeD1>;

  beforeEach(() => {
    installCacheStub();
    db = makeD1();
    initEventSchema(db);
  });

  afterEach(() => vi.useRealTimers());

  it('rejects a write whose expiration is already in the past', async () => {
    const now = 1_800_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(now * 1000);
    const event = signEvent(writer.sk, 1, [['expiration', String(now - 1)]], 'stale', now - 10);
    const result = await processEvent(event, 'sess', envFor(db));
    expect(result).toMatchObject({ success: false, message: 'invalid: event already expired' });
    expect(db.raw.prepare('SELECT COUNT(*) AS n FROM events').get()).toEqual({ n: 0 });
  });

  it('rejects a write whose expiration equals now', async () => {
    const now = 1_800_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(now * 1000);
    const event = signEvent(writer.sk, 1, [['expiration', String(now)]], 'now', now);
    expect(await processEvent(event, 'sess', envFor(db))).toMatchObject({
      success: false,
      message: 'invalid: event already expired',
    });
  });

  it('accepts a write whose expiration is still in the future', async () => {
    const now = Math.floor(Date.now() / 1000);
    const event = signEvent(writer.sk, 1, [['expiration', String(now + 3600)]], 'fresh');
    expect(await processEvent(event, 'sess', envFor(db))).toMatchObject({ success: true });
    expect(db.raw.prepare('SELECT id FROM events WHERE id = ?').get(event.id)).toBeTruthy();
  });

  it('still accepts a kind-1059 gift wrap from an arbitrary sender', async () => {
    const wrap = signEvent(keypair().sk, 1059, [['p', recipient.pk]], 'sealed');
    expect(await processEvent(wrap, 'sess', envFor(db))).toMatchObject({ success: true });
  });
});

describe('daily retention prune', () => {
  let db: ReturnType<typeof makeD1>;
  const now = 1_800_000_000;

  beforeEach(() => {
    installCacheStub();
    db = makeD1();
    initEventSchema(db);
  });

  it('cron deletes expired events plus their tag and cache rows', async () => {
    const expired = signEvent(writer.sk, 1, [['p', recipient.pk], ['expiration', String(now - 5)]], 'gone', now - 60);
    const live = signEvent(writer.sk, 1, [['p', recipient.pk], ['expiration', String(now + 60)]], 'keep', now - 30);
    insertStored(db, expired);
    insertStored(db, live);

    const mod: any = await vi.importActual('../src/relay-worker');
    vi.useFakeTimers();
    vi.setSystemTime(now * 1000);
    try {
      await mod.default.scheduled({ cron: '0 0 * * *' }, envFor(db), { waitUntil: () => {} });
    } finally {
      vi.useRealTimers();
    }

    expect(ids(db)).toEqual([live.id].sort());
    expect(tagCount(db, expired.id)).toBe(0);
    expect(cacheCount(db, expired.id)).toBe(0);
    expect(tagCount(db, live.id)).toBe(2);
    expect(cacheCount(db, live.id)).toBe(1);
  });

  it('deletes kind-1059 wraps older than RETENTION_GIFT_WRAP_DAYS and keeps newer ones', async () => {
    const oldWrap = signEvent(keypair().sk, 1059, [['p', recipient.pk]], 'old', now - 8 * DAY);
    const newWrap = signEvent(keypair().sk, 1059, [['p', recipient.pk]], 'new', now - 6 * DAY);
    const oldNote = signEvent(writer.sk, 1, [['p', recipient.pk]], 'note', now - 8 * DAY);
    insertStored(db, oldWrap);
    insertStored(db, newWrap);
    insertStored(db, oldNote);

    const result = await pruneRetention(db, envFor(db), now);
    expect(result).toEqual({ expired: 0, byAge: 1 });
    expect(ids(db).sort()).toEqual([newWrap.id, oldNote.id].sort());
    expect(tagCount(db, oldWrap.id)).toBe(0);
    expect(cacheCount(db, oldWrap.id)).toBe(0);
    expect(tagCount(db, newWrap.id)).toBe(1);
    expect(cacheCount(db, newWrap.id)).toBe(1);
  });

  it('honors a RETENTION_GIFT_WRAP_DAYS override', async () => {
    expect(giftWrapRetentionSeconds(undefined)).toBe(7 * DAY);
    expect(giftWrapRetentionSeconds('2')).toBe(2 * DAY);
    const wrap = signEvent(keypair().sk, 1059, [['p', recipient.pk]], 'three-days', now - 3 * DAY);
    insertStored(db, wrap);
    expect(await pruneRetention(db, envFor(db, { RETENTION_GIFT_WRAP_DAYS: '2' }), now)).toEqual({ expired: 0, byAge: 1 });
    expect(ids(db)).toEqual([]);
  });

  it('keeps pruneProtectedKinds during the size backstop', async () => {
    expect([...pruneProtectedKinds].sort((a, b) => a - b)).toEqual([0, 3, 10002]);
    expect(DB_SIZE_THRESHOLD_GB).toBe(1);

    const profile = signEvent(writer.sk, 0, [], '{"name":"keep"}', now - 30 * DAY);
    const contacts = signEvent(writer.sk, 3, [['p', recipient.pk]], '', now - 30 * DAY);
    const relays = signEvent(writer.sk, 10002, [['r', 'wss://relay.tollbooth-dpyc.org']], '', now - 30 * DAY);
    const note = signEvent(writer.sk, 1, [], 'drop-me', now - 30 * DAY);
    insertStored(db, profile);
    insertStored(db, contacts);
    insertStored(db, relays);
    insertStored(db, note);

    // Test D1 reports size 0, so a negative target forces the size-prune loop.
    const pruned = await pruneOldEvents(db, -1);
    expect(pruned.eventsDeleted).toBe(1);
    expect(ids(db).sort()).toEqual([profile.id, contacts.id, relays.id].sort());
  });
});
