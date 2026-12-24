const { createServiceClient } = require('../supabase/client');
const { signedPhotosByPickup } = require('./media');

/*
 * Radius broadcast dispatch
 * -------------------------
 * A pickup is offered to every available vendor inside a search ring at the
 * same time. Rings grow 2 -> 5 -> 20 -> 50 -> 100 -> 200 -> 500 -> 1000 km.
 *
 *  - The first vendor to accept gets the pickup; the offer is withdrawn from
 *    everyone else in that ring.
 *  - When every vendor in the ring has rejected, or the ring's window (2 min)
 *    runs out, the next ring is tried. Vendors already offered are not asked
 *    again for the same pickup.
 *  - A ring with no new vendors is skipped immediately (no waiting).
 *  - A pickup without GPS cannot be ranked by distance, so it is offered to all
 *    available vendors in a single round.
 *
 * All state is stored in `pickup_offers` and `pickups.dispatch_wave`, so a
 * server restart resumes cleanly (the sweeper advances expired rings).
 */

const DEFAULT_RADII_KM = [2, 5, 20, 50, 100, 200, 500, 1000];

function parseRadii(raw) {
  if (!raw) return DEFAULT_RADII_KM;
  const list = String(raw)
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => a - b);
  return list.length ? list : DEFAULT_RADII_KM;
}

const RADII_KM = parseRadii(process.env.DISPATCH_RADII_KM);
const WAVE_WINDOW_MS = Number(process.env.DISPATCH_WAVE_MS) || 2 * 60 * 1000;
// Small allowance for clock differences between servers when a vendor accepts
// right at the end of the window.
const ACCEPT_GRACE_MS = 5000;

let sweeperTimer = null;

function statusFindingVendor() { return 'FINDING_VENDOR'; }
function statusAssigned() { return 'ASSIGNED'; }
function statusOnTheWay() { return 'ON_THE_WAY'; }
function statusNoVendorAvailable() { return 'NO_VENDOR_AVAILABLE'; }
function statusCancelled() { return 'CANCELLED'; }
function statusCompleted() { return 'COMPLETED'; }

function isTerminalStatus(status) {
  return (
    status === statusAssigned() ||
    status === statusOnTheWay() ||
    status === statusCancelled() ||
    status === statusCompleted()
  );
}

function vendorIdOf(v) {
  const raw = v?.vendor_id || v?.vendor_ref || v?.id || 'unknown';
  return raw != null ? String(raw).trim() : 'unknown';
}

function offerUrlOf(v) {
  const raw = v?.offer_url || v?.endpoint || v?.endpoint_offer_url || null;
  if (!raw) return null;

  const trimmed = typeof raw === 'string' ? raw.trim() : raw;
  if (!trimmed) return null;

  // Vendor Backend expects offers at POST /api/offer (SSE fanout happens there).
  // If the stored URL is already the full offer endpoint, keep it.
  // Otherwise, treat it as a base URL and force the /api/offer path.
  try {
    const u = new URL(trimmed);
    const normalizedPath = String(u.pathname || '').replace(/\/+$/, '');
    if (normalizedPath === '/api/offer') return u.toString();
    u.pathname = '/api/offer';
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    // Fall back to raw (validation will likely reject it if malformed)
    return typeof trimmed === 'string' ? trimmed : raw;
  }
}

