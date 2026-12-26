/**
 * CORS relay + shared cache for the OVapi GTFS-realtime feeds (Cloudflare Worker).
 *
 * The OVapi feeds don't send CORS headers, so browsers can't read them directly. This worker
 * serves exactly two paths and adds CORS headers:
 *
 *   GET /vehiclePositions.pb
 *   GET /tripUpdates.pb
 *
 * OVapi publishes both files once a minute and refuses (HTTP 429) clients that ask too often. So
 * all visitors share one cached copy, and OVapi is only asked again once the next edition is due,
 * with a conditional request that downloads nothing if the file hasn't changed. After a refusal
 * the worker backs off and keeps serving the last good copy.
 */

interface Env {
  /** Comma-separated origins allowed to read the feeds, or "*" (default). */
  ALLOWED_ORIGINS?: string;
  /** Base URL of the feeds; only changed for testing. */
  UPSTREAM?: string;
}

const FEEDS = new Set(['/vehiclePositions.pb', '/tripUpdates.pb']);
/** Time between two editions, plus a moment for the upload to finish. */
const EDITION_MS = 62_000;
/** Pause between checks while an edition is due; longer once it is well overdue. */
const RECHECK_MS = 5_000;
const OVERDUE_MS = 30_000;
const RECHECK_OVERDUE_MS = 15_000;
/** Pause after a refusal or error, doubled for each one in a row. */
const BACKOFF_MS = 10_000;
const BACKOFF_MAX_MS = 60_000;

/** What is known about a feed; kept next to the cached copy. */
interface FeedState {
  /** Don't contact OVapi before this time. */
  nextCheck: number;
  /** Refusals or errors in a row, and the last one's status. */
  failures: number;
  lastError: string | null;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const path = new URL(request.url).pathname;
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: cors });
    if (!FEEDS.has(path)) return new Response('Not found. Try /vehiclePositions.pb or /tripUpdates.pb', { status: 404, headers: cors });

    const cache = caches.default;
    const bodyKey = new Request(`https://feed-cache.invalid/v2${path}`);
    const stateKey = new Request(`https://feed-cache.invalid/v2${path}/state`);
    const [cached, savedState] = await Promise.all([cache.match(bodyKey), cache.match(stateKey)]);
    let state: FeedState = savedState ? await savedState.json() : { nextCheck: 0, failures: 0, lastError: null };
    const save = (next: FeedState) => {
      state = next;
      return cache.put(stateKey, Response.json(next, { headers: { 'Cache-Control': 'public, max-age=3600' } }));
    };

    let body = cached;
    const now = Date.now();
    if (now >= state.nextCheck) {
      // Claim this check first, so requests arriving meanwhile use the cached copy.
      await save({ ...state, nextCheck: now + RECHECK_MS });
      const headers = new Headers({ 'User-Agent': 'amsterdam-transit-live feed relay (Cloudflare Worker)' });
      const modified = cached?.headers.get('Last-Modified');
      if (modified) headers.set('If-Modified-Since', modified);
      const upstream = await fetch((env.UPSTREAM ?? 'https://gtfs.ovapi.nl/nl') + path, { headers }).catch(() => null);

      if (upstream?.status === 200) {
        const bytes = await upstream.arrayBuffer();
        const lastModified = upstream.headers.get('Last-Modified') ?? new Date(now).toUTCString();
        const edition = Date.parse(lastModified) || now;
        body = new Response(bytes, {
          headers: {
            'Content-Type': 'application/x-protobuf',
            ETag: `"${edition.toString(36)}-${bytes.byteLength.toString(36)}"`,
            'Last-Modified': lastModified,
            // Kept in the edge cache for an hour so it can be served while OVapi is unavailable.
            'Cache-Control': 'public, max-age=3600',
          },
        });
        ctx.waitUntil(cache.put(bodyKey, body.clone()));
        await save({ nextCheck: Math.max(now + RECHECK_MS, edition + EDITION_MS), failures: 0, lastError: null });
      } else if (upstream?.status === 304 && cached) {
        const overdue = now - Date.parse(modified!) > EDITION_MS + OVERDUE_MS;
        await save({ nextCheck: now + (overdue ? RECHECK_OVERDUE_MS : RECHECK_MS), failures: 0, lastError: null });
      } else {
        const lastError = String(upstream?.status ?? 'network error');
        // Without any copy to serve, visitors see nothing: try again soon.
        const pause = cached ? Math.min(BACKOFF_MAX_MS, BACKOFF_MS * 2 ** state.failures) : RECHECK_MS;
        console.warn(`OVapi refused ${path}: ${lastError}; next try in ${pause / 1000} s`);
        await save({ nextCheck: now + pause, failures: state.failures + 1, lastError });
      }
    }

    const headers = new Headers(cors);
    // For diagnosis: why the copy may be old.
    headers.set('X-Upstream-Failures', String(state.failures));
    if (state.lastError) headers.set('X-Upstream-Error', state.lastError);
    if (!body) return new Response(`Upstream error ${state.lastError ?? 'unknown'}`, { status: 502, headers });

    headers.set('Content-Type', 'application/x-protobuf');
    headers.set('Cache-Control', 'no-cache');
    for (const name of ['ETag', 'Last-Modified']) {
      const value = body.headers.get(name);
      if (value) headers.set(name, value);
    }
    // Cloudflare marks the ETag weak (W/) when it compresses the response.
    const strong = (etag: string | null) => etag?.replace(/^W\//, '') ?? null;
    const etag = strong(body.headers.get('ETag'));
    if (etag && strong(request.headers.get('If-None-Match')) === etag) return new Response(null, { status: 304, headers });
    return new Response(body.body, { status: 200, headers });
  },
};

function corsHeaders(request: Request, env: Env): Headers {
  const allowed = (env.ALLOWED_ORIGINS ?? '*').split(',').map((o) => o.trim());
  const origin = request.headers.get('Origin') ?? '';
  const h = new Headers({
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'If-None-Match',
    'Access-Control-Expose-Headers': 'ETag, X-Upstream-Failures, X-Upstream-Error',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  });
  if (allowed.includes('*')) h.set('Access-Control-Allow-Origin', '*');
  else if (allowed.includes(origin)) h.set('Access-Control-Allow-Origin', origin);
  return h;
}
