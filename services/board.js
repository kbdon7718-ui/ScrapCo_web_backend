/*
 * Open orders board for vendors.
 *
 * Lists orders nobody has taken yet (still searching, or no vendor found),
 * within BOARD_RADIUS_KM of the vendor. Privacy: the board never contains the
 * customer's name, phone, full address or exact coordinates; those are only
 * shared after a vendor gets the order.
 */
const { signedPhotosByPickup } = require('./media');
const dispatcher = require('./dispatcher');

const BOARD_RADIUS_KM = Number(process.env.BOARD_RADIUS_KM) || 1000;
const BOARD_MAX_AGE_DAYS = Number(process.env.BOARD_MAX_AGE_DAYS) || 14;
const MAX_AMOUNT = 10000000;

function haversineKm(a, b) {
  const toRad = (v) => (v * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function coords(lat, lng) {
  const la = Number(lat);
  const lo = Number(lng);
  if (lat == null || lng == null || !Number.isFinite(la) || !Number.isFinite(lo) || (la === 0 && lo === 0)) return null;
  return { lat: la, lng: lo };
}

/**
 * Locality only: the last two comma-separated parts ("Sector 5, Narnaul").
 * Addresses without commas are not shown at all, so a house number can never leak.
 */
function areaOf(address) {
  const parts = String(address || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length < 2) return null;
  return parts.slice(-2).join(', ').slice(0, 80);
}

/** Validated rupee amount (whole rupees) or null. */
function parseAmount(value) {
  if (value == null || value === '') return null;
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0 || n > MAX_AMOUNT) return undefined;
  return n;
}

async function latestRates(supabase) {
  const { data } = await supabase.from('scrap_rates').select('scrap_type_id,rate_per_kg,effective_from').eq('is_active', true);
  const latest = new Map();
  for (const r of data || []) {
    const prev = latest.get(r.scrap_type_id);
    if (!prev || new Date(r.effective_from || 0) >= new Date(prev.effective_from || 0)) latest.set(r.scrap_type_id, r);
  }
  return new Map([...latest].map(([id, r]) => [id, Number(r.rate_per_kg)]));
}

function itemsOf(row) {
  return (row.pickup_items || []).map((it) => {
    const unit = it.scrap_types?.unit === 'unit' ? 'unit' : 'kg';
    const qty = Number(it.estimated_quantity);
    return {
      scrapTypeId: it.scrap_type_id,
      name: it.scrap_types?.name || 'Scrap',
      category: it.scrap_types?.category || null,
      unit,
      quantity: Number.isFinite(qty) && qty > 0 ? qty : null,
    };
  });
}

function estimate(items, rates) {
  let sum = 0;
  let priced = false;
  for (const it of items) {
    const rate = rates.get(it.scrapTypeId);
    if (rate && it.quantity) {
      sum += rate * it.quantity;
      priced = true;
    }
  }
  return priced ? Math.round(sum) : null;
}

async function vendorCoords(supabase, vendorRef, given) {
  const direct = coords(given?.latitude, given?.longitude);
  if (direct) return direct;
  const { data } = await supabase.from('vendor_backends').select('latitude,longitude').eq('vendor_id', vendorRef).maybeSingle();
  return coords(data?.latitude, data?.longitude);
}

/** Open orders for one vendor, nearest first (orders without GPS last). */
async function listBoard(supabase, vendorRef, given = {}) {
  const since = new Date(Date.now() - BOARD_MAX_AGE_DAYS * 24 * 3600 * 1000).toISOString();
  const { data: rows, error } = await supabase
    .from('pickups')
    .select('id,status,address,latitude,longitude,time_slot,created_at,expected_amount,pickup_items(estimated_quantity,scrap_type_id,scrap_types(name,unit,category))')
    .in('status', dispatcher.OPEN_STATUSES)
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(300);
  if (error) throw error;

  const ids = (rows || []).map((r) => r.id);
  if (!ids.length) return [];

  const [me, rates, blocks, bids, photos] = await Promise.all([
    vendorCoords(supabase, vendorRef, given),
    latestRates(supabase),
    supabase.from('pickup_vendor_blocks').select('pickup_id').eq('vendor_ref', vendorRef).in('pickup_id', ids),
    supabase.from('pickup_bids').select('pickup_id,vendor_ref,amount,note,status').in('pickup_id', ids),
    signedPhotosByPickup(supabase, ids, 3600),
  ]);
  const blocked = new Set((blocks.data || []).map((b) => String(b.pickup_id)));

  const posts = [];
  for (const row of rows) {
    if (blocked.has(String(row.id))) continue;
    const where = coords(row.latitude, row.longitude);
    const distanceKm = me && where ? Math.round(haversineKm(me, where) * 10) / 10 : null;
    if (distanceKm != null && distanceKm > BOARD_RADIUS_KM) continue;

    const rowBids = (bids.data || []).filter((b) => String(b.pickup_id) === String(row.id));
    const mine = rowBids.find((b) => String(b.vendor_ref) === vendorRef && b.status !== 'withdrawn');
    const items = itemsOf(row);
    posts.push({
      id: row.id,
      status: row.status === 'FINDING_VENDOR' ? 'searching' : 'open',
      createdAt: row.created_at,
      timeSlot: row.time_slot || null,
      area: areaOf(row.address),
      distanceKm,
      items: items.map(({ name, unit, quantity, category }) => ({ name, unit, quantity, category })),
      estimatedAmount: estimate(items, rates),
      expectedAmount: row.expected_amount != null ? Number(row.expected_amount) : null,
      photos: (photos.get(String(row.id)) || []).map((p) => p.url),
      offersCount: rowBids.filter((b) => b.status === 'pending').length,
      myOffer: mine ? { amount: Number(mine.amount), note: mine.note || null, status: mine.status } : null,
    });
  }

  posts.sort((a, b) => {
    if (a.distanceKm == null && b.distanceKm == null) return new Date(b.createdAt) - new Date(a.createdAt);
    if (a.distanceKm == null) return 1;
    if (b.distanceKm == null) return -1;
    return a.distanceKm - b.distanceKm;
  });
  return posts;
}

async function openPickup(supabase, pickupId) {
  const { data } = await supabase.from('pickups').select('id,status').eq('id', pickupId).maybeSingle();
  return data && dispatcher.OPEN_STATUSES.includes(data.status) ? data : null;
}

/** Create or update this vendor's price offer on an open order. */
async function placeBid(supabase, { pickupId, vendorRef, vendorName, amount, note }) {
  const value = parseAmount(amount);
  if (!value) return { error: 'Enter a price between ₹1 and ₹1,00,00,000.', status: 400 };
  const text = note == null ? null : String(note).trim().slice(0, 300) || null;

  if (!(await openPickup(supabase, pickupId))) return { error: 'This order is no longer open.', status: 409 };
  const { data: block } = await supabase
    .from('pickup_vendor_blocks')
    .select('pickup_id')
    .eq('pickup_id', pickupId)
    .eq('vendor_ref', vendorRef)
    .maybeSingle();
  if (block) return { error: 'This order is no longer open.', status: 409 };

  const { data, error } = await supabase
    .from('pickup_bids')
    .upsert(
      [{ pickup_id: pickupId, vendor_ref: vendorRef, vendor_name: vendorName || null, amount: value, note: text, status: 'pending', updated_at: new Date().toISOString() }],
      { onConflict: 'pickup_id,vendor_ref' }
    )
    .select('id,amount,note,status')
    .maybeSingle();
  if (error) throw error;
  return { bid: data };
}

async function withdrawBid(supabase, { pickupId, vendorRef }) {
  const { data, error } = await supabase
    .from('pickup_bids')
    .update({ status: 'withdrawn', updated_at: new Date().toISOString() })
    .eq('pickup_id', pickupId)
    .eq('vendor_ref', vendorRef)
    .eq('status', 'pending')
    .select('id')
    .maybeSingle();
  if (error) throw error;
  return { withdrawn: Boolean(data) };
}

/** pickupId -> pending offers for the customer (vendor display name only). */
async function pendingBidsByPickup(supabase, pickupIds) {
  const out = new Map();
  const ids = [...new Set((pickupIds || []).filter(Boolean))];
  if (!ids.length) return out;
  const { data } = await supabase
    .from('pickup_bids')
    .select('id,pickup_id,vendor_ref,vendor_name,amount,note,created_at,updated_at')
    .in('pickup_id', ids)
    .eq('status', 'pending')
    .order('amount', { ascending: false });
  const refs = [...new Set((data || []).map((b) => b.vendor_ref))];
  const names = new Map();
  if (refs.length) {
    const { data: vendors } = await supabase.from('vendor_backends').select('vendor_id,vendor_name').in('vendor_id', refs);
    for (const v of vendors || []) if (v.vendor_name) names.set(String(v.vendor_id), v.vendor_name);
  }
  for (const b of data || []) {
    const list = out.get(String(b.pickup_id)) || [];
    list.push({
      id: b.id,
      vendorName: b.vendor_name || names.get(String(b.vendor_ref)) || 'ScrapCo partner',
      amount: Number(b.amount),
      note: b.note || null,
      updatedAt: b.updated_at || b.created_at,
    });
    out.set(String(b.pickup_id), list);
  }
  return out;
}

module.exports = {
  BOARD_RADIUS_KM,
  areaOf,
  parseAmount,
  listBoard,
  placeBid,
  withdrawBid,
  pendingBidsByPickup,
};