// Vendor backend endpoint that removes an offer from a vendor's screen.
function withdrawUrlOf(v) {
  const offerUrl = offerUrlOf(v);
  if (!offerUrl) return null;
  try {
    const u = new URL(offerUrl);
    u.pathname = '/api/vendor/offer/withdraw';
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}

async function fetchScrapSummary(supabase, pickupId) {
  // Optional enrichment: build a human-readable summary for the vendor UI.
  try {
    const { data, error } = await supabase
      .from('pickups')
      .select('id,pickup_items(estimated_quantity,scrap_type_id,scrap_types(name))')
      .eq('id', pickupId)
      .maybeSingle();

    if (error || !data) return null;
    const items = data.pickup_items || [];
    if (!Array.isArray(items) || items.length === 0) return null;

    const parts = items
      .map((it) => {
        const name = it?.scrap_types?.name || it?.scrap_type_id || 'Unknown';
        const qty = it?.estimated_quantity;
        if (qty == null || qty === '') return String(name);
        return `${name}: ${qty}`;
      })
      .filter(Boolean);

    return parts.length ? parts.join(', ') : null;
  } catch {
    return null;
  }
}

// Structured offer details for the vendor app: readable scrap types, estimated
// weight, customer display name/e-mail and address. Best effort: any failure
// returns an empty object so the offer is still sent.
async function fetchOfferDetails(supabase, pickup) {
  const details = {};
  try {
    const { data } = await supabase
      .from('pickups')
      .select('id,customer_id,address,time_slot,pickup_items(estimated_quantity,scrap_type_id,scrap_types(*))')
      .eq('id', pickup.id)
      .maybeSingle();

    const items = Array.isArray(data?.pickup_items) ? data.pickup_items : [];
    if (items.length) {
      const isUnit = (it) => it?.scrap_types?.unit === 'unit';
      // Per-item scrap (AC, laptop, bike...) is shown as a count, never added to the kg total.
      const label = (it) => {
        const name = it?.scrap_types?.name;
        if (!name) return null;
        const n = Number(it?.estimated_quantity);
        return isUnit(it) && Number.isFinite(n) && n > 0 ? `${name} × ${n}` : name;
      };
      details.pickup_items = items.map((it) => ({
        scrap_type_id: it?.scrap_type_id || null,
        scrap_type_name: label(it),
        estimated_quantity: isUnit(it) ? null : it?.estimated_quantity ?? null,
        unit: isUnit(it) ? 'unit' : 'kg',
        count: isUnit(it) ? it?.estimated_quantity ?? null : null,
      }));
      const names = [...new Set(items.map(label).filter(Boolean))];
      if (names.length) {
        details.scrap_type = names.join(', ');
        details.scrap_types = names;
      }
      const qtys = items.filter((it) => !isUnit(it)).map((it) => Number(it?.estimated_quantity)).filter((n) => Number.isFinite(n));
      if (qtys.length) {
        const total = qtys.reduce((a, b) => a + b, 0);
        details.estimated_quantity = total;
        details.estimated_weight = total;
      }
    }

    const address = data?.address || pickup.address;
    if (address) details.address = String(address);
    if (data?.time_slot || pickup.time_slot) details.time_slot = data?.time_slot || pickup.time_slot;

    const customerId = data?.customer_id || pickup.customer_id;
    if (customerId) {
      const { data: profile } = await supabase
        .from('profiles')
        .select('full_name,email,phone')
        .eq('id', customerId)
        .maybeSingle();
      let email = profile?.email || null;
      if (!email) {
        try {
          const { data: authUser } = await supabase.auth.admin.getUserById(customerId);
          email = authUser?.user?.email || null;
        } catch {
          // ignore
        }
      }
      if (profile?.full_name) details.customer_name = String(profile.full_name);
      if (email) details.customer_email = String(email);
      if (profile?.phone) details.customer_phone = String(profile.phone);
    }
  } catch (e) {
    console.warn('[DISPATCH] offer_details_failed', e?.message || e);
  }
  return details;
}

// Vendor backends on free hosting sleep when idle and need ~15-30s to wake up.
// Allow for that and retry once on a network error / timeout before giving up.
const OFFER_TIMEOUT_MS = Number(process.env.VENDOR_OFFER_TIMEOUT_MS) || 30000;

function fetchWithTimeout(url, options, timeoutMs) {
  const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
  return fetch(url, { ...options, ...(signal ? { signal } : {}) });
}

async function postOfferWithRetry(url, options) {
  try {
    return await fetchWithTimeout(url, options, OFFER_TIMEOUT_MS);
  } catch (first) {
    console.warn(`[DISPATCH] http_retry url=${url} error=${first?.message || String(first)}`);
    return fetchWithTimeout(url, options, OFFER_TIMEOUT_MS);
  }
}

function validateOfferUrl(url) {
  if (!url) return { ok: false, reason: 'missing' };
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }

  if (!/^https?:$/.test(parsed.protocol)) return { ok: false, reason: 'not_http' };
  const host = (parsed.hostname || '').toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return { ok: false, reason: 'localhost' };
  return { ok: true, reason: null };
}

function nowIso() {
  return new Date().toISOString();
}

function vendorHeaders() {
  const headers = { 'content-type': 'application/json' };
  const vendorApiToken = process.env.VENDOR_API_TOKEN;
  // Guard against accidentally shipping placeholder tokens.
  if (vendorApiToken && String(vendorApiToken).trim() && String(vendorApiToken).trim() !== 'change_me') {
    headers['authorization'] = `Bearer ${String(vendorApiToken).trim()}`;
  }
  return headers;
}

async function recordVendorRejection(supabase, pickupId, vendorRef) {
  // History only (best effort): if the table doesn't exist yet, do not fail the request.
  try {
    const { error } = await supabase
      .from('pickup_vendor_rejections')
      .upsert([{ pickup_id: pickupId, vendor_ref: String(vendorRef), rejected_at: nowIso() }], {
        onConflict: 'pickup_id,vendor_ref',
      });

    if (error && !/relation .*pickup_vendor_rejections.* does not exist/i.test(error.message || '')) {
      console.warn('[DISPATCH] rejected_vendor_record_failed', error.message || error);
    }
  } catch {
    // ignore
  }
}

