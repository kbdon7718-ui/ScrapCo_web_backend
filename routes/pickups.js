/**
 * backend/routes/pickups.js
 *
 * This file defines pickup-related API routes.
 *
 * Routes in this file will be mounted at:
 *   /api/pickups
 *
 * So inside this router:
 * - GET /      means GET /api/pickups
 * - POST /     means POST /api/pickups
 */

const express = require('express');

const { createAnonClientWithJwt, createServiceClient } = require('../supabase/client');
const { getBearerToken } = require('../supabase/auth');

const router = express.Router();

// Dispatch service: responsible for finding vendors and sending offers
const dispatcher = require('../services/dispatcher');

function haversineDistanceKm(lat1, lon1, lat2, lon2) {
  function toRad(v) {
    return (v * Math.PI) / 180;
  }
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

async function fetchVendorInfoByRef(vendorRef) {
  if (!vendorRef) return null;

  let service;
  try {
    service = createServiceClient();
  } catch (e) {
    // Service role isn't strictly required for customer status polling.
    // If not configured, return no vendor enrichment.
    return null;
  }
  const ref = String(vendorRef);

  // Do NOT select explicit columns like name/phone because some Supabase schemas don't have them.
  // Instead select '*' and map known location fields for ETA.

  // Preferred schema (vendor_id, latitude, longitude)
  try {
    const { data, error } = await service.from('vendor_backends').select('*').eq('vendor_id', ref).maybeSingle();
    if (error && /column .*vendor_id.*does not exist/i.test(error.message || '')) {
      // fall through
    } else if (error) {
      console.warn('vendor_backends lookup failed', error.message || error);
      return null;
    } else if (data) {
      return {
        ref: data.vendor_id || ref,
        name: data.vendor_name || null,
        phone: data.vendor_phone || null,
        latitude: data.latitude != null ? Number(data.latitude) : null,
        longitude: data.longitude != null ? Number(data.longitude) : null,
        updatedAt: data.updated_at || null,
      };
    }
  } catch {
    // ignore
  }

  // Legacy schema (vendor_ref, last_latitude, last_longitude)
  try {
    const { data, error } = await service.from('vendor_backends').select('*').eq('vendor_ref', ref).maybeSingle();
    if (error) {
      console.warn('vendor_backends legacy lookup failed', error.message || error);
      return null;
    }
    if (!data) return null;
    return {
      ref: data.vendor_ref || ref,
      latitude: data.last_latitude != null ? Number(data.last_latitude) : null,
      longitude: data.last_longitude != null ? Number(data.last_longitude) : null,
      updatedAt: data.updated_at || null,
    };
  } catch {
    return null;
  }
}

const PICKUP_SELECT =
  'id,status,address,latitude,longitude,time_slot,assigned_vendor_ref,assignment_expires_at,cancelled_at,completed_at,created_at,' +
  'expected_amount,agreed_amount,pickup_items(id,estimated_quantity,scrap_type_id,scrap_types(*))';
// Same list for databases where migration 009 (prices) is not applied yet.
const PICKUP_SELECT_BASIC = PICKUP_SELECT.replace('expected_amount,agreed_amount,', '');

const media = require('../services/media');
const board = require('../services/board');

// Customer-facing shape for one pickup (status tracking + partner details).
// `extras` carries photos and price offers loaded in bulk for the list.
async function toCustomerPickup(data, extras = {}) {
  const assignedVendorRef = data.assigned_vendor_ref || null;
  const status = String(data.status || '').toUpperCase();
  // Partner details are only shared once the partner has accepted.
  const showsPartner = status === 'ASSIGNED' || status === 'ON_THE_WAY' || status === 'COMPLETED';
  const vendor = showsPartner && assignedVendorRef ? await fetchVendorInfoByRef(assignedVendorRef) : null;

  let etaMinutes = null;
  try {
    const vLat = vendor?.latitude;
    const vLng = vendor?.longitude;
    const pLat = data.latitude;
    const pLng = data.longitude;
    if (
      (status === 'ASSIGNED' || status === 'ON_THE_WAY') &&
      Number.isFinite(Number(vLat)) &&
      Number.isFinite(Number(vLng)) &&
      Number.isFinite(Number(pLat)) &&
      Number.isFinite(Number(pLng))
    ) {
      // Simple ETA heuristic: assume ~20 km/h average in-city.
      const distKm = haversineDistanceKm(Number(vLat), Number(vLng), Number(pLat), Number(pLng));
      const minutes = (distKm / 20) * 60;
      etaMinutes = Math.round(Math.max(5, Math.min(180, minutes)));
    }
  } catch {
    etaMinutes = null;
  }

  return {
    id: data.id,
    status: data.status,
    address: data.address,
    latitude: data.latitude,
    longitude: data.longitude,
    timeSlot: data.time_slot,
    assignmentExpiresAt: data.assignment_expires_at,
    cancelledAt: data.cancelled_at,
    completedAt: data.completed_at,
    createdAt: data.created_at,
    vendor: vendor ? { name: vendor.name || null, phone: vendor.phone || null } : null,
    etaMinutes,
    expectedAmount: data.expected_amount != null ? Number(data.expected_amount) : null,
    agreedAmount: data.agreed_amount != null ? Number(data.agreed_amount) : null,
    photos: (extras.photos || []).map((p) => p.url),
    offers: status === 'FINDING_VENDOR' || status === 'NO_VENDOR_AVAILABLE' ? extras.offers || [] : [],
    // The customer can swap the partner until the trip has started.
    canChangePartner: status === 'ASSIGNED',
    items: (data.pickup_items || []).map((it) => ({
      id: it.id,
      scrapTypeId: it.scrap_type_id,
      scrapTypeName: it.scrap_types?.name || null,
      unit: it.scrap_types?.unit === 'unit' ? 'unit' : 'kg',
      estimatedQuantity: it.estimated_quantity,
    })),
  };
}

// Indian mobile numbers: 10 digits starting 6-9, optional +91 / 0 prefix.
function normalizeIndianPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  const local = digits.length === 12 && digits.startsWith('91') ? digits.slice(2)
    : digits.length === 11 && digits.startsWith('0') ? digits.slice(1)
    : digits;
  return /^[6-9]\d{9}$/.test(local) ? `+91${local}` : null;
}

