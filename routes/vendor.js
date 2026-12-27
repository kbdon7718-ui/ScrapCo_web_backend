const express = require('express');

const { verifyVendorSignature } = require('../vendor/security');
const locationGuard = require('../vendor/locationGuard');
const { createServiceClient } = require('../supabase/client');
const dispatcher = require('../services/dispatcher');

const router = express.Router();

// POST /api/vendor/accept
// Vendor backend calls this to accept a pickup.
// Protected by HMAC signature of the raw request body.
router.post('/accept', async (req, res) => {
  const sig = verifyVendorSignature(req);
  if (!sig.ok) return res.status(401).json({ success: false, error: sig.error });

  const body = req.body || {};
  const pickupId = body.pickupId || body.pickup_id || body.request_id || body.requestId;
  const { assignedVendorRef, vendor_id, vendorId } = body;
  if (!pickupId) {
    return res.status(400).json({
      success: false,
      error: 'pickupId is required (accepted keys: pickupId, pickup_id, request_id, requestId)',
    });
  }

  const vendorRefRaw = assignedVendorRef || vendor_id || vendorId;
  const vendorRef = vendorRefRaw != null ? String(vendorRefRaw).trim() : '';
  if (!vendorRef) return res.status(400).json({ success: false, error: 'vendor_id (or assignedVendorRef) is required' });

  try {
    // Confirm acceptance through dispatcher which enforces assignment matching and state transitions
    const result = await dispatcher.confirmVendorAcceptance(pickupId, vendorRef);
    if (!result) {
      return res.status(409).json({ success: false, error: 'Pickup not found, not assigned to this vendor, or already assigned' });
    }

    // Remember the partner's display details for the customer's tracking page.
    const vendorName = String(body.vendor_name || body.vendorName || '').trim();
    const vendorPhone = String(body.vendor_phone || body.vendorPhone || '').trim();
    if (vendorName || vendorPhone) {
      try {
        await createServiceClient()
          .from('vendor_backends')
          .update({ ...(vendorName ? { vendor_name: vendorName } : {}), ...(vendorPhone ? { vendor_phone: vendorPhone } : {}) })
          .eq('vendor_id', vendorRef);
      } catch (e) {
        console.warn('vendor display details update failed', e?.message || e);
      }
    }

    return res.json({ success: true, pickup: result });
  } catch (e) {
    console.error('Vendor accept failed', e);
    return res.status(500).json({ success: false, error: 'Vendor accept failed' });
  }
});

// POST /api/vendor/location
// Vendor backend posts its latest location and, when registering, its offer_url
// (the address this server later POSTs pickup offers to).
//
// Security: requests carry an HMAC `x-scrapco-signature` (same VENDOR_WEBHOOK_SECRET
// as the other vendor routes). Only a signed request may register a vendor or set /
// change offer_url. Unsigned pings (old vendor backends) may only refresh the
// coordinates of an already registered vendor, and are refused completely once
// ALLOW_UNSIGNED_VENDOR_LOCATION=false. offer_url must be a public URL.
const unsignedWarnedAt = new Map();
function warnUnsignedOnce(vendorId) {
  const last = unsignedWarnedAt.get(vendorId) || 0;
  if (Date.now() - last < 60 * 60 * 1000) return;
  unsignedWarnedAt.set(vendorId, Date.now());
  console.warn(`[VENDOR] unsigned location ping from ${vendorId}. Update the vendor backend, then set ALLOW_UNSIGNED_VENDOR_LOCATION=false`);
}