function haversineDistanceKm(lat1, lon1, lat2, lon2) {
  function toRad(v) { return (v * Math.PI) / 180; }
  const R = 6371; // km
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function coordsOf(lat, lng) {
  const la = Number(lat);
  const lo = Number(lng);
  if (lat == null || lng == null || !Number.isFinite(la) || !Number.isFinite(lo)) return null;
  if (la === 0 && lo === 0) return null;
  return { lat: la, lng: lo };
}

function pickupCoords(p) {
  return coordsOf(p?.latitude ?? p?.lat, p?.longitude ?? p?.lon ?? p?.lng);
}

function vendorCoords(v) {
  return coordsOf(v?.last_latitude ?? v?.latitude ?? v?.lat, v?.last_longitude ?? v?.longitude ?? v?.lon ?? v?.lng);
}

async function fetchPickup(supabase, pickupId) {
  const { data, error } = await supabase.from('pickups').select('*').eq('id', pickupId).maybeSingle();
  if (error) throw error;
  return data;
}

async function fetchVendors(supabase) {
  const { data, error } = await supabase.from('vendor_backends').select('*').limit(1000);
  if (error) {
    console.warn('[DISPATCH] vendor_backends_query failed:', error.message || error);
    return [];
  }
  // Vendors who switched themselves to "Offline" in the vendor app are skipped.
  // A missing/null flag counts as available so older rows keep working.
  const all = Array.isArray(data) ? data : [];
  return all.filter((v) => v?.is_available !== false);
}

// Vendors the customer released from this order; they are never offered it again.
async function fetchBlockedRefs(supabase, pickupId) {
  try {
    const { data, error } = await supabase.from('pickup_vendor_blocks').select('vendor_ref').eq('pickup_id', pickupId);
    if (error) return new Set();
    return new Set((data || []).map((r) => String(r.vendor_ref)));
  } catch {
    return new Set();
  }
}

async function fetchVendorsByRef(supabase, refs) {
  if (!refs.length) return [];
  const { data } = await supabase.from('vendor_backends').select('*').in('vendor_id', refs);
  return Array.isArray(data) ? data : [];
}

// Serialise dispatch work per pickup inside this process (accept, reject and
// the sweeper can fire at the same moment). The database guards below make
// state changes safe across processes as well.
const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return run;
}

async function sendOfferToVendor(vendor, pickup, prepared, ttlSeconds) {
  const url = offerUrlOf(vendor);
  const vendorId = vendorIdOf(vendor);

  const urlCheck = validateOfferUrl(url);
  if (!urlCheck.ok) {
    // Allow localhost during local development
    if (!(process.env.NODE_ENV !== 'production' && String(url).includes('localhost'))) {
      throw new Error(`Invalid offer_url for vendor ${vendorId}: ${urlCheck.reason}`);
    }
  }

  const requestId = String(pickup.id);
  const coords = pickupCoords(pickup);
  const body = {
    ...prepared.details,
    // Vendor backend SSE system expects these exact fields
    vendor_id: vendorId,
    request_id: requestId,
    // Back-compat / convenience: some vendor clients expect pickupId
    pickupId: requestId,
    pickup_id: requestId,
    latitude: coords ? coords.lat : null,
    longitude: coords ? coords.lng : null,
    ttl_seconds: ttlSeconds,
    ...(prepared.scrapSummary ? { scrap_summary: prepared.scrapSummary } : {}),
  };

  const started = Date.now();
  const resp = await postOfferWithRetry(url, { method: 'POST', headers: vendorHeaders(), body: JSON.stringify(body) });
  const elapsedMs = Date.now() - started;
  if (!resp.ok) {
    const txt = await resp.text().catch(() => '');
    throw new Error(`Vendor responded ${resp.status}: ${String(txt || '').slice(0, 300)}`);
  }
  console.log(`[DISPATCH] offer_sent pickupId=${pickup.id} vendor_id=${vendorId} elapsedMs=${elapsedMs}`);
  return true;
}

