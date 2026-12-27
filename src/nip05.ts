// Tollbooth DPYC: NIP-05 identity document for tollbooth-dpyc.org, served live from D1.
//
// tollbooth-relay is the single owner of https://tollbooth-dpyc.org/.well-known/nostr.json.
// Names live in allowed_pubkeys.nip05_name (lowercase local-part, unique when set), so a
// NIP-86 setnip05 call shows up in the document on the next request (no PR, no redeploy,
// no sync). The HTTP contract matches the retired tollbooth-dpyc-nip05 Worker:
//
//   GET|HEAD /.well-known/nostr.json          every name, sorted, plus a relays map
//   GET|HEAD /.well-known/nostr.json?name=x   only x (case-insensitive), or {"names":{},"relays":{}}
//   OPTIONS                                   204 with CORS
//   Access-Control-Allow-Origin: *, application/json; charset=utf-8, short public cache
//
// On the apex host (tollbooth-dpyc.org) everything else behaves like the old Worker too:
// other /.well-known/* paths are 404 (NIP-05 fetchers refuse redirects) and every other
// GET/HEAD is a 301 to https://tollbooth-dpyc.com. The relay host keeps its landing page,
// NIP-11, NIP-86 and WebSocket behavior and also serves the same NIP-05 document.
//
// NIP-05 names never grant or limit relay access: authorization is by allowed_pubkeys.source.

import { d1Reader, ensureAllowlistTable, isMissingTableError, type D1Like } from './tollbooth';
import { cacheKey, deleteCachedUrls, headFromCached, matchCached, storeCached, type WaitUntilCtx } from './edge-cache';

export const NIP05_PATH = '/.well-known/nostr.json';
export const DEFAULT_NIP05_DOMAIN = 'tollbooth-dpyc.org';
export const DEFAULT_APEX_REDIRECT = 'https://tollbooth-dpyc.com';

/** The relay list tollbooth-dpyc-nip05 served (dpyc-community relays.json 1.5.0), first-party first. */
export const DEFAULT_NIP05_RELAYS = [
  'wss://relay.tollbooth-dpyc.org',
  'wss://relay.primal.net',
  'wss://offchain.pub',
  'wss://nostr.mom',
  'wss://nostr.oxtr.dev',
  'wss://nos.lol',
  'wss://relay.damus.io',
  'wss://relay.snort.social',
];

export const NIP05_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
};

export const NIP05_CACHE_CONTROL = 'public, max-age=60, s-maxage=60';

export const NIP05_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': NIP05_CACHE_CONTROL,
  ...NIP05_CORS_HEADERS,
};

const LOCAL_PART = /^[a-z0-9._-]+$/;
const MAX_LOCAL_PART = 64;

/** The subset of the Worker env this module reads. */
export interface Nip05Vars {
  NIP05_DOMAIN?: string;
  NIP05_RELAYS?: string;
  NIP05_APEX_HOSTS?: string;
  NIP05_APEX_REDIRECT?: string;
}

export function nip05Domain(env: Nip05Vars | undefined): string {
  const d = (env?.NIP05_DOMAIN || '').trim().toLowerCase();
  return d || DEFAULT_NIP05_DOMAIN;
}

/** NIP05_RELAYS (comma/space separated wss:// URLs) or the default list. Order is preserved. */
export function nip05Relays(env: Nip05Vars | undefined): string[] {
  const raw = (env?.NIP05_RELAYS || '').trim();
  if (!raw) return [...DEFAULT_NIP05_RELAYS];
  const out: string[] = [];
  for (const part of raw.split(/[\s,]+/)) {
    const v = part.trim();
    if (/^wss?:\/\/\S+$/i.test(v) && !out.includes(v)) out.push(v);
  }
  return out.length > 0 ? out : [...DEFAULT_NIP05_RELAYS];
}

/** Hosts that behave like the old apex Worker. Defaults to the NIP-05 domain itself. */
export function apexHosts(env: Nip05Vars | undefined): string[] {
  const raw = (env?.NIP05_APEX_HOSTS ?? '').trim();
  if (!raw) return [nip05Domain(env)];
  return raw.split(/[\s,]+/).map(h => h.trim().toLowerCase()).filter(Boolean);
}

export function isApexHost(url: URL, env: Nip05Vars | undefined): boolean {
  return apexHosts(env).includes(url.hostname.toLowerCase());
}

export type LocalPartResult = { ok: true; local: string | null } | { ok: false; error: string };

/**
 * Normalize a requested NIP-05 handle for this domain.
 *   'Lonnie-Agent' or 'lonnie-agent@tollbooth-dpyc.org' -> 'lonnie-agent'
 *   '' / null / undefined                                  -> null (clear)
 *   'x@example.com'                                        -> error (other domain)
 */
