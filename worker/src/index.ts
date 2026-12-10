/**
 * CORS relay + shared cache for the OVapi GTFS-realtime feeds (Cloudflare Worker).
 *
 * The OVapi feeds don't send CORS headers, so browsers can't read them directly. This worker
 * serves exactly two paths, caches each for a few seconds (all visitors share one upstream
 * request), keeps serving the last good copy when OVapi rate-limits, and adds CORS headers.
 *
 *   GET /vehiclePositions.pb   (cached 10 s)
 *   GET /tripUpdates.pb        (cached 30 s)
 */

interface Env {
  /** Comma-separated origins allowed to read the feeds, or "*" (default). */
  ALLOWED_ORIGINS?: string;
}

const UPSTREAM = 'https://gtfs.ovapi.nl/nl';
const FEEDS: Record<string, number> = {
  '/vehiclePositions.pb': 10,
  '/tripUpdates.pb': 30,
};

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: cors });

    const ttl = FEEDS[url.pathname];
    if (!ttl) return new Response('Not found. Try /vehiclePositions.pb or /tripUpdates.pb', { status: 404, headers: cors });

    const cache = caches.default;
    const key = new Request(`https://feed-cache.invalid${url.pathname}`);
    const cached = await cache.match(key);
    const age = cached ? (Date.now() - Number(cached.headers.get('x-fetched-at') ?? 0)) / 1000 : Infinity;

    let body: Response | undefined = cached && age < ttl ? cached : undefined;
    if (!body) {
      const upstream = await fetch(UPSTREAM + url.pathname, {
        headers: { 'User-Agent': 'amsterdam-transit-live feed relay (Cloudflare Worker)' },
      }).catch(() => null);
      if (upstream?.ok) {
        const bytes = await upstream.arrayBuffer();
        const fetchedAt = Date.now();
        body = new Response(bytes, {
          headers: {
            'Content-Type': 'application/x-protobuf',
            ETag: `"${fetchedAt.toString(36)}-${bytes.byteLength.toString(36)}"`,
            'x-fetched-at': String(fetchedAt),
            // Kept in the edge cache for an hour so a stale copy can be served on upstream errors.
            'Cache-Control': 'public, max-age=3600',
          },
        });
        ctx.waitUntil(cache.put(key, body.clone()));
      } else if (cached) {
        body = cached; // rate-limited or down: serve the last good copy
      } else {
        return new Response(`Upstream error ${upstream?.status ?? 'network'}`, { status: 502, headers: cors });
      }
    }

    const headers = new Headers(cors);
    headers.set('Content-Type', 'application/x-protobuf');
    headers.set('Cache-Control', 'no-cache');
    const etag = body.headers.get('ETag');
    if (etag) headers.set('ETag', etag);
    if (etag && request.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers });
    return new Response(body.body, { status: 200, headers });
  },
};

function corsHeaders(request: Request, env: Env): Headers {
  const allowed = (env.ALLOWED_ORIGINS ?? '*').split(',').map((o) => o.trim());
  const origin = request.headers.get('Origin') ?? '';
  const h = new Headers({
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'If-None-Match',
    'Access-Control-Expose-Headers': 'ETag',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  });
  if (allowed.includes('*')) h.set('Access-Control-Allow-Origin', '*');
  else if (allowed.includes(origin)) h.set('Access-Control-Allow-Origin', origin);
  return h;
}