// Remove an offer from vendors' screens (best effort, never blocks dispatch).
async function withdrawFromVendors(supabase, pickupId, vendorRefs) {
  const refs = [...new Set((vendorRefs || []).map(String))].filter(Boolean);
  if (!refs.length) return;
  try {
    const vendors = await fetchVendorsByRef(supabase, refs);
    await Promise.allSettled(
      vendors.map(async (v) => {
        const url = withdrawUrlOf(v);
        if (!url) return;
        const resp = await fetchWithTimeout(
          url,
          { method: 'POST', headers: vendorHeaders(), body: JSON.stringify({ vendor_id: vendorIdOf(v), request_id: String(pickupId) }) },
          15000
        );
        if (!resp.ok) console.warn(`[DISPATCH] withdraw_failed pickupId=${pickupId} vendor_id=${vendorIdOf(v)} status=${resp.status}`);
      })
    );
    console.log(`[DISPATCH] offers_withdrawn pickupId=${pickupId} count=${refs.length}`);
  } catch (e) {
    console.warn('[DISPATCH] withdraw_error', e?.message || e);
  }
}

// Tell one vendor about a change (push notification + in-app notice).
// Best effort: never blocks or fails the caller.
function notifyVendor(supabase, vendorRef, { title, body, requestId }) {
  (async () => {
    try {
      const [v] = await fetchVendorsByRef(supabase, [String(vendorRef)]);
      const offerUrl = v ? offerUrlOf(v) : null;
      if (!offerUrl) return;
      const u = new URL(offerUrl);
      u.pathname = '/api/vendor/notify';
      u.search = '';
      await fetchWithTimeout(
        u.toString(),
        {
          method: 'POST',
          headers: vendorHeaders(),
          body: JSON.stringify({ vendor_id: String(vendorRef), title, body, request_id: requestId, tag: `${title}-${requestId}` }),
        },
        15000
      );
    } catch (e) {
      console.warn('[DISPATCH] notify_vendor_failed', e?.message || e);
    }
  })();
}

