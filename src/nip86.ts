// Tollbooth DPYC: NIP-86 Relay Management API, authenticated with NIP-98 (kind 27235).
//
// Purpose: let a Tollbooth MCP service vouch for a patron's (or patron agent's) pubkey so
// wss://relay.tollbooth-dpyc.org accepts its writes immediately, without a nostr.json PR.
//
//   * Zero new secrets: callers sign a NIP-98 event with their existing Nostr service key.
//   * Zero new tables: vouched pubkeys live in the existing D1 allowed_pubkeys table with
//     source = 'nip86'. The optional NIP05_SOURCE_URL import only prunes source = 'nip05' rows.
//   * Who may call: any pubkey present in allowed_pubkeys with source = 'nip05' (the trusted
//     operator keys). The NIP-05 name is never inspected.
//   * Extension method setnip05([pubkey, name]) sets or clears the pubkey's NIP-05 name on
//     tollbooth-dpyc.org; /.well-known/nostr.json (src/nip05.ts) reflects it immediately.
//     A name held by a different pubkey is refused (HTTP 409); no name grants relay access.
//     Pubkeys with source = 'nip86', 'manual', or 'env', and unlisted pubkeys, are refused,
//     so a vouched pubkey can write to the relay but can never vouch for others.
//
// Endpoint: POST / with Accept: application/nostr+json+rpc, body {"method": ..., "params": [...]}.

import { schnorr } from '@noble/curves/secp256k1.js';
import { ensureAllowlistTable, type D1Like } from './tollbooth';
import { DEFAULT_NIP05_DOMAIN, normalizeLocalPart } from './nip05';

export const NIP86_CONTENT_TYPE = 'application/nostr+json+rpc';
export const NIP98_KIND = 27235;
export const NIP98_MAX_SKEW_SECONDS = 60;
const NIP86_MAX_BODY_BYTES = 16 * 1024;

export const NIP86_METHODS = ['supportedmethods', 'allowpubkey', 'banpubkey', 'listallowedpubkeys', 'setnip05'] as const;

export const NIP86_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

