'use strict';

/**
 * Shared HTTP helper for every outgoing call to iNaturalist, GBIF, and the
 * Smithsonian. All three service modules go through getJson(), so timeouts,
 * retries, rate limiting, caching, and error reporting behave the same way
 * for every source.
 *
 *  - Timeout:      each attempt is aborted after `timeoutMs` (AbortSignal.timeout).
 *  - Retries:      HTTP 429/502/503/504 and network errors are retried with
 *                  exponential backoff (honours Retry-After when present).
 *  - Rate limit:   a per-host sliding window keeps us under iNaturalist's
 *                  60 requests/minute guideline.
 *  - Cache:        successful JSON responses are cached in memory for a short
 *                  time, and identical in-flight requests share one fetch.
 *                  Caching public API data per instance is safe on Cloud Run
 *                  (unlike user sessions, which never live in memory).
 *  - Errors:       failures throw UpstreamError with the HTTP status and a
 *                  URL that has the api_key query parameter redacted.
 */

const config = require('../config');

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_RETRIES = 1;
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_CACHE_ENTRIES = 500;
const MAX_RETRY_DELAY_MS = 3000;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

// Requests allowed per rolling 60-second window, per host (only hosts listed here are limited).
const RATE_LIMITS = {
  'api.inaturalist.org': 60,
  'api.si.edu': 15, // personal key allows 1,000/hour; 15/min stays under it
};
// If a request would have to wait longer than this for a rate-limit slot, fail
// fast instead, so the route can degrade gracefully rather than hang.
const MAX_RATE_LIMIT_WAIT_MS = 10000;

const USER_AGENT = `WildlifeFieldGuide/1.0 (CSCI 571 course project; Node.js${
  config.UA_CONTACT ? `; +${config.UA_CONTACT}` : ''
})`;