// Close the current ring (if any) and open the next ring that has vendors.
// `expectedWave` is the ring the caller believes is current (null = none yet);
// if another worker already moved on, this call does nothing.
async function startNextWave(supabase, pickupId, expectedWave) {
  const pickup = await fetchPickup(supabase, pickupId);
  if (!pickup || pickup.status !== statusFindingVendor()) return;

  const currentWave = pickup.dispatch_wave == null ? null : Number(pickup.dispatch_wave);
  if (currentWave !== expectedWave) {
    console.log(`[DISPATCH] wave_skip_stale pickupId=${pickupId} expected=${expectedWave} current=${currentWave}`);
    return;
  }

  // Close the ring that is ending: whoever did not answer is timed out.
  if (currentWave != null) {
    const { data: expired } = await supabase
      .from('pickup_offers')
      .update({ status: 'expired', responded_at: nowIso() })
      .eq('pickup_id', pickupId)
      .eq('status', 'offered')
      .select('vendor_ref');
    const expiredRefs = (expired || []).map((r) => r.vendor_ref);
    if (expiredRefs.length) withdrawFromVendors(supabase, pickupId, expiredRefs);
  }

  const { data: previous } = await supabase.from('pickup_offers').select('vendor_ref').eq('pickup_id', pickupId);
  const alreadyOffered = new Set((previous || []).map((r) => String(r.vendor_ref)));
  for (const ref of await fetchBlockedRefs(supabase, pickupId)) alreadyOffered.add(ref);
  const vendors = (await fetchVendors(supabase)).filter((v) => !alreadyOffered.has(vendorIdOf(v)));

  const origin = pickupCoords(pickup);
  const withDistance = vendors.map((v) => {
    const vc = vendorCoords(v);
    const distanceKm = origin && vc ? haversineDistanceKm(origin.lat, origin.lng, vc.lat, vc.lng) : null;
    return { vendor: v, distanceKm };
  });

  // Rings to try from here. Without pickup GPS there is one round for everyone.
  const rings = origin
    ? RADII_KM.map((radiusKm, index) => ({ index, radiusKm })).filter((r) => r.index > (currentWave ?? -1))
    : currentWave == null
      ? [{ index: 0, radiusKm: null }]
      : [];

  let claimedWave = currentWave;
  let prepared = null;
  const tried = new Set();

  for (const ring of rings) {
    const candidates = withDistance.filter(
      (c) =>
        !tried.has(vendorIdOf(c.vendor)) &&
        (ring.radiusKm == null || (c.distanceKm != null && c.distanceKm <= ring.radiusKm))
    );
    if (!candidates.length) {
      console.log(`[DISPATCH] ring_empty pickupId=${pickupId} radiusKm=${ring.radiusKm}`);
      continue;
    }

    // Claim the ring atomically: only succeeds if nobody else advanced meanwhile.
    const expiresAt = new Date(Date.now() + WAVE_WINDOW_MS).toISOString();
    let claim = supabase
      .from('pickups')
      .update({
        dispatch_wave: ring.index,
        dispatch_radius_km: ring.radiusKm,
        assigned_vendor_ref: null,
        assignment_expires_at: expiresAt,
      })
      .eq('id', pickupId)
      .eq('status', statusFindingVendor());
    claim = claimedWave == null ? claim.is('dispatch_wave', null) : claim.eq('dispatch_wave', claimedWave);
    const { data: claimed, error: claimErr } = await claim.select('id').maybeSingle();
    if (claimErr) throw claimErr;
    if (!claimed) {
      console.log(`[DISPATCH] wave_claim_lost pickupId=${pickupId} ring=${ring.radiusKm}`);
      return;
    }
    claimedWave = ring.index;

    const rows = candidates.map((c) => ({
      pickup_id: pickupId,
      vendor_ref: vendorIdOf(c.vendor),
      wave: ring.index,
      radius_km: ring.radiusKm,
      distance_km: c.distanceKm == null ? null : Math.round(c.distanceKm * 100) / 100,
      status: 'offered',
      offered_at: nowIso(),
      expires_at: expiresAt,
      responded_at: null,
    }));
    const { error: insErr } = await supabase.from('pickup_offers').upsert(rows, { onConflict: 'pickup_id,vendor_ref' });
    if (insErr) throw insErr;
    for (const c of candidates) tried.add(vendorIdOf(c.vendor));

    console.log(
      `[DISPATCH] wave_open pickupId=${pickupId} ring=${ring.radiusKm == null ? 'all' : ring.radiusKm + 'km'} vendors=${candidates.length} expiresAt=${expiresAt}`
    );

    if (!prepared) {
      const [scrapSummary, details, photos] = await Promise.all([
        fetchScrapSummary(supabase, pickupId),
        fetchOfferDetails(supabase, pickup),
        signedPhotosByPickup(supabase, [pickupId], 6 * 3600),
      ]);
      const list = photos.get(String(pickupId)) || [];
      if (list.length) details.photos = list.map((p) => p.url);
      if (pickup.expected_amount != null) details.expected_amount = Number(pickup.expected_amount);
      prepared = { scrapSummary, details };
    }

    const ttlSeconds = Math.round(WAVE_WINDOW_MS / 1000);
    const results = await Promise.allSettled(candidates.map((c) => sendOfferToVendor(c.vendor, pickup, prepared, ttlSeconds)));
    const failedRefs = [];
    results.forEach((r, i) => {
      if (r.status === 'rejected') {
        const ref = vendorIdOf(candidates[i].vendor);
        failedRefs.push(ref);
        console.warn(`[DISPATCH] offer_failed pickupId=${pickupId} vendor_id=${ref} error=${r.reason?.message || r.reason}`);
      }
    });
    if (failedRefs.length) {
      await supabase
        .from('pickup_offers')
        .update({ status: 'failed', responded_at: nowIso() })
        .eq('pickup_id', pickupId)
        .eq('status', 'offered')
        .in('vendor_ref', failedRefs);
    }

    const delivered = candidates.length - failedRefs.length;
    if (delivered > 0) {
      // Start the decision window from delivery, not from before a possibly
      // slow (cold-start) HTTP call.
      const deliveredExpiry = new Date(Date.now() + WAVE_WINDOW_MS).toISOString();
      await supabase
        .from('pickups')
        .update({ assignment_expires_at: deliveredExpiry })
        .eq('id', pickupId)
        .eq('status', statusFindingVendor())
        .eq('dispatch_wave', ring.index);
      await supabase
        .from('pickup_offers')
        .update({ expires_at: deliveredExpiry })
        .eq('pickup_id', pickupId)
        .eq('status', 'offered')
        .eq('wave', ring.index);
      console.log(`[DISPATCH] wave_live pickupId=${pickupId} ring=${ring.radiusKm == null ? 'all' : ring.radiusKm + 'km'} delivered=${delivered}`);
      return;
    }
    // Nobody in this ring could be reached: move on straight away.
  }

  // Every ring tried.
  await supabase
    .from('pickups')
    .update({ status: statusNoVendorAvailable(), assigned_vendor_ref: null, assignment_expires_at: null })
    .eq('id', pickupId)
    .eq('status', statusFindingVendor());
  console.log(`[DISPATCH] no_vendor_available pickupId=${pickupId}`);
}

/**
 * Start (or restart) dispatch for a pickup from the smallest ring.
 * Used after booking and when the customer taps "Find a partner again".
 */
async function dispatchPickup(pickupId) {
  return withLock(String(pickupId), () => restartDispatch(createServiceClient(), pickupId));
}