/**
 * Helper: Validate the incoming request body.
 * We return an error message string if invalid, or null if valid.
 */
function validatePickupBody(body) {
  // Basic checks for required fields.
  if (!body) return 'Request body is missing.';

  if (!Array.isArray(body.items) || body.items.length === 0) {
    return 'items is required (array of { scrapTypeId, estimatedQuantity }).';
  }

  if (!body.address || String(body.address).trim() === '') {
    return 'address is required.';
  }

  if (!body.timeSlot || String(body.timeSlot).trim() === '') {
    return 'timeSlot is required.';
  }

  // latitude/longitude are optional but if provided must be numbers
  if (body.latitude != null && typeof body.latitude !== 'number') return 'latitude must be a number.';
  if (body.longitude != null && typeof body.longitude !== 'number') return 'longitude must be a number.';

  if (body.contactPhone != null && body.contactPhone !== '' && !normalizeIndianPhone(body.contactPhone)) {
    return 'Enter a valid 10-digit mobile number.';
  }
  if (body.contactName != null && String(body.contactName).trim().length > 80) {
    return 'Name is too long.';
  }

  if (board.parseAmount(body.expectedAmount) === undefined) {
    return 'Expected price must be between ₹1 and ₹1,00,00,000.';
  }
  if (body.mediaPaths != null) {
    if (!Array.isArray(body.mediaPaths) || body.mediaPaths.length > media.MAX_PHOTOS) {
      return `You can add up to ${media.MAX_PHOTOS} photos.`;
    }
  }

  return null;
}

/**
 * GET /api/pickups
 * The signed-in customer's pickups, newest first (status tracking list).
 */
router.get('/', async (req, res) => {
  try {
    const jwt = getBearerToken(req);
    if (!jwt) return res.status(401).json({ success: false, error: 'Missing Authorization Bearer token' });

    const supabase = createAnonClientWithJwt(jwt);
    const list = (select) =>
      supabase.from('pickups').select(select).order('created_at', { ascending: false }).limit(30);
    let { data, error } = await list(PICKUP_SELECT);
    if (error && /expected_amount|agreed_amount/i.test(error.message || '')) ({ data, error } = await list(PICKUP_SELECT_BASIC));

    if (error) return res.status(400).json({ success: false, error: error.message });

    // RLS above guarantees these are the customer's own pickups; photos and
    // offers are read with the service role.
    const ids = (data || []).map((r) => r.id);
    let photos = new Map();
    let offers = new Map();
    try {
      const service = createServiceClient();
      [photos, offers] = await Promise.all([
        media.signedPhotosByPickup(service, ids, 3600),
        board.pendingBidsByPickup(service, ids),
      ]);
    } catch (e) {
      console.warn('pickup extras unavailable', e?.message || e);
    }
    const pickups = await Promise.all(
      (data || []).map((row) =>
        toCustomerPickup(row, { photos: photos.get(String(row.id)), offers: offers.get(String(row.id)) })
      )
    );
    return res.json({ success: true, pickups });
  } catch (err) {
    console.error('Error listing pickups:', err);
    return res.status(500).json({ success: false, error: 'Could not load your pickups' });
  }
});

