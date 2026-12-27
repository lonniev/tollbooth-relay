// Pin duplicate-event OK semantics and D1 persistence before the write path is streamlined.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { processEvent, queryEvents } from '../src/relay-worker';
import { makeD1, initEventSchema, keypair, signEvent, installCacheStub } from './helpers';

const writer = keypair();

function envFor(db: any) {
  return { RELAY_DATABASE: db, RELAY_WEBSOCKET: {} } as any;
}

describe('duplicate event handling (pinned)', () => {
  let db: ReturnType<typeof makeD1>;

  beforeEach(() => {
    installCacheStub();
    db = makeD1();
    initEventSchema(db);
  });

  it('stores a new kind-1 event and reports success with a bookmark', async () => {
    const event = signEvent(writer.sk, 1, [['p', 'a'.repeat(64)]], 'hello');
    const first = await processEvent(event, 'sess', envFor(db));
    expect(first).toMatchObject({ success: true, message: 'Event saved successfully' });
    expect(first.bookmark).toBeTruthy();
    const row = db.raw.prepare('SELECT id, content FROM events WHERE id = ?').get(event.id) as any;
    expect(row.content).toBe('hello');
    expect(db.raw.prepare('SELECT COUNT(*) AS n FROM tags WHERE event_id = ?').get(event.id).n).toBe(1);
  });

  it('rejects a second publish of the same event id with the duplicate OK message', async () => {
    const event = signEvent(writer.sk, 1, [], 'once');
    expect((await processEvent(event, 'sess', envFor(db))).success).toBe(true);
    const second = await processEvent(event, 'sess', envFor(db));
    expect(second).toMatchObject({ success: false, message: 'duplicate: event already exists' });
    expect(db.raw.prepare('SELECT COUNT(*) AS n FROM events WHERE id = ?').get(event.id).n).toBe(1);
  });

  it('treats a cache-hit of the event id as a duplicate without inserting again', async () => {
    const event = signEvent(writer.sk, 1, [], 'cached');
    await processEvent(event, 'sess', envFor(db));
    // Drop the D1 row so only the Cache API entry remains; current code still reports duplicate.
    db.raw.prepare('DELETE FROM events WHERE id = ?').run(event.id);
    const again = await processEvent(event, 'sess', envFor(db));
    expect(again.message).toBe('duplicate: event already exists');
    expect(again.success).toBe(false);
  });

  it('keeps the newer replaceable event and rejects an older or equal one', async () => {
    const older = signEvent(writer.sk, 0, [], '{"name":"old"}', 1_700_000_000);
    const newer = signEvent(writer.sk, 0, [], '{"name":"new"}', 1_700_000_100);
    expect((await processEvent(older, 'sess', envFor(db))).success).toBe(true);
    expect((await processEvent(newer, 'sess', envFor(db))).success).toBe(true);
    expect(db.raw.prepare('SELECT id FROM events WHERE kind = 0 AND pubkey = ?').get(writer.pk).id).toBe(newer.id);
    // Re-publishing the replaced id hits the event-id cache first.
    const stale = await processEvent(older, 'sess', envFor(db));
    expect(stale).toMatchObject({ success: false, message: 'duplicate: event already exists' });
    // A different id with an older/equal created_at is the replaceable-event duplicate.
    const olderOther = signEvent(writer.sk, 0, [], '{"name":"older-other"}', 1_700_000_000);
    expect((await processEvent(olderOther, 'sess', envFor(db))).message)
      .toBe('duplicate: a newer or equal replaceable event already exists');
    const equal = signEvent(writer.sk, 0, [], '{"name":"equal"}', 1_700_000_100);
    expect((await processEvent(equal, 'sess', envFor(db))).message)
      .toBe('duplicate: a newer or equal replaceable event already exists');
  });

  it('keeps the newer parameterized replaceable event for the same d-tag', async () => {
    const older = signEvent(writer.sk, 30023, [['d', 'post-1']], 'v1', 1_700_000_000);
    const newer = signEvent(writer.sk, 30023, [['d', 'post-1']], 'v2', 1_700_000_050);
    expect((await processEvent(older, 'sess', envFor(db))).success).toBe(true);
    expect((await processEvent(newer, 'sess', envFor(db))).success).toBe(true);
    expect((await processEvent(older, 'sess', envFor(db))).message).toBe('duplicate: event already exists');
    const olderOther = signEvent(writer.sk, 30023, [['d', 'post-1']], 'v0', 1_700_000_000);
    expect((await processEvent(olderOther, 'sess', envFor(db))).message)
      .toBe('duplicate: a newer or equal parameterized replaceable event already exists');
    expect(db.raw.prepare('SELECT content FROM events WHERE id = ?').get(newer.id).content).toBe('v2');
  });

  it('broadcasts ephemeral events without storing them', async () => {
    const event = signEvent(writer.sk, 24101, [['p', writer.pk]], 'wake');
    const result = await processEvent(event, 'sess', envFor(db));
    expect(result).toEqual({ success: true, message: 'Ephemeral event broadcast' });
    expect(db.raw.prepare('SELECT COUNT(*) AS n FROM events').get().n).toBe(0);
  });
});

describe('queryEvents D1 sessions and tag filters (pinned)', () => {
  it('opens a D1 session with the caller bookmark and returns events for a #p filter', async () => {
    installCacheStub();
    const db = makeD1();
    initEventSchema(db);
    const recipient = 'b'.repeat(64);
    const wrap = signEvent(keypair().sk, 1059, [['p', recipient]], 'sealed', 1_700_000_200);
    await processEvent(wrap, 'sess', envFor(db));
    db.resetLog();

    const result = await queryEvents(
      [{ kinds: [1059], '#p': [recipient], limit: 50 }],
      'first-unconstrained',
      envFor(db),
    );
    expect(db.sessions[0]).toBe('first-unconstrained');
    expect(result.events.map(e => e.id)).toEqual([wrap.id]);
    expect(result.bookmark).toBeTruthy();
  });

  it('uses a post-write bookmark for the subsequent read session', async () => {
    installCacheStub();
    const db = makeD1();
    initEventSchema(db);
    const event = signEvent(writer.sk, 1, [], 'ryow');
    const saved = await processEvent(event, 'sess', envFor(db));
    db.resetLog();
    const result = await queryEvents([{ ids: [event.id], limit: 10 }], saved.bookmark!, envFor(db));
    expect(db.sessions[0]).toBe(saved.bookmark);
    expect(result.events).toHaveLength(1);
  });
});