// Fresh search from the smallest ring. Caller must hold the pickup lock.
async function restartDispatch(supabase, pickupId) {
  console.log(`[DISPATCH] dispatch_start pickupId=${pickupId}`);

  const pickup = await fetchPickup(supabase, pickupId);
  if (!pickup) {
    console.warn(`[DISPATCH] pickup_not_found pickupId=${pickupId}`);
    return;
  }
  if (isTerminalStatus(pickup.status)) {
    console.log(`[DISPATCH] dispatch_ignored_terminal pickupId=${pickupId} status=${pickup.status}`);
    return;
  }

  // Forget earlier rounds so every vendor (except released ones) can be asked again.
  const { data: open } = await supabase
    .from('pickup_offers')
    .select('vendor_ref')
    .eq('pickup_id', pickupId)
    .eq('status', 'offered');
  const openRefs = (open || []).map((r) => r.vendor_ref);
  await supabase.from('pickup_offers').delete().eq('pickup_id', pickupId);
  if (openRefs.length) withdrawFromVendors(supabase, pickupId, openRefs);

  const { data: reset, error } = await supabase
    .from('pickups')
    .update({
      status: statusFindingVendor(),
      dispatch_wave: null,
      dispatch_radius_km: null,
      assigned_vendor_ref: null,
      assignment_expires_at: null,
    })
    .eq('id', pickupId)
    .in('status', ['REQUESTED', statusNoVendorAvailable(), statusFindingVendor()])
    .select('id')
    .maybeSingle();
  if (error) throw error;
  if (!reset) return;

  await startNextWave(supabase, pickupId, null);
}

const OPEN_STATUSES = [statusFindingVendor(), statusNoVendorAvailable()];

// Give an open order to one vendor (board "Accept", or the customer picking a
// price offer). First caller wins; open popup offers are withdrawn from others.
async function assignVendorUnlocked(supabase, pickupId, vendorRef, { agreedAmount = null, bidId = null } = {}) {
  const pickup = await fetchPickup(supabase, pickupId);
  if (!pickup || !OPEN_STATUSES.includes(pickup.status)) return null;
  if ((await fetchBlockedRefs(supabase, pickupId)).has(vendorRef)) return null;

  const { data, error } = await supabase
    .from('pickups')
    .update({
      status: statusAssigned(),
      assigned_vendor_ref: vendorRef,
      assignment_expires_at: null,
      agreed_amount: agreedAmount,
    })
    .eq('id', pickupId)
    .in('status', OPEN_STATUSES)
    .select('id,status,assigned_vendor_ref,agreed_amount')
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;

  const now = nowIso();
  const { data: others } = await supabase
    .from('pickup_offers')
    .update({ status: 'withdrawn', responded_at: now })
    .eq('pickup_id', pickupId)
    .eq('status', 'offered')
    .select('vendor_ref');
  withdrawFromVendors(
    supabase,
    pickupId,
    (others || []).map((r) => r.vendor_ref).filter((ref) => String(ref) !== vendorRef)
  );

  // Price offers: the chosen one is accepted, every other pending one declined.
  if (bidId) {
    await supabase.from('pickup_bids').update({ status: 'accepted', updated_at: now }).eq('id', bidId);
    notifyVendor(supabase, vendorRef, {
      title: 'Customer accepted your offer',
      body: `${agreedAmount ? `₹${Math.round(agreedAmount).toLocaleString('en-IN')} · ` : ''}The pickup is in your Active list.`,
      requestId: pickupId,
    });
  }
  await supabase
    .from('pickup_bids')
    .update({ status: 'declined', updated_at: now })
    .eq('pickup_id', pickupId)
    .eq('status', 'pending');

  console.log(`[DISPATCH] assigned pickupId=${pickupId} vendor_id=${vendorRef} agreed=${agreedAmount ?? '-'}`);
  return data;
}

function assignVendor(pickupId, vendorRef, options) {
  const ref = String(vendorRef || '').trim();
  if (!pickupId || !ref) return Promise.resolve(null);
  return withLock(String(pickupId), () => assignVendorUnlocked(createServiceClient(), pickupId, ref, options));
}

/**
 * Customer does not want the assigned partner (before the trip starts).
 * That vendor is blocked for this order, other vendors' declined price
 * offers become open again, and the search restarts from the smallest ring.
 */