/**
 * POST /api/pickups
 * Accepts JSON body, validates it, creates a pickup object, stores it, returns it.
 */
router.post('/', async (req, res) => {
  // req.body exists because we use express.json() middleware in index.js
  const errorMessage = validatePickupBody(req.body);

  if (errorMessage) {
    // 400 = Bad Request (client sent invalid data)
    return res.status(400).json({
      success: false,
      error: errorMessage,
    });
  }

  // Create pickup
  try {
    const jwt = getBearerToken(req);
    if (!jwt) return res.status(401).json({ success: false, error: 'Missing Authorization Bearer token' });

    let supabase;
    try {
      supabase = createAnonClientWithJwt(jwt);
    } catch (e) {
      return res.status(500).json({ success: false, error: e?.message || 'Supabase is not configured on server' });
    }

    // Save the contact details on the customer's own profile (RLS: update own
    // row). The pickup partner sees this name and calls this number.
    const contactName = req.body.contactName != null ? String(req.body.contactName).trim() : '';
    const contactPhone = normalizeIndianPhone(req.body.contactPhone);
    if (contactName || contactPhone) {
      const { data: userData } = await supabase.auth.getUser(jwt);
      const userId = userData?.user?.id;
      if (userId) {
        const patch = {
          ...(contactName ? { full_name: contactName } : {}),
          ...(contactPhone ? { phone: contactPhone } : {}),
        };
        const { error: profileError } = await supabase.from('profiles').update(patch).eq('id', userId);
        if (profileError) console.warn('profile contact update failed', profileError.message || profileError);
      }
    }

    // Recommended: use RPC so Postgres sets customer_id = auth.uid() and inserts items transactionally.
    const { data, error } = await supabase.rpc('create_pickup', {
      p_address: String(req.body.address).trim(),
      p_latitude: req.body.latitude ?? null,
      p_longitude: req.body.longitude ?? null,
      p_time_slot: String(req.body.timeSlot).trim(),
      p_items: req.body.items,
    });

    if (error) {
      const msg = error.message || 'Could not create pickup';
      // When the RPC doesn't exist yet, guide setup.
      if (/function create_pickup/i.test(msg) || /schema cache/i.test(msg)) {
        return res.status(501).json({
          success: false,
          error: 'Missing RPC create_pickup. Apply the Supabase SQL migration for RLS + RPC, then retry.',
        });
      }
      return res.status(400).json({ success: false, error: msg });
    }

    // RPC returns pickupId (uuid)
    const pickupId = data;

    console.log(`[DISPATCH] pickup_created pickupId=${pickupId}`);

    // Expected price and reference photos (saved before dispatch so the first
    // vendors already see them). Failures here never block the booking.
    const expectedAmount = board.parseAmount(req.body.expectedAmount);
    const mediaPaths = Array.isArray(req.body.mediaPaths) ? req.body.mediaPaths.map(String) : [];
    if (pickupId && (expectedAmount || mediaPaths.length)) {
      try {
        const service = createServiceClient();
        const { data: userData } = await supabase.auth.getUser(jwt);
        const userId = userData?.user?.id;
        if (expectedAmount) {
          const { error: amountErr } = await service.from('pickups').update({ expected_amount: expectedAmount }).eq('id', pickupId);
          if (amountErr) console.warn('expected_amount save failed', amountErr.message);
        }
        const own = userId ? [...new Set(mediaPaths)].filter((p) => media.isOwnUploadPath(userId, p)) : [];
        if (own.length) {
          const { error: mediaErr } = await service.from('pickup_media').insert(
            own.map((storage_path) => ({ pickup_id: pickupId, customer_id: userId, media_type: 'image', storage_path }))
          );
          if (mediaErr) console.warn('pickup_media save failed', mediaErr.message);
        }
      } catch (e) {
        console.warn('pickup extras save failed', e?.message || e);
      }
    }

    // Kick off dispatch in background (do not block response)
    try {
      if (pickupId) {
        dispatcher.dispatchPickup(pickupId).catch((e) => console.warn('[DISPATCH] dispatch_error', e));
      }
    } catch (e) {
      console.warn('[DISPATCH] dispatch_schedule_failed', e);
    }

    return res.status(201).json({ success: true, pickupId });
  } catch (err) {
    console.error('Error creating pickup:', err);
    return res.status(500).json({ success: false, error: 'Could not create pickup' });
  }
});