export function normalizeLocalPart(value: unknown, domain: string = DEFAULT_NIP05_DOMAIN): LocalPartResult {
  if (value === null || value === undefined) return { ok: true, local: null };
  if (typeof value !== 'string') return { ok: false, error: 'name must be a string or null' };
  let v = value.trim().toLowerCase();
  if (!v) return { ok: true, local: null };
  const at = v.lastIndexOf('@');
  if (at !== -1) {
    const d = v.slice(at + 1);
    if (d !== domain.toLowerCase()) return { ok: false, error: `name must be a local-part or end with @${domain}` };
    v = v.slice(0, at);
  }
  if (!v || v.length > MAX_LOCAL_PART || !LOCAL_PART.test(v)) {
    return { ok: false, error: 'name local-part must match ^[a-z0-9._-]+$ (max 64 characters)' };
  }
  return { ok: true, local: v };
}

export interface Nip05Document {
  names: Record<string, string>;
  relays: Record<string, string[]>;
}

async function queryNip05Rows(db: D1Like, name: string | null): Promise<{ nip05_name: string; pubkey: string }[]> {
  const reader = d1Reader(db);
  if (name !== null && name !== '') {
    const wanted = String(name).trim().toLowerCase();
    if (!LOCAL_PART.test(wanted)) return [];
    return (await reader
      .prepare('SELECT nip05_name, pubkey FROM allowed_pubkeys WHERE nip05_name = ? LIMIT 1')
      .bind(wanted)
      .all<{ nip05_name: string; pubkey: string }>()).results;
  }
  return (await reader
    .prepare('SELECT nip05_name, pubkey FROM allowed_pubkeys WHERE nip05_name IS NOT NULL ORDER BY nip05_name')
    .all<{ nip05_name: string; pubkey: string }>()).results;
}

/** Build the NIP-05 document from D1. `name` null/'' means every name. */
export async function buildNip05Document(db: D1Like, name: string | null, relays: string[]): Promise<Nip05Document> {
  const doc: Nip05Document = { names: {}, relays: {} };
  let rows: { nip05_name: string; pubkey: string }[];
  try {
    rows = await queryNip05Rows(db, name);
  } catch (error) {
    if (!isMissingTableError(error)) throw error;
    await ensureAllowlistTable(db);
    rows = await queryNip05Rows(db, name);
  }
  for (const r of rows) {
    doc.names[r.nip05_name] = r.pubkey;
    doc.relays[r.pubkey] = relays.slice();
  }
  return doc;
}

export function nip05CacheUrls(hosts: string[], names: Array<string | null | undefined> = []): string[] {
  const urls = new Set<string>();
  for (const host of hosts) {
    const h = host.trim().toLowerCase();
    if (!h) continue;
    urls.add(`https://${h}${NIP05_PATH}`);
    urls.add(`https://${h}${NIP05_PATH}/`);
    for (const name of names) {
      if (!name) continue;
      urls.add(`https://${h}${NIP05_PATH}?name=${encodeURIComponent(name.toLowerCase())}`);
    }
  }
  return [...urls];
}

export async function invalidateNip05Cache(hosts: string[], names: Array<string | null | undefined> = []): Promise<void> {
  await deleteCachedUrls(nip05CacheUrls(hosts, names));
}

function stripTrailingSlash(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
}

export function isNip05Path(url: URL): boolean {
  return stripTrailingSlash(url.pathname) === NIP05_PATH;
}

/** GET/HEAD/OPTIONS /.well-known/nostr.json on any host. */
export async function handleNip05Request(
  request: Request,
  db: D1Like,
  env: Nip05Vars | undefined,
  ctx?: WaitUntilCtx,
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: NIP05_CORS_HEADERS });
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD, OPTIONS', ...NIP05_CORS_HEADERS } });
  }
  const key = cacheKey(request);
  const cached = await matchCached(key);
  if (cached) return method === 'HEAD' ? headFromCached(cached) : cached;

  const url = new URL(request.url);
  const name = url.searchParams.has('name') ? url.searchParams.get('name') : null;
  let doc: Nip05Document;
  try {
    doc = await buildNip05Document(db, name, nip05Relays(env));
  } catch (err) {
    console.error('NIP-05 lookup failed:', err);
    return new Response(JSON.stringify({ error: 'temporarily unavailable' }) + '\n', {
      status: 503,
      headers: { ...NIP05_CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '30' },
    });
  }
  const payload = JSON.stringify(doc, null, 2) + '\n';
  const response = new Response(payload, { status: 200, headers: NIP05_HEADERS });
  storeCached(key, response, ctx);
  return method === 'HEAD' ? headFromCached(response) : response;
}

/** Everything on the apex host: NIP-05, 404 for other /.well-known/*, 301 home for the rest. */
export async function handleApexRequest(
  request: Request,
  db: D1Like,
  env: Nip05Vars | undefined,
  ctx?: WaitUntilCtx,
): Promise<Response> {
  const url = new URL(request.url);
  const path = stripTrailingSlash(url.pathname);
  const method = request.method.toUpperCase();
  if (path === NIP05_PATH) return handleNip05Request(request, db, env, ctx);
  if (path === '/.well-known' || path.startsWith('/.well-known/')) {
    return new Response('Not Found', { status: 404 });
  }
  if (method === 'GET' || method === 'HEAD') {
    const target = (env?.NIP05_APEX_REDIRECT || '').trim() || DEFAULT_APEX_REDIRECT;
    return new Response(null, { status: 301, headers: { Location: target } });
  }
  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: NIP05_CORS_HEADERS });
  return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD, OPTIONS' } });
}