function releaseVendor(pickupId) {
  return withLock(String(pickupId), async () => {
    const supabase = createServiceClient();
    const pickup = await fetchPickup(supabase, pickupId);
    if (!pickup || pickup.status !== statusAssigned() || !pickup.assigned_vendor_ref) return null;
    const released = String(pickup.assigned_vendor_ref);

    await supabase
      .from('pickup_vendor_blocks')
      .upsert([{ pickup_id: pickupId, vendor_ref: released }], { onConflict: 'pickup_id,vendor_ref' });

    const { data, error } = await supabase
      .from('pickups')
      .update({ status: statusFindingVendor(), assigned_vendor_ref: null, assignment_expires_at: null, agreed_amount: null })
      .eq('id', pickupId)
      .eq('status', statusAssigned())
      .eq('assigned_vendor_ref', released)
      .select('id')
      .maybeSingle();
    if (error) throw error;
    if (!data) return null;

    const now = nowIso();
    await supabase
      .from('pickup_bids')
      .update({ status: 'withdrawn', updated_at: now })
      .eq('pickup_id', pickupId)
      .eq('vendor_ref', released);
    await supabase
      .from('pickup_bids')
      .update({ status: 'pending', updated_at: now })
      .eq('pickup_id', pickupId)
      .eq('status', 'declined');

    console.log(`[DISPATCH] vendor_released pickupId=${pickupId} vendor_id=${released}`);
    notifyVendor(supabase, released, {
      title: 'Customer chose another partner',
      body: 'You do not need to go for this pickup.',
      requestId: pickupId,
    });
    await restartDispatch(supabase, pickupId);
    return { released };
  });
}

/** Move to the next ring if `expectedWave` is still the current one. */
function advanceWave(pickupId, expectedWave) {
  return withLock(String(pickupId), () => startNextWave(createServiceClient(), pickupId, expectedWave));
}

async function confirmVendorAcceptance(pickupId, assignedVendorRef) {
  const vendorRef = String(assignedVendorRef || '').trim();
  if (!pickupId || !vendorRef) return null;

  return withLock(String(pickupId), async () => {
    const supabase = createServiceClient();
    const pickup = await fetchPickup(supabase, pickupId);
    if (!pickup || pickup.status !== statusFindingVendor()) return null;

    const { data: offer } = await supabase
      .from('pickup_offers')
      .select('status,expires_at')
      .eq('pickup_id', pickupId)
      .eq('vendor_ref', vendorRef)
      .maybeSingle();

    const now = Date.now();
    const offerOpen =
      offer && offer.status === 'offered' && (!offer.expires_at || new Date(offer.expires_at).getTime() + ACCEPT_GRACE_MS >= now);
    // Offers sent one-by-one before this version was deployed.
    const legacyOpen =
      !offer &&
      String(pickup.assigned_vendor_ref || '') === vendorRef &&
      pickup.assignment_expires_at &&
      new Date(pickup.assignment_expires_at).getTime() + ACCEPT_GRACE_MS >= now;
    if (!offerOpen && !legacyOpen) return null;
    if ((await fetchBlockedRefs(supabase, pickupId)).has(vendorRef)) return null;

    // First accept wins: the status check makes this atomic. Accepting the
    // request means accepting the customer's price, if they set one.
    const { data, error } = await supabase
      .from('pickups')
      .update({
        status: statusAssigned(),
        assigned_vendor_ref: vendorRef,
        assignment_expires_at: null,
        ...(pickup.expected_amount != null ? { agreed_amount: pickup.expected_amount } : {}),
      })
      .eq('id', pickupId)
      .eq('status', statusFindingVendor())
      .select('id,status,assigned_vendor_ref')
      .maybeSingle();
    if (error) throw error;
    if (!data) return null;

    await supabase
      .from('pickup_offers')
      .update({ status: 'accepted', responded_at: nowIso() })
      .eq('pickup_id', pickupId)
      .eq('vendor_ref', vendorRef);

    const { data: others } = await supabase
      .from('pickup_offers')
      .update({ status: 'withdrawn', responded_at: nowIso() })
      .eq('pickup_id', pickupId)
      .eq('status', 'offered')
      .select('vendor_ref');
    withdrawFromVendors(supabase, pickupId, (others || []).map((r) => r.vendor_ref));
    await supabase
      .from('pickup_bids')
      .update({ status: 'declined', updated_at: nowIso() })
      .eq('pickup_id', pickupId)
      .eq('status', 'pending');

    console.log(`[DISPATCH] accepted pickupId=${pickupId} vendor_id=${vendorRef} withdrawn=${(others || []).length}`);
    return data;
  });
}