router.post('/location', async (req, res) => {
  const auth = locationGuard.authorizeLocation(req, verifyVendorSignature);
  if (!auth.allow) return res.status(auth.status).json({ success: false, error: auth.error });

  const body = req.body || {};
  const { vendor_id, vendorId, vendorRef } = body;
  const incomingVendorId = vendor_id || vendorId || vendorRef;
  const vendorIdFinal = incomingVendorId != null ? String(incomingVendorId).trim() : '';

  if (!vendorIdFinal) return res.status(400).json({ success: false, error: 'vendor_id is required' });
  if (vendorIdFinal.length > 100) return res.status(400).json({ success: false, error: 'vendor_id is too long' });

  const latitudeRaw = body.latitude;
  const longitudeRaw = body.longitude;
  const latitudeNum = typeof latitudeRaw === 'string' ? Number.parseFloat(latitudeRaw) : latitudeRaw;
  const longitudeNum = typeof longitudeRaw === 'string' ? Number.parseFloat(longitudeRaw) : longitudeRaw;

  if (!locationGuard.validCoords(latitudeNum, longitudeNum)) {
    return res.status(400).json({ success: false, error: 'latitude and longitude must be valid coordinates' });
  }

  // Only a signed request may set or change offer_url.
  let offerUrlFinal = null;
  if (auth.signed) {
    const candidate = body.offer_url ?? body.offerUrl ?? body.url ?? body.callbackUrl ?? body.callback_url ?? null;
    const trimmed = typeof candidate === 'string' ? candidate.trim() : candidate;
    if (trimmed) {
      const checked = locationGuard.validateOfferUrl(trimmed, { allowPrivate: locationGuard.allowPrivateOfferUrls() });
      if (!checked.ok) return res.status(400).json({ success: false, error: checked.error });
      offerUrlFinal = checked.url;
    }
  } else {
    warnUnsignedOnce(vendorIdFinal);
  }

  try {
    const supabase = createServiceClient();

    const now = new Date().toISOString();

    // vendor_backends.offer_url is NOT NULL in some DBs.
    // If vendor doesn't send one (e.g., just periodic GPS pings), reuse the existing stored offer_url.
    if (!offerUrlFinal) {
      let existing;
      let existingErr;

      ({ data: existing, error: existingErr } = await supabase
        .from('vendor_backends')
        .select('offer_url')
        .eq('vendor_id', vendorIdFinal)
        .maybeSingle());

      if (
        existingErr &&
        /column .*vendor_id.*does not exist|42703|unknown column/i.test(existingErr.message || '')
      ) {
        ({ data: existing, error: existingErr } = await supabase
          .from('vendor_backends')
          .select('offer_url')
          .eq('vendor_ref', vendorIdFinal)
          .maybeSingle());
      }

      if (existingErr) {
        console.warn('vendor location offer_url lookup error', existingErr.message || existingErr);
      }

      offerUrlFinal = existing?.offer_url || null;
    }

    if (!offerUrlFinal) {
      if (!auth.signed) {
        return res.status(401).json({ success: false, error: 'A signed request is required to register a new vendor' });
      }
      return res.status(400).json({
        success: false,
        error:
          'offer_url is required on first registration (accepted keys: offer_url, offerUrl, url, callbackUrl, callback_url)',
      });
    }

    // Preferred schema:
    // vendor_backends(vendor_id text unique, latitude numeric, longitude numeric, offer_url text, updated_at)
    const preferredRow = {
      vendor_id: vendorIdFinal,
      latitude: latitudeNum,
      longitude: longitudeNum,
      offer_url: offerUrlFinal,
      updated_at: now,
    };

    // Back-compat schema used by existing migrations:
    // vendor_backends(vendor_ref text unique, last_latitude numeric, last_longitude numeric, offer_url text, updated_at)
    const legacyRow = {
      vendor_ref: vendorIdFinal,
      last_latitude: latitudeNum,
      last_longitude: longitudeNum,
      offer_url: offerUrlFinal,
      updated_at: now,
    };

    let data;
    let error;

    ({ data, error } = await supabase.from('vendor_backends').upsert([preferredRow], { onConflict: 'vendor_id' }).select('*').maybeSingle());

    if (error && /column .*vendor_id.*does not exist|on conflict.*vendor_id|there is no unique or exclusion constraint/i.test(error.message || '')) {
      ({ data, error } = await supabase.from('vendor_backends').upsert([legacyRow], { onConflict: 'vendor_ref' }).select('*').maybeSingle());
    }

    if (error) {
      console.warn('vendor location upsert error', error.message || error);
      return res.status(400).json({ success: false, error: 'Could not update vendor location' });
    }

    // Write-only presence: return minimal confirmation.
    return res.json({ success: true, vendor_id: vendorIdFinal, updated_at: data?.updated_at || now });
  } catch (e) {
    console.error('Vendor location failed', e);
    return res.status(500).json({ success: false, error: 'Vendor location failed' });
  }
});
// POST /api/vendor/availability
// Vendor backend reports whether the vendor wants new pickup offers.
// Body: { vendor_id, available: boolean }. Protected by HMAC signature.
router.post('/availability', async (req, res) => {
  const sig = verifyVendorSignature(req);
  if (!sig.ok) return res.status(401).json({ success: false, error: sig.error });

  const body = req.body || {};
  const vendorRaw = body.vendor_id || body.vendorId || body.assignedVendorRef;
  const vendorId = vendorRaw != null ? String(vendorRaw).trim() : '';
  if (!vendorId) return res.status(400).json({ success: false, error: 'vendor_id is required' });
  if (typeof body.available !== 'boolean') {
    return res.status(400).json({ success: false, error: 'available must be true or false' });
  }

  try {
    const supabase = createServiceClient();
    const { data, error } = await supabase
      .from('vendor_backends')
      .update({ is_available: body.available, updated_at: new Date().toISOString() })
      .eq('vendor_id', vendorId)
      .select('vendor_id,is_available')
      .maybeSingle();

    if (error) return res.status(400).json({ success: false, error: error.message || 'Could not update availability' });
    // Not registered yet (no location sent so far): nothing to update, not an error.
    return res.json({ success: true, vendor_id: vendorId, is_available: data ? data.is_available : body.available, registered: Boolean(data) });
  } catch (e) {
    console.error('Vendor availability failed', e);
    return res.status(500).json({ success: false, error: 'Vendor availability failed' });
  }
});

