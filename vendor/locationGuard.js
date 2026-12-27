/**
 * vendor/locationGuard.js
 *
 * Safety checks for POST /api/vendor/location.
 *
 * That endpoint stores where a vendor is and the URL (`offer_url`) this server
 * later POSTs customer details to. Two things must hold:
 *   1. only the real vendor backend may register or change an offer_url
 *      (requests are signed with VENDOR_WEBHOOK_SECRET), and
 *   2. offer_url must point at the public internet, never at this server's own
 *      network (otherwise the dispatcher could be tricked into calling internal
 *      services: SSRF).
 *
 * Pure functions, no I/O, so they are easy to unit test.
 */

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** true for localhost, private ranges, link-local, metadata hosts and bare/internal names. */
function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan')) return true;
  if (!host.includes('.') && !host.includes(':')) return true; // bare names like "backend"

  const m = IPV4.exec(host);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local, cloud metadata (169.254.169.254)
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  if (host.includes(':')) {
    // IPv6 literal: block loopback, unspecified, unique-local, link-local and IPv4-mapped.
    if (host === '::1' || host === '::') return true;
    if (/^f[cd][0-9a-f]{2}:/.test(host)) return true;
    if (/^fe[89ab][0-9a-f]:/.test(host)) return true;
    if (host.startsWith('::ffff:')) return true;
    return false;
  }
  return false;
}

/**
 * Validate a vendor-supplied offer URL.
 * @param {string} raw
 * @param {{allowPrivate?: boolean}} [opts] allowPrivate: local development only
 * @returns {{ok: true, url: string} | {ok: false, error: string}}
 */
function validateOfferUrl(raw, { allowPrivate = false } = {}) {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    return { ok: false, error: 'offer_url must be a valid http(s) URL' };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    return { ok: false, error: 'offer_url must be a valid http(s) URL' };
  }
  if (u.username || u.password) return { ok: false, error: 'offer_url must not contain credentials' };
  if (!allowPrivate && isPrivateHost(u.hostname)) {
    return { ok: false, error: 'offer_url must be a public URL (localhost and private networks are not allowed)' };
  }
  return { ok: true, url: u.toString() };
}

/** Private/localhost URLs are only acceptable when explicitly enabled or when running locally. */
function allowPrivateOfferUrls(env = process.env) {
  if (String(env.ALLOW_LOCAL_OFFER_URLS || '').toLowerCase() === 'true') return true;
  const mode = String(env.NODE_ENV || '').toLowerCase();
  return mode === 'development' || mode === 'test';
}

/** Valid latitude / longitude pair? */
function validCoords(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

/**
 * Decide whether a location request may proceed.
 *  - signature present and valid      -> { allow: true,  signed: true }
 *  - signature present but invalid    -> { allow: false, status: 401 }
 *  - no signature                     -> allowed as a legacy "unsigned ping" unless
 *                                        ALLOW_UNSIGNED_VENDOR_LOCATION=false.
 * Unsigned pings may only refresh coordinates of an already registered vendor;
 * the caller must not let them create vendors or change offer_url.
 *
 * @param {{ headers: object }} req
 * @param {(req: object) => {ok: boolean, error?: string}} verifySignature
 */
function authorizeLocation(req, verifySignature, env = process.env) {
  const hasSignature = Boolean(req.headers && req.headers['x-scrapco-signature']);
  if (hasSignature) {
    const sig = verifySignature(req);
    if (!sig.ok) return { allow: false, status: 401, signed: false, error: sig.error || 'Invalid signature' };
    return { allow: true, signed: true };
  }
  if (String(env.ALLOW_UNSIGNED_VENDOR_LOCATION || '').toLowerCase() === 'false') {
    return { allow: false, status: 401, signed: false, error: 'Missing x-scrapco-signature header' };
  }
  return { allow: true, signed: false };
}

module.exports = { isPrivateHost, validateOfferUrl, allowPrivateOfferUrls, validCoords, authorizeLocation };