/** True when the request asks for the NIP-86 JSON-RPC endpoint. */
export function isNip86Request(request: Request): boolean {
  const accept = request.headers.get('Accept') || '';
  return accept.toLowerCase().split(',').some(part => part.trim().split(';')[0] === NIP86_CONTENT_TYPE);
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const HEX64 = /^[0-9a-f]{64}$/;

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

function decodeBase64(value: string): string | null {
  try {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(normalized);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

/** Normalize a URL for NIP-98 `u` comparison: root path '' and '/' are the same. */
export function normalizeAuthUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    const path = u.pathname === '' ? '/' : u.pathname;
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${path}${u.search}`;
  } catch {
    return null;
  }
}

function tagValue(tags: unknown, name: string): string | null {
  if (!Array.isArray(tags)) return null;
  for (const t of tags) {
    if (Array.isArray(t) && t[0] === name && typeof t[1] === 'string') return t[1];
  }
  return null;
}

// ---------------------------------------------------------------------------
// NIP-98 verification
// ---------------------------------------------------------------------------

export interface Nip98Event {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export type Nip98Result =
  | { ok: true; event: Nip98Event }
  | { ok: false; status: number; error: string };

/**
 * Verify a NIP-98 `Authorization: Nostr <base64>` header against this request.
 * Checks kind, id, Schnorr signature, created_at skew, u, method, and payload hash.
 */
export async function verifyNip98(
  request: Request,
  bodyBytes: Uint8Array,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<Nip98Result> {
  const fail = (error: string): Nip98Result => ({ ok: false, status: 401, error });

  const header = request.headers.get('Authorization') || '';
  const match = /^Nostr\s+(\S+)\s*$/i.exec(header);
  if (!match) return fail('missing NIP-98 Authorization header');
  const json = decodeBase64(match[1]);
  if (json === null) return fail('malformed NIP-98 Authorization header');

  let event: any;
  try {
    event = JSON.parse(json);
  } catch {
    return fail('NIP-98 event is not valid JSON');
  }
  if (!event || typeof event !== 'object' || Array.isArray(event)) return fail('NIP-98 event is not an object');
  if (event.kind !== NIP98_KIND) return fail('NIP-98 event must be kind 27235');
  if (typeof event.pubkey !== 'string' || !HEX64.test(event.pubkey)) return fail('invalid pubkey');
  if (typeof event.id !== 'string' || !HEX64.test(event.id)) return fail('invalid id');
  if (typeof event.sig !== 'string' || !/^[0-9a-f]{128}$/.test(event.sig)) return fail('invalid sig');
  if (!Number.isInteger(event.created_at)) return fail('invalid created_at');
  if (typeof event.content !== 'string') return fail('invalid content');
  if (!Array.isArray(event.tags) || !event.tags.every((t: unknown) => Array.isArray(t) && t.every(v => typeof v === 'string'))) {
    return fail('invalid tags');
  }

  const serialized = JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content]);
  const computedId = await sha256Hex(new TextEncoder().encode(serialized));
  if (computedId !== event.id) return fail('NIP-98 event id does not match its contents');

  let sigOk = false;
  try {
    sigOk = schnorr.verify(hexToBytes(event.sig), hexToBytes(event.id), hexToBytes(event.pubkey));
  } catch {
    sigOk = false;
  }
  if (!sigOk) return fail('invalid NIP-98 signature');

  if (Math.abs(nowSeconds - event.created_at) > NIP98_MAX_SKEW_SECONDS) {
    return fail('NIP-98 event created_at is outside the allowed window');
  }

  const u = tagValue(event.tags, 'u');
  const wantUrl = normalizeAuthUrl(request.url);
  if (!u || !wantUrl || normalizeAuthUrl(u) !== wantUrl) return fail('NIP-98 u tag does not match the request URL');

  const method = tagValue(event.tags, 'method');
  if (!method || method.toUpperCase() !== request.method.toUpperCase()) {
    return fail('NIP-98 method tag does not match the request method');
  }

  const payload = tagValue(event.tags, 'payload');
  if (!payload || payload !== (await sha256Hex(bodyBytes))) {
    return fail('NIP-98 payload tag does not match the request body');
  }

  return { ok: true, event: event as Nip98Event };
}

// ---------------------------------------------------------------------------
// Authorization: any nostr.json (source = 'nip05') pubkey; names are never inspected
// ---------------------------------------------------------------------------

export interface CallerRow {
  pubkey: string;
  name: string | null;
  source: string;
}

export async function authorizeNip86Caller(db: D1Like, pubkey: string): Promise<CallerRow | null> {
  const rows = await db
    .prepare(`SELECT pubkey, name, source FROM allowed_pubkeys WHERE pubkey = ? AND source = 'nip05'`)
    .bind(pubkey)
    .all<CallerRow>();
  return rows.results[0] ?? null;
}

// ---------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------

type RpcOutcome = { result: unknown } | { error: string; status?: number };

interface AllowedRow {
  pubkey: string;
  name: string | null;
  source: string;
}

async function getRow(db: D1Like, pubkey: string): Promise<AllowedRow | null> {
  const rows = await db
    .prepare('SELECT pubkey, name, source FROM allowed_pubkeys WHERE pubkey = ?')
    .bind(pubkey)
    .all<AllowedRow>();
  return rows.results[0] ?? null;
}

function cleanReason(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().slice(0, 200);
  return v || null;
}

export async function allowPubkey(db: D1Like, params: unknown[], caller: CallerRow, now: number): Promise<RpcOutcome> {
  const target = normalizeStrict(params[0]);
  if (!target) return { error: 'allowpubkey: params[0] must be a 64-character lowercase hex pubkey' };
  const existing = await getRow(db, target);
  // Never downgrade a nostr.json / manual / env row to 'nip86'.
  if (existing && existing.source !== 'nip86') return { result: true };
  const label = cleanReason(params[1]) ?? `vouched-by:${caller.name ?? caller.pubkey.slice(0, 12)}`;
  await db
    .prepare(
      `INSERT INTO allowed_pubkeys (pubkey, name, source, updated_at) VALUES (?, ?, 'nip86', ?)
       ON CONFLICT(pubkey) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at
       WHERE allowed_pubkeys.source = 'nip86'`,
    )
    .bind(target, label, now)
    .run();
  return { result: true };
}

function normalizeStrict(value: unknown): string | null {
  // Reject uppercase / whitespace: NIP-86 callers must send lowercase hex.
  if (typeof value !== 'string') return null;
  return HEX64.test(value) ? value : null;
}

export async function banPubkey(db: D1Like, params: unknown[]): Promise<RpcOutcome> {
  const target = normalizeStrict(params[0]);
  if (!target) return { error: 'banpubkey: params[0] must be a 64-character lowercase hex pubkey' };
  const existing = await getRow(db, target);
  if (!existing) return { result: true };
  if (existing.source !== 'nip86') {
    return { error: `banpubkey: ${target} is a ${existing.source} allowlist entry and cannot be removed via NIP-86` };
  }
  await db.prepare(`DELETE FROM allowed_pubkeys WHERE pubkey = ? AND source = 'nip86'`).bind(target).run();
  return { result: true };
}

/**
 * setnip05([pubkey, name]) - Tollbooth extension.
 *   pubkey: 64-char lowercase hex already in allowed_pubkeys (allowpubkey it first).
 *   name:   'local' or 'local@<NIP05_DOMAIN>' (lowercased); '' or null clears the name.
 * Renaming a pubkey frees its old name. A name held by a different pubkey is a 409.
 */
export async function setNip05(db: D1Like, params: unknown[], now: number, domain: string = DEFAULT_NIP05_DOMAIN): Promise<RpcOutcome> {
  const target = normalizeStrict(params[0]);
  if (!target) return { error: 'setnip05: params[0] must be a 64-character lowercase hex pubkey' };
  if (params.length < 2) return { error: 'setnip05: params[1] (name, or "" / null to clear) is required' };
  const parsed = normalizeLocalPart(params[1], domain);
  if (!parsed.ok) return { error: 'setnip05: ' + parsed.error };
  const existing = await getRow(db, target);
  if (!existing) return { error: 'setnip05: ' + target + ' is not on the allowlist; call allowpubkey first', status: 404 };

  if (parsed.local === null) {
    await db.prepare('UPDATE allowed_pubkeys SET nip05_name = NULL, updated_at = ? WHERE pubkey = ?').bind(now, target).run();
    return { result: { pubkey: target, name: null, nip05: null } };
  }

  const claimed = { error: 'setnip05: ' + parsed.local + '@' + domain + ' is already claimed by another pubkey', status: 409 };
  const holder = await db
    .prepare('SELECT pubkey FROM allowed_pubkeys WHERE nip05_name = ? LIMIT 1')
    .bind(parsed.local)
    .all<{ pubkey: string }>();
  const owner = holder.results[0]?.pubkey;
  if (owner && owner !== target) return claimed;
  try {
    await db
      .prepare('UPDATE allowed_pubkeys SET nip05_name = ?, updated_at = ? WHERE pubkey = ?')
      .bind(parsed.local, now, target)
      .run();
  } catch (e: any) {
    if (/unique/i.test(String(e?.message || e))) return claimed;
    throw e;
  }
  return { result: { pubkey: target, name: parsed.local, nip05: parsed.local + '@' + domain } };
}

export async function listAllowedPubkeys(db: D1Like): Promise<RpcOutcome> {
  const rows = await db
    .prepare('SELECT pubkey, name, source FROM allowed_pubkeys ORDER BY source, name, pubkey')
    .all<AllowedRow>();
  return { result: rows.results.map(r => ({ pubkey: r.pubkey, reason: r.name || r.source })) };
}

// ---------------------------------------------------------------------------
// HTTP handler
// ---------------------------------------------------------------------------

function rpcResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': NIP86_CONTENT_TYPE, ...NIP86_CORS_HEADERS },
  });
}

export function nip86Preflight(): Response {
  return new Response(null, { status: 204, headers: NIP86_CORS_HEADERS });
}

export interface Nip86Options {
  now?: () => number;
  /** NIP-05 domain for setnip05 (NIP05_DOMAIN var); defaults to tollbooth-dpyc.org. */
  nip05Domain?: string;
  /** Called after a successful allowlist / NIP-05 mutation so caches can be dropped. */
  onMutation?: (info: { method: string; pubkey?: string; names?: Array<string | null> }) => Promise<void> | void;
}

export async function handleNip86(request: Request, db: D1Like, opts: Nip86Options = {}): Promise<Response> {
  if (request.method === 'OPTIONS') return nip86Preflight();
  if (request.method !== 'POST') {
    return rpcResponse({ error: 'method not allowed' }, 405);
  }

  const bodyBytes = new Uint8Array(await request.arrayBuffer());
  if (bodyBytes.byteLength > NIP86_MAX_BODY_BYTES) return rpcResponse({ error: 'request body too large' }, 413);

  const nowMs = opts.now ? opts.now() : Date.now();
  const auth = await verifyNip98(request, bodyBytes, Math.floor(nowMs / 1000));
  if (!auth.ok) return rpcResponse({ error: auth.error }, auth.status);

  await ensureAllowlistTable(db);
  const caller = await authorizeNip86Caller(db, auth.event.pubkey);
  if (!caller) {
    return rpcResponse({ error: 'forbidden: only trusted operator pubkeys (source=nip05) may manage this relay' }, 403);
  }

  let rpc: any;
  try {
    rpc = JSON.parse(new TextDecoder().decode(bodyBytes));
  } catch {
    return rpcResponse({ error: 'request body is not valid JSON' }, 400);
  }
  if (!rpc || typeof rpc !== 'object' || typeof rpc.method !== 'string') {
    return rpcResponse({ error: 'request body must be a JSON-RPC object with a method' }, 400);
  }
  const params: unknown[] = Array.isArray(rpc.params) ? rpc.params : [];
  const idPart = rpc.id !== undefined ? { id: rpc.id } : {};
  const now = Math.floor(nowMs / 1000);

  let outcome: RpcOutcome;
  switch (rpc.method) {
    case 'supportedmethods':
      outcome = { result: [...NIP86_METHODS] };
      break;
    case 'allowpubkey':
      outcome = await allowPubkey(db, params, caller, now);
      break;
    case 'banpubkey':
      outcome = await banPubkey(db, params);
      break;
    case 'listallowedpubkeys':
      outcome = await listAllowedPubkeys(db);
      break;
    case 'setnip05':
      outcome = await setNip05(db, params, now, opts.nip05Domain);
      break;
    default:
      outcome = { error: `unsupported method: ${rpc.method}` };
  }
  if ('error' in outcome) {
    return rpcResponse({ ...idPart, error: outcome.error }, outcome.status ?? 200);
  }
  if (opts.onMutation && (rpc.method === 'allowpubkey' || rpc.method === 'banpubkey' || rpc.method === 'setnip05')) {
    const pubkey = typeof params[0] === 'string' ? params[0] : undefined;
    const resultName = outcome.result && typeof outcome.result === 'object' && outcome.result !== null && 'name' in (outcome.result as object)
      ? [(outcome.result as { name: string | null }).name]
      : [];
    try {
      await opts.onMutation({ method: rpc.method, pubkey, names: resultName });
    } catch (error) {
      console.error('NIP-86 cache invalidation failed:', error);
    }
  }
  return rpcResponse({ ...idPart, ...outcome });
}