// POST /api/vendor/reject
// Vendor backend calls this to reject an offered pickup.
router.post('/reject', async (req, res) => {
  const sig = verifyVendorSignature(req);
  if (!sig.ok) return res.status(401).json({ success: false, error: sig.error });

  const body = req.body || {};
  const pickupId = body.pickupId || body.pickup_id || body.request_id || body.requestId;
  const { assignedVendorRef, vendor_id, vendorId } = body;
  if (!pickupId) {
    return res.status(400).json({
      success: false,
      error: 'pickupId is required (accepted keys: pickupId, pickup_id, request_id, requestId)',
    });
  }

  const vendorRefRaw = assignedVendorRef || vendor_id || vendorId;
  const vendorRef = vendorRefRaw != null ? String(vendorRefRaw).trim() : '';
  if (!vendorRef) return res.status(400).json({ success: false, error: 'vendor_id (or assignedVendorRef) is required' });

  try {
    const result = await dispatcher.handleVendorRejection(pickupId, vendorRef);
    return res.json({ success: true, result: result || { ignored: true } });
  } catch (e) {
    console.error('Vendor reject failed', e);
    return res.status(500).json({ success: false, error: 'Vendor reject failed' });
  }
});

// POST /api/vendor/on-the-way
// Vendor backend calls this when it is en route to the customer.
router.post('/on-the-way', async (req, res) => {
  const sig = verifyVendorSignature(req);
  if (!sig.ok) return res.status(401).json({ success: false, error: sig.error });

  const body = req.body || {};
  const pickupId = body.pickupId || body.pickup_id || body.request_id || body.requestId;
  const { assignedVendorRef, vendor_id, vendorId } = body;

  if (!pickupId) {
    return res.status(400).json({
      success: false,
      error: 'pickupId is required (accepted keys: pickupId, pickup_id, request_id, requestId)',
    });
  }

  const vendorRefRaw = assignedVendorRef || vendor_id || vendorId;
  const vendorRef = vendorRefRaw != null ? String(vendorRefRaw).trim() : '';
  if (!vendorRef) return res.status(400).json({ success: false, error: 'vendor_id (or assignedVendorRef) is required' });

  try {
    const supabase = createServiceClient();
    const now = new Date().toISOString();

    const { data, error } = await supabase
      .from('pickups')
      .update({ status: 'ON_THE_WAY' })
      .eq('id', String(pickupId))
      .eq('assigned_vendor_ref', String(vendorRef))
      .in('status', ['ASSIGNED', 'ON_THE_WAY'])
      .select('id,status,assigned_vendor_ref,completed_at,cancelled_at,created_at')
      .maybeSingle();

    if (error) {
      const msg = error.message || 'Could not set ON_THE_WAY';
      // If the DB enum wasn't migrated yet, any mention of ON_THE_WAY will hard-error.
      if (/invalid input value for enum\s+pickup_status:\s+"ON_THE_WAY"/i.test(msg)) {
        return res.status(501).json({
          success: false,
          error:
            'ON_THE_WAY is not enabled in DB yet. Apply Supabase migration backend/supabase/migrations/003_pickup_status_and_rpcs.sql then retry.',
        });
      }
      return res.status(400).json({ success: false, error: msg });
    }
    if (!data) {
      return res.status(409).json({
        success: false,
        error: 'Pickup not found, not assigned to this vendor, or not in a state that can be set to ON_THE_WAY',
      });
    }

    return res.json({ success: true, pickup: { ...data, updated_at: now } });
  } catch (e) {
    console.error('Vendor on-the-way failed', e);
    return res.status(500).json({ success: false, error: 'Vendor on-the-way failed' });
  }
});