async function handleVendorRejection(pickupId, assignedVendorRef) {
  const vendorRef = String(assignedVendorRef || '').trim();
  if (!pickupId || !vendorRef) return null;

  return withLock(String(pickupId), async () => {
    const supabase = createServiceClient();
    await recordVendorRejection(supabase, pickupId, vendorRef);

    const pickup = await fetchPickup(supabase, pickupId);
    if (!pickup || pickup.status !== statusFindingVendor()) return null;
    const currentWave = pickup.dispatch_wave == null ? null : Number(pickup.dispatch_wave);

    const { data: rejected } = await supabase
      .from('pickup_offers')
      .update({ status: 'rejected', responded_at: nowIso() })
      .eq('pickup_id', pickupId)
      .eq('vendor_ref', vendorRef)
      .eq('status', 'offered')
      .select('wave')
      .maybeSingle();

    if (!rejected) {
      // Offer sent one-by-one before this version was deployed.
      if (currentWave == null && String(pickup.assigned_vendor_ref || '') === vendorRef) {
        await supabase.from('pickup_offers').upsert(
          [{ pickup_id: pickupId, vendor_ref: vendorRef, wave: -1, status: 'rejected', responded_at: nowIso() }],
          { onConflict: 'pickup_id,vendor_ref' }
        );
        await startNextWave(supabase, pickupId, null);
        return { advanced: true, legacy: true };
      }
      return null; // late or unknown rejection
    }

    // Still waiting on someone in this ring?
    const { data: open } = await supabase
      .from('pickup_offers')
      .select('vendor_ref')
      .eq('pickup_id', pickupId)
      .eq('status', 'offered')
      .limit(1);
    if (open && open.length) return { waiting: true };

    console.log(`[DISPATCH] ring_all_rejected pickupId=${pickupId} ring=${pickup.dispatch_radius_km == null ? 'all' : pickup.dispatch_radius_km + 'km'}`);
    await startNextWave(supabase, pickupId, currentWave);
    return { advanced: true };
  });
}

/** Customer cancelled: take the request off every vendor's screen and tell the assigned partner. */
async function cancelDispatch(pickupId, assignedVendorRef = null) {
  return withLock(String(pickupId), async () => {
    const supabase = createServiceClient();
    if (assignedVendorRef) {
      notifyVendor(supabase, assignedVendorRef, {
        title: 'Pickup cancelled by the customer',
        body: 'You do not need to go for this pickup.',
        requestId: pickupId,
      });
    }
    const { data } = await supabase
      .from('pickup_offers')
      .update({ status: 'withdrawn', responded_at: nowIso() })
      .eq('pickup_id', pickupId)
      .eq('status', 'offered')
      .select('vendor_ref');
    await supabase
      .from('pickup_bids')
      .update({ status: 'withdrawn', updated_at: nowIso() })
      .eq('pickup_id', pickupId)
      .eq('status', 'pending');
    await withdrawFromVendors(supabase, pickupId, (data || []).map((r) => r.vendor_ref));
  });
}

async function sweepExpiredOffersOnce() {
  const supabase = createServiceClient();
  const now = nowIso();

  // Rings whose window has run out.
  const { data, error } = await supabase
    .from('pickups')
    .select('id,dispatch_wave,assignment_expires_at,status')
    .eq('status', statusFindingVendor())
    .not('assignment_expires_at', 'is', null)
    .lt('assignment_expires_at', now)
    .limit(50);
  if (error) {
    console.warn('Dispatcher sweeper query failed:', error.message || error);
    return;
  }

  // Searches that never got going (e.g. the server restarted mid-dispatch).
  const stuckBefore = new Date(Date.now() - 60 * 1000).toISOString();
  const { data: stuck } = await supabase
    .from('pickups')
    .select('id,dispatch_wave,status')
    .eq('status', statusFindingVendor())
    .is('assignment_expires_at', null)
    .lt('created_at', stuckBefore)
    .limit(20);

  for (const p of [...(data || []), ...(stuck || [])]) {
    try {
      await advanceWave(p.id, p.dispatch_wave == null ? null : Number(p.dispatch_wave));
    } catch (e) {
      console.warn('Dispatcher sweeper failed for pickup', p.id, e?.message || e);
    }
  }
}

function startDispatcherSweeper() {
  if (sweeperTimer) return;
  sweeperTimer = setInterval(() => {
    sweepExpiredOffersOnce().catch((e) => console.warn('Dispatcher sweeper error', e?.message || e));
  }, 10 * 1000);
}

module.exports = {
  dispatchPickup,
  confirmVendorAcceptance,
  handleVendorRejection,
  cancelDispatch,
  assignVendor,
  releaseVendor,
  OPEN_STATUSES,
  startDispatcherSweeper,
  // exported for tests/debugging
  _internal: {
    RADII_KM,
    WAVE_WINDOW_MS,
    advanceWave,
    sweepExpiredOffersOnce,
    fetchOfferDetails,
    haversineDistanceKm,
    // Kept for older callers that cleared per-process timers; dispatch state now lives in the DB.
    dispatchState: new Map(),
  },
};