/**
 * GET /api/pickups/:id
 * Fetch a single pickup (status tracking)
 */
router.get('/:id', async (req, res) => {
  try {
    const jwt = getBearerToken(req);
    if (!jwt) return res.status(401).json({ success: false, error: 'Missing Authorization Bearer token' });

    let supabase;
    try {
      supabase = createAnonClientWithJwt(jwt);
    } catch (e) {
      return res.status(500).json({ success: false, error: e?.message || 'Supabase is not configured on server' });
    }

    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ success: false, error: 'id is required' });

    const one = (select) => supabase.from('pickups').select(select).eq('id', id).maybeSingle();
    let { data, error } = await one(PICKUP_SELECT);
    // Databases without migration 009 (price columns) still work.
    if (error && /expected_amount|agreed_amount/i.test(error.message || '')) ({ data, error } = await one(PICKUP_SELECT_BASIC));

    if (error) return res.status(400).json({ success: false, error: error.message });
    if (!data) return res.status(404).json({ success: false, error: 'pickup not found' });

    // Photos and price offers, same as the list endpoint. Never blocks the response.
    let extras = {};
    try {
      const service = createServiceClient();
      const [photos, offers] = await Promise.all([
        media.signedPhotosByPickup(service, [id], 3600),
        board.pendingBidsByPickup(service, [id]),
      ]);
      extras = { photos: photos.get(String(id)), offers: offers.get(String(id)) };
    } catch (e) {
      console.warn('pickup extras unavailable', e?.message || e);
    }

    return res.json({ success: true, pickup: await toCustomerPickup(data, extras) });
  } catch (err) {
    console.error('Error fetching pickup:', err);
    return res.status(500).json({ success: false, error: 'Could not fetch pickup' });
  }
});

/**
 * POST /api/pickups/:id/find-vendor
 * Customer-initiated retry: clears any current offer and restarts dispatch.
 * Dispatch decisions remain in the backend.
 */
router.post('/:id/find-vendor', async (req, res) => {
  try {
    const jwt = getBearerToken(req);
    if (!jwt) return res.status(401).json({ success: false, error: 'Missing Authorization Bearer token' });

    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ success: false, error: 'id is required' });

    const anon = createAnonClientWithJwt(jwt);
    const { data: owned, error: ownErr } = await anon.from('pickups').select('id,status').eq('id', id).maybeSingle();
    if (ownErr) return res.status(400).json({ success: false, error: ownErr.message || 'Could not verify pickup' });
    if (!owned) return res.status(404).json({ success: false, error: 'pickup not found' });

    const status = String(owned.status || '').toUpperCase();
    if (status === 'ASSIGNED' || status === 'ON_THE_WAY' || status === 'CANCELLED' || status === 'COMPLETED') {
      return res.status(409).json({ success: false, error: `Cannot retry vendor assignment for status ${owned.status}` });
    }

    // Prefer a security-definer RPC so this works without SUPABASE_SERVICE_ROLE_KEY.
    // Falls back to service-role update if RPC isn't present.
    try {
      const { error: rpcErr } = await anon.rpc('find_vendor_again', { p_pickup_id: id });
      if (rpcErr) throw rpcErr;
    } catch (e) {
      const msg = e?.message || String(e);
      if (/function find_vendor_again|schema cache/i.test(msg)) {
        const service = createServiceClient();
        await service
          .from('pickups')
          .update({
            status: 'FINDING_VENDOR',
            assigned_vendor_ref: null,
            assignment_expires_at: null,
            cancelled_at: null,
          })
          .eq('id', id);
      } else {
        return res.status(400).json({ success: false, error: msg || 'Could not restart vendor dispatch' });
      }
    }

    // Cancel any in-memory timers/state for this pickup before restarting.
    try {
      const state = dispatcher?._internal?.dispatchState?.get(id);
      if (state?.timer) clearTimeout(state.timer);
      dispatcher?._internal?.dispatchState?.delete(id);
    } catch {
      // ignore
    }

    dispatcher.dispatchPickup(id).catch((e) => console.warn('[DISPATCH] dispatch_error', e));
    return res.json({ success: true, pickupId: id, status: 'FINDING_VENDOR' });
  } catch (e) {
    console.error('find-vendor failed', e);
    return res.status(500).json({ success: false, error: 'Could not restart vendor dispatch' });
  }
});