// POST /api/vendor/pickup-done
// Vendor backend calls this when pickup is completed.
router.post('/pickup-done', async (req, res) => {
  const sig = verifyVendorSignature(req);
  if (!sig.ok) return res.status(401).json({ success: false, error: sig.error });

  const body = req.body || {};
  const pickupId = body.pickupId || body.pickup_id || body.request_id || body.requestId;
  const { assignedVendorRef, vendor_id, vendorId } = body;

  if (!pickupId) {
    return res.status(400).json({
      success: false,
      error: 'pickupId is required (accepted keys: pickupId, pickup_id, request_id, requestId)',
    });
  }

  const vendorRefRaw = assignedVendorRef || vendor_id || vendorId;
  const vendorRef = vendorRefRaw != null ? String(vendorRefRaw).trim() : '';
  if (!vendorRef) return res.status(400).json({ success: false, error: 'vendor_id (or assignedVendorRef) is required' });

  try {
    const supabase = createServiceClient();
    const now = new Date().toISOString();

    // First try allowing completion from ASSIGNED or ON_THE_WAY.
    // If the DB enum doesn't have ON_THE_WAY yet, retry with ASSIGNED only.
    let data;
    let error;

    ({ data, error } = await supabase
      .from('pickups')
      .update({ status: 'COMPLETED', completed_at: now })
      .eq('id', String(pickupId))
      .eq('assigned_vendor_ref', String(vendorRef))
      .in('status', ['ASSIGNED', 'ON_THE_WAY'])
      .select('id,status,assigned_vendor_ref,completed_at,cancelled_at,created_at')
      .maybeSingle());

    if (error && /invalid input value for enum\s+pickup_status:\s+"ON_THE_WAY"/i.test(error.message || '')) {
      ({ data, error } = await supabase
        .from('pickups')
        .update({ status: 'COMPLETED', completed_at: now })
        .eq('id', String(pickupId))
        .eq('assigned_vendor_ref', String(vendorRef))
        .eq('status', 'ASSIGNED')
        .select('id,status,assigned_vendor_ref,completed_at,cancelled_at,created_at')
        .maybeSingle());
    }

    if (error) return res.status(400).json({ success: false, error: error.message || 'Could not set COMPLETED' });
    if (!data) {
      return res.status(409).json({
        success: false,
        error: 'Pickup not found, not assigned to this vendor, or not in a state that can be completed',
      });
    }

    // Stop any in-memory dispatch timers/state for this pickup.
    try {
      const state = dispatcher?._internal?.dispatchState?.get(String(pickupId));
      if (state?.timer) clearTimeout(state.timer);
      dispatcher?._internal?.dispatchState?.delete(String(pickupId));
    } catch {
      // ignore
    }

    return res.json({ success: true, pickup: data });
  } catch (e) {
    console.error('Vendor pickup-done failed', e);
    return res.status(500).json({ success: false, error: 'Vendor pickup-done failed' });
  }
});

// -----------------------------------------------------------------------------
// Open orders board (signed by the vendor backend, like accept/reject)
// -----------------------------------------------------------------------------
const board = require('../services/board');

function vendorRefOf(body) {
  const raw = body.vendor_id || body.vendorId || body.assignedVendorRef;
  return raw != null ? String(raw).trim() : '';
}

function pickupIdOf(body) {
  const raw = body.request_id || body.requestId || body.pickup_id || body.pickupId;
  return raw != null ? String(raw).trim() : '';
}

