// Edge cache helpers for NIP-05 / NIP-11. caches.default is colo-local and free.

export interface WaitUntilCtx {
  waitUntil(promise: Promise<unknown>): void;
}

export function defaultCache(): Cache | null {
  try {
    return caches?.default ?? null;
  } catch {
    return null;
  }
}

/** Cache API put() only accepts GET keys. HEAD shares the GET entry. */
export function cacheKey(request: Request, extraHeaders?: Record<string, string>): Request {
  const headers = new Headers();
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
  }
  return new Request(request.url, { method: 'GET', headers });
}

export async function matchCached(key: Request): Promise<Response | undefined> {
  const cache = defaultCache();
  if (!cache) return undefined;
  try {
    const hit = await cache.match(key);
    return hit ?? undefined;
  } catch (error) {
    console.error('cache match failed:', error);
    return undefined;
  }
}

export function storeCached(key: Request, response: Response, ctx?: WaitUntilCtx): void {
  const cache = defaultCache();
  if (!cache || !response.ok) return;
  const put = cache.put(key, response.clone()).catch(error => {
    console.error('cache put failed:', error);
  });
  if (ctx) ctx.waitUntil(put);
  else void put;
}

export async function deleteCachedUrls(urls: string[]): Promise<void> {
  const cache = defaultCache();
  if (!cache || urls.length === 0) return;
  await Promise.all(urls.map(async url => {
    try {
      await cache.delete(new Request(url, { method: 'GET' }));
    } catch (error) {
      console.error('cache delete failed:', error);
    }
  }));
}

export function headFromCached(cached: Response): Response {
  return new Response(null, { status: cached.status, headers: cached.headers });
}