/**
 * POST /api/pickups/:id/cancel
 * Soft-delete for customers: marks the pickup CANCELLED and clears any outstanding offer.
 */
router.post('/:id/cancel', async (req, res) => {
  try {
    const jwt = getBearerToken(req);
    if (!jwt) return res.status(401).json({ success: false, error: 'Missing Authorization Bearer token' });

    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ success: false, error: 'id is required' });

    const anon = createAnonClientWithJwt(jwt);
    const { data: owned, error: ownErr } = await anon.from('pickups').select('id,status').eq('id', id).maybeSingle();
    if (ownErr) return res.status(400).json({ success: false, error: ownErr.message || 'Could not verify pickup' });
    if (!owned) return res.status(404).json({ success: false, error: 'pickup not found' });

    const status = String(owned.status || '').toUpperCase();
    if (status === 'COMPLETED') {
      return res.status(409).json({ success: false, error: 'Completed pickups cannot be cancelled' });
    }

    // Remember the assigned partner (cleared by the cancel) so they can be told.
    let assignedBefore = null;
    try {
      const { data: before } = await createServiceClient().from('pickups').select('assigned_vendor_ref,status').eq('id', id).maybeSingle();
      if (before && ['ASSIGNED', 'ON_THE_WAY'].includes(String(before.status).toUpperCase())) assignedBefore = before.assigned_vendor_ref || null;
    } catch {
      assignedBefore = null;
    }

    // Prefer a security-definer RPC so this works without SUPABASE_SERVICE_ROLE_KEY.
    // Falls back to service-role update if RPC isn't present.
    try {
      const { error: rpcErr } = await anon.rpc('cancel_pickup', { p_pickup_id: id });
      if (rpcErr) throw rpcErr;
    } catch (e) {
      const msg = e?.message || String(e);
      if (/function cancel_pickup|schema cache/i.test(msg)) {
        const service = createServiceClient();
        const now = new Date().toISOString();
        await service
          .from('pickups')
          .update({
            status: 'CANCELLED',
            cancelled_at: now,
            assigned_vendor_ref: null,
            assignment_expires_at: null,
          })
          .eq('id', id);
      } else {
        return res.status(400).json({ success: false, error: msg || 'Could not cancel pickup' });
      }
    }

    // Confirm it really changed: an older cancel_pickup only handled REQUESTED
    // and silently did nothing for pickups already being dispatched.
    const { data: after } = await anon.from('pickups').select('status').eq('id', id).maybeSingle();
    if (String(after?.status || '').toUpperCase() !== 'CANCELLED') {
      return res.status(409).json({ success: false, error: 'This pickup could not be cancelled. Please contact support.' });
    }

    // Take the request off every vendor's screen.
    dispatcher.cancelDispatch(id, assignedBefore).catch((e) => console.warn('[DISPATCH] cancel_withdraw_error', e?.message || e));

    return res.json({ success: true, pickupId: id, status: 'CANCELLED' });
  } catch (e) {
    console.error('cancel pickup failed', e);
    return res.status(500).json({ success: false, error: 'Could not cancel pickup' });
  }
});

/**
 * POST /api/pickups/accepted
 * Optional vendor notification endpoint: vendor can POST here to notify the customer backend
 * that it has accepted and notified its user. This will attempt to confirm acceptance via dispatcher.
 */
router.post('/accepted', async (req, res) => {
  // vendor should sign this request using same signature scheme
  const { verifyVendorSignature } = require('../vendor/security');
  const sig = verifyVendorSignature(req);
  if (!sig.ok) return res.status(401).json({ success: false, error: sig.error });

  const body = req.body || {};
  const pickupId = body.pickupId || body.pickup_id || body.request_id || body.requestId;
  const { assignedVendorRef } = body;
  if (!pickupId) {
    return res.status(400).json({
      success: false,
      error: 'pickupId is required (accepted keys: pickupId, pickup_id, request_id, requestId)',
    });
  }

  try {
    const dispatcher = require('../services/dispatcher');
    const result = await dispatcher.confirmVendorAcceptance(pickupId, assignedVendorRef);
    if (!result) return res.status(409).json({ success: false, error: 'Could not confirm acceptance' });
    return res.json({ success: true, pickup: result });
  } catch (e) {
    console.error('Pickup accepted notify failed', e);
    return res.status(500).json({ success: false, error: 'Pickup accepted notify failed' });
  }
});

