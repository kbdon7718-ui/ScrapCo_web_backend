/*
 * Keep a Render free-plan service awake.
 *
 * Render puts a free web service to sleep after 15 minutes without incoming
 * requests, and the next request waits 30-60 seconds for it to wake. While the
 * service is running it calls its own public /health address (and its sibling
 * service's) every few minutes, which counts as traffic and prevents sleeping.
 *
 *   KEEP_ALIVE=0          turn this off
 *   KEEP_ALIVE_MS         ping interval in ms (default 8 minutes, max 14)
 *   KEEP_ALIVE_URLS       comma separated extra URLs to ping; replaces the sibling default
 *
 * Only active on Render (RENDER_EXTERNAL_URL is set there automatically), so local
 * development and tests never make network calls.
 */

const SIBLING_HEALTH_URLS = ['https://gd-10-0-backend-2.onrender.com/health'];
const DEFAULT_INTERVAL_MS = 8 * 60 * 1000;
const MAX_INTERVAL_MS = 14 * 60 * 1000;
const PING_TIMEOUT_MS = 60 * 1000;
const FIRST_PING_DELAY_MS = 60 * 1000;

function isHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch (_e) {
    return false;
  }
}

/** The addresses this service should ping. Empty when keep-alive does not apply. */
function keepAliveTargets(env = process.env) {
  const flag = String(env.KEEP_ALIVE ?? '').trim().toLowerCase();
  if (['0', 'false', 'off', 'no'].includes(flag)) return [];

  const own = String(env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
  const listed = env.KEEP_ALIVE_URLS;
  if (!own && listed == null) return [];

  const targets = [];
  if (own) targets.push(`${own}/health`);
  const extra = listed != null ? String(listed).split(',') : SIBLING_HEALTH_URLS;
  for (const raw of extra) {
    const url = raw.trim();
    if (url && isHttpUrl(url)) targets.push(url);
  }
  return [...new Set(targets)];
}

function keepAliveIntervalMs(env = process.env) {
  const n = Number(env.KEEP_ALIVE_MS);
  if (!Number.isFinite(n) || n < 1000) return DEFAULT_INTERVAL_MS;
  return Math.min(n, MAX_INTERVAL_MS);
}

async function pingOnce(url, fetchImpl = fetch) {
  const started = Date.now();
  try {
    const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(PING_TIMEOUT_MS) : undefined;
    const res = await fetchImpl(url, { headers: { 'user-agent': 'scrapco-keepalive' }, ...(signal ? { signal } : {}) });
    return { url, ok: res.ok, status: res.status, ms: Date.now() - started };
  } catch (e) {
    return { url, ok: false, status: 0, ms: Date.now() - started, error: e?.message || String(e) };
  }
}

/** Start the pinger. Returns a stop() function, or null when not applicable. */
function startKeepAlive({ env = process.env, fetchImpl = fetch, logger = console, setTimer = setInterval, setOnce = setTimeout } = {}) {
  const targets = keepAliveTargets(env);
  if (!targets.length) return null;
  const everyMs = keepAliveIntervalMs(env);

  const run = async () => {
    const results = await Promise.all(targets.map((url) => pingOnce(url, fetchImpl)));
    for (const r of results) {
      if (!r.ok) logger.warn(`[KEEPALIVE] ${r.url} failed status=${r.status}${r.error ? ` error=${r.error}` : ''} (${r.ms}ms)`);
    }
    return results;
  };

  const first = setOnce(() => run(), FIRST_PING_DELAY_MS);
  const timer = setTimer(() => run(), everyMs);
  if (first && first.unref) first.unref();
  if (timer && timer.unref) timer.unref();
  logger.log(`[KEEPALIVE] pinging ${targets.length} address(es) every ${Math.round(everyMs / 60000)} min`);
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}

module.exports = { keepAliveTargets, keepAliveIntervalMs, pingOnce, startKeepAlive };