async function rememberVendorDisplay(vendorRef, body) {
  const vendorName = String(body.vendor_name || body.vendorName || '').trim();
  const vendorPhone = String(body.vendor_phone || body.vendorPhone || '').trim();
  if (!vendorName && !vendorPhone) return;
  try {
    await createServiceClient()
      .from('vendor_backends')
      .update({ ...(vendorName ? { vendor_name: vendorName } : {}), ...(vendorPhone ? { vendor_phone: vendorPhone } : {}) })
      .eq('vendor_id', vendorRef);
  } catch (e) {
    console.warn('vendor display details update failed', e?.message || e);
  }
}

// POST /api/vendor/board  { vendor_id, latitude?, longitude? }
router.post('/board', async (req, res) => {
  const sig = verifyVendorSignature(req);
  if (!sig.ok) return res.status(401).json({ success: false, error: sig.error });
  const body = req.body || {};
  const vendorRef = vendorRefOf(body);
  if (!vendorRef) return res.status(400).json({ success: false, error: 'vendor_id is required' });
  try {
    const posts = await board.listBoard(createServiceClient(), vendorRef, body);
    return res.json({ success: true, radiusKm: board.BOARD_RADIUS_KM, posts });
  } catch (e) {
    console.error('Board list failed', e);
    return res.status(500).json({ success: false, error: 'Could not load open orders' });
  }
});

// POST /api/vendor/board/accept  { vendor_id, request_id }
// Take an open order at the customer's price (first vendor wins).
router.post('/board/accept', async (req, res) => {
  const sig = verifyVendorSignature(req);
  if (!sig.ok) return res.status(401).json({ success: false, error: sig.error });
  const body = req.body || {};
  const vendorRef = vendorRefOf(body);
  const pickupId = pickupIdOf(body);
  if (!vendorRef || !pickupId) return res.status(400).json({ success: false, error: 'vendor_id and request_id are required' });
  try {
    const { data: row } = await createServiceClient().from('pickups').select('expected_amount').eq('id', pickupId).maybeSingle();
    const result = await dispatcher.assignVendor(pickupId, vendorRef, {
      agreedAmount: row?.expected_amount != null ? Number(row.expected_amount) : null,
    });
    if (!result) return res.status(409).json({ success: false, error: 'This order was already taken or is no longer open.' });
    await rememberVendorDisplay(vendorRef, body);
    return res.json({ success: true, pickup: result });
  } catch (e) {
    console.error('Board accept failed', e);
    return res.status(500).json({ success: false, error: 'Could not take this order' });
  }
});

// POST /api/vendor/bids  { vendor_id, request_id, amount, note? }
router.post('/bids', async (req, res) => {
  const sig = verifyVendorSignature(req);
  if (!sig.ok) return res.status(401).json({ success: false, error: sig.error });
  const body = req.body || {};
  const vendorRef = vendorRefOf(body);
  const pickupId = pickupIdOf(body);
  if (!vendorRef || !pickupId) return res.status(400).json({ success: false, error: 'vendor_id and request_id are required' });
  try {
    const result = await board.placeBid(createServiceClient(), {
      pickupId,
      vendorRef,
      vendorName: String(body.vendor_name || body.vendorName || '').trim(),
      amount: body.amount,
      note: body.note,
    });
    if (result.error) return res.status(result.status || 400).json({ success: false, error: result.error });
    await rememberVendorDisplay(vendorRef, body);
    return res.json({ success: true, offer: result.bid });
  } catch (e) {
    console.error('Bid failed', e);
    return res.status(500).json({ success: false, error: 'Could not send your offer' });
  }
});

// POST /api/vendor/bids/withdraw  { vendor_id, request_id }
router.post('/bids/withdraw', async (req, res) => {
  const sig = verifyVendorSignature(req);
  if (!sig.ok) return res.status(401).json({ success: false, error: sig.error });
  const body = req.body || {};
  const vendorRef = vendorRefOf(body);
  const pickupId = pickupIdOf(body);
  if (!vendorRef || !pickupId) return res.status(400).json({ success: false, error: 'vendor_id and request_id are required' });
  try {
    const result = await board.withdrawBid(createServiceClient(), { pickupId, vendorRef });
    return res.json({ success: true, ...result });
  } catch (e) {
    console.error('Bid withdraw failed', e);
    return res.status(500).json({ success: false, error: 'Could not withdraw your offer' });
  }
});

module.exports = router;