// The customer's own pickup (RLS), or null.
async function ownPickup(jwt, id) {
  const anon = createAnonClientWithJwt(jwt);
  const { data } = await anon.from('pickups').select('id,status').eq('id', id).maybeSingle();
  return data || null;
}

/**
 * POST /api/pickups/media  { dataUrl }
 * Upload one reference photo while booking. Returns a storage path to send
 * with the booking as `mediaPaths`. The client resizes photos before upload.
 */
router.post('/media', async (req, res) => {
  try {
    const jwt = getBearerToken(req);
    if (!jwt) return res.status(401).json({ success: false, error: 'Please sign in to add photos.' });
    const anon = createAnonClientWithJwt(jwt);
    const { data: userData, error: userErr } = await anon.auth.getUser(jwt);
    const userId = userData?.user?.id;
    if (userErr || !userId) return res.status(401).json({ success: false, error: 'Please sign in again.' });

    let file;
    try {
      file = media.parseImageDataUrl(req.body?.dataUrl);
    } catch (e) {
      return res.status(400).json({ success: false, error: e.message });
    }

    const path = media.uploadPhotoPath(userId, file.ext);
    const { error } = await createServiceClient()
      .storage.from(media.BUCKET)
      .upload(path, file.buffer, { contentType: file.contentType, upsert: false });
    if (error) {
      console.warn('photo upload failed', error.message || error);
      return res.status(502).json({ success: false, error: 'Could not upload the photo. Please try again.' });
    }
    return res.status(201).json({ success: true, path });
  } catch (e) {
    console.error('photo upload error', e);
    return res.status(500).json({ success: false, error: 'Could not upload the photo' });
  }
});

/**
 * POST /api/pickups/:id/offers/:offerId/accept
 * The customer picks a vendor's price offer; that vendor gets the order.
 */
router.post('/:id/offers/:offerId/accept', async (req, res) => {
  try {
    const jwt = getBearerToken(req);
    if (!jwt) return res.status(401).json({ success: false, error: 'Missing Authorization Bearer token' });
    const id = String(req.params.id || '').trim();
    const offerId = String(req.params.offerId || '').trim();
    if (!(await ownPickup(jwt, id))) return res.status(404).json({ success: false, error: 'pickup not found' });

    const service = createServiceClient();
    const { data: bid } = await service
      .from('pickup_bids')
      .select('id,vendor_ref,amount,status')
      .eq('id', offerId)
      .eq('pickup_id', id)
      .maybeSingle();
    if (!bid || bid.status !== 'pending') {
      return res.status(409).json({ success: false, error: 'This offer is no longer available.' });
    }

    const result = await dispatcher.assignVendor(id, String(bid.vendor_ref), {
      agreedAmount: Number(bid.amount),
      bidId: bid.id,
    });
    if (!result) return res.status(409).json({ success: false, error: 'This pickup already has a partner.' });
    return res.json({ success: true, pickup: result });
  } catch (e) {
    console.error('accept offer failed', e);
    return res.status(500).json({ success: false, error: 'Could not accept this offer' });
  }
});

/**
 * POST /api/pickups/:id/change-partner
 * Release the assigned partner before the trip starts and look for another one.
 */
router.post('/:id/change-partner', async (req, res) => {
  try {
    const jwt = getBearerToken(req);
    if (!jwt) return res.status(401).json({ success: false, error: 'Missing Authorization Bearer token' });
    const id = String(req.params.id || '').trim();
    const owned = await ownPickup(jwt, id);
    if (!owned) return res.status(404).json({ success: false, error: 'pickup not found' });
    if (String(owned.status).toUpperCase() !== 'ASSIGNED') {
      return res.status(409).json({ success: false, error: 'The partner can only be changed before they start the trip.' });
    }
    const result = await dispatcher.releaseVendor(id);
    if (!result) return res.status(409).json({ success: false, error: 'The partner can only be changed before they start the trip.' });
    return res.json({ success: true, status: 'FINDING_VENDOR' });
  } catch (e) {
    console.error('change partner failed', e);
    return res.status(500).json({ success: false, error: 'Could not change the partner' });
  }
});

// After create we attempt dispatching (non-blocking)
// Note: the RPC above returns the `pickup` row; callers that use this
// route will receive the created pickup immediately while dispatch runs
// in the background.

module.exports = router;