/** Error thrown for any failed upstream request (HTTP error, timeout, bad JSON, network). */
class UpstreamError extends Error {
  constructor(message, { status = null, url = '', cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'UpstreamError';
    this.status = status; // upstream HTTP status, or null for timeouts/network errors
    this.url = url; // already redacted
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Hide secrets (e.g. the Smithsonian api_key) before a URL is logged or put in an error. */
function redactUrl(url) {
  return String(url).replace(/([?&](?:api_key|apikey|key)=)[^&]*/gi, '$1REDACTED');
}

/**
 * Build a URL from a base and a params object. Parameters whose value is
 * undefined, null, or '' are skipped, so callers can pass optional values freely.
 */
function buildUrl(base, params = {}) {
  const url = new URL(base);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

/* ------------------------------------------------------------------ */
/* Per-host rate limiting (sliding 60 s window)                        */
/* ------------------------------------------------------------------ */

const requestWindows = new Map(); // host -> array of request timestamps (ms)

async function acquireRateLimitSlot(host, url) {
  const limit = RATE_LIMITS[host];
  if (!limit) return;

  if (!requestWindows.has(host)) requestWindows.set(host, []);
  const stamps = requestWindows.get(host);

  // Node runs this synchronously between awaits, so check-then-push is race-free.
  for (;;) {
    const now = Date.now();
    while (stamps.length && now - stamps[0] >= 60000) stamps.shift();
    if (stamps.length < limit) {
      stamps.push(now);
      return;
    }
    const waitMs = stamps[0] + 60000 - now + 5;
    if (waitMs > MAX_RATE_LIMIT_WAIT_MS) {
      throw new UpstreamError(`Local rate limit reached for ${host}`, { status: 429, url });
    }
    await sleep(waitMs);
  }
}

/* ------------------------------------------------------------------ */
/* Response cache + in-flight de-duplication                           */
/* ------------------------------------------------------------------ */

const cache = new Map(); // url -> { expires, data }
const inFlight = new Map(); // url -> Promise<data>

function cacheGet(key) {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expires <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return entry.data;
}

function cacheSet(key, data, ttlMs) {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    // Map keeps insertion order, so the first key is the oldest entry.
    cache.delete(cache.keys().next().value);
  }
  cache.set(key, { expires: Date.now() + ttlMs, data });
}

function clearCache() {
  cache.clear();
}

/* ------------------------------------------------------------------ */
/* Core request                                                        */
/* ------------------------------------------------------------------ */

/** How long to wait before retry number `attempt` (0-based). */
function retryDelay(attempt, response) {
  const retryAfter = response && Number(response.headers.get('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(retryAfter * 1000, MAX_RETRY_DELAY_MS);
  }
  return Math.min(500 * 2 ** attempt, MAX_RETRY_DELAY_MS);
}

/** One logical request, including retries. Throws UpstreamError on failure. */
async function fetchJsonWithRetry(url, { timeoutMs, retries, headers }) {
  const safeUrl = redactUrl(url);
  const host = new URL(url).host;

  for (let attempt = 0; ; attempt++) {
    await acquireRateLimitSlot(host, safeUrl);

    let response;
    try {
      response = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': USER_AGENT, ...headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err.name === 'TimeoutError') {
        // Timeouts are not retried: a retry would double the user's wait.
        throw new UpstreamError(`Timed out after ${timeoutMs} ms`, { url: safeUrl, cause: err });
      }
      if (attempt < retries) {
        await sleep(retryDelay(attempt));
        continue;
      }
      throw new UpstreamError(`Network error: ${err.message}`, { url: safeUrl, cause: err });
    }

    if (!response.ok) {
      if (RETRYABLE_STATUSES.has(response.status) && attempt < retries) {
        await response.body?.cancel(); // free the connection before retrying
        await sleep(retryDelay(attempt, response));
        continue;
      }
      await response.body?.cancel();
      throw new UpstreamError(`HTTP ${response.status}`, { status: response.status, url: safeUrl });
    }

    try {
      return await response.json();
    } catch (err) {
      throw new UpstreamError('Invalid JSON in response', {
        status: response.status,
        url: safeUrl,
        cause: err,
      });
    }
  }
}

/**
 * GET a URL and parse the JSON body.
 *
 * @param {string} url
 * @param {object} [options]
 * @param {number} [options.timeoutMs=8000]   per-attempt timeout
 * @param {number} [options.retries=1]        extra attempts for 429/5xx/network errors
 * @param {number} [options.cacheTtlMs=600000] cache lifetime; 0 disables caching
 * @param {object} [options.headers]          extra request headers
 * @returns {Promise<any>} a private copy of the parsed JSON (safe for callers to mutate)
 */
async function getJson(url, options = {}) {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retries = DEFAULT_RETRIES,
    cacheTtlMs = DEFAULT_CACHE_TTL_MS,
    headers = {},
  } = options;

  if (cacheTtlMs > 0) {
    const cached = cacheGet(url);
    if (cached !== undefined) return structuredClone(cached);
  }

  // Share one upstream request between identical concurrent callers.
  let pending = inFlight.get(url);
  if (!pending) {
    pending = fetchJsonWithRetry(url, { timeoutMs, retries, headers })
      .then((data) => {
        if (cacheTtlMs > 0) cacheSet(url, data, cacheTtlMs);
        return data;
      })
      .finally(() => inFlight.delete(url));
    inFlight.set(url, pending);
  }

  const data = await pending;
  return structuredClone(data);
}

/**
 * Like Promise.all(items.map(fn)) but with at most `limit` calls running at
 * once, so fan-out requests (e.g. one photo lookup per GBIF result) do not
 * flood an upstream API. Results keep the input order; a rejection rejects
 * the whole call, so `fn` should catch errors it wants to tolerate.
 */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  }
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workerCount }, worker));
  return results;
}

module.exports = {
  getJson,
  mapLimit,
  buildUrl,
  redactUrl,
  clearCache,
  UpstreamError,
  USER_AGENT,
};
