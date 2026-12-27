/**
 * backend/routes/addresses.js
 *
 * A customer's saved pickup addresses. Mounted at /api/addresses.
 * Every request is made with the customer's own JWT, so Postgres RLS
 * (customer_addresses_*_own policies) limits each person to their own rows.
 */
const express = require('express');
const { createAnonClientWithJwt } = require('../supabase/client');
const { getBearerToken } = require('../supabase/auth');

const router = express.Router();

const MAX_ADDRESSES = 20;
const COLUMNS = 'id,label,address,latitude,longitude,notes,is_default,created_at,updated_at';

async function requireUser(supabase, jwt) {
  const { data, error } = await supabase.auth.getUser(jwt);
  if (error) throw error;
  return data?.user || null;
}

function coordOrNull(v, min, max) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

function mapRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    label: r.label,
    address: r.address,
    latitude: r.latitude != null ? Number(r.latitude) : null,
    longitude: r.longitude != null ? Number(r.longitude) : null,
    notes: r.notes ?? null,
    isDefault: Boolean(r.is_default),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

// Sign-in check shared by every handler. Returns { supabase, user } or sends the error response.
async function authenticate(req, res) {
  const jwt = getBearerToken(req);
  if (!jwt) {
    res.status(401).json({ success: false, error: 'Missing Authorization Bearer token' });
    return null;
  }
  const supabase = createAnonClientWithJwt(jwt);
  let user = null;
  try {
    user = await requireUser(supabase, jwt);
  } catch {
    user = null;
  }
  if (!user) {
    res.status(401).json({ success: false, error: 'Not authenticated' });
    return null;
  }
  return { supabase, user };
}

// GET /api/addresses
router.get('/', async (req, res) => {
  try {
    const auth = await authenticate(req, res);
    if (!auth) return undefined;
    const { data, error } = await auth.supabase
      .from('customer_addresses')
      .select(COLUMNS)
      .eq('customer_id', auth.user.id)
      .order('is_default', { ascending: false })
      .order('updated_at', { ascending: false })
      .limit(MAX_ADDRESSES + 5);
    if (error) return res.status(400).json({ success: false, error: error.message });
    return res.json({ success: true, addresses: (data || []).map(mapRow) });
  } catch (e) {
    console.error('List addresses failed', e);
    return res.status(500).json({ success: false, error: 'Could not load addresses' });
  }
});

// POST /api/addresses  { label, address, latitude, longitude, notes, isDefault }
router.post('/', async (req, res) => {
  try {
    const auth = await authenticate(req, res);
    if (!auth) return undefined;
    const { supabase, user } = auth;

    const label = String(req.body?.label || '').trim().slice(0, 40) || null;
    const address = String(req.body?.address || '').trim();
    const notes = String(req.body?.notes || '').trim().slice(0, 300) || null;
    const latitude = coordOrNull(req.body?.latitude, -90, 90);
    const longitude = coordOrNull(req.body?.longitude, -180, 180);
    const isDefault = Boolean(req.body?.isDefault);

    if (address.length < 5) return res.status(400).json({ success: false, error: 'Enter the full address.' });
    if (address.length > 500) return res.status(400).json({ success: false, error: 'Address is too long.' });

    const { count } = await supabase
      .from('customer_addresses')
      .select('id', { count: 'exact', head: true })
      .eq('customer_id', user.id);
    if ((count || 0) >= MAX_ADDRESSES) {
      return res.status(400).json({ success: false, error: `You can save up to ${MAX_ADDRESSES} addresses. Remove one first.` });
    }

    // Only one default address per customer (best-effort: clear the old one first).
    if (isDefault) {
      await supabase.from('customer_addresses').update({ is_default: false }).eq('customer_id', user.id).eq('is_default', true);
    }

    const { data, error } = await supabase
      .from('customer_addresses')
      .insert([{ customer_id: user.id, label, address, latitude, longitude, notes, is_default: isDefault, updated_at: new Date().toISOString() }])
      .select(COLUMNS)
      .single();
    if (error) return res.status(400).json({ success: false, error: error.message });
    return res.status(201).json({ success: true, address: mapRow(data) });
  } catch (e) {
    console.error('Create address failed', e);
    return res.status(500).json({ success: false, error: 'Could not save the address' });
  }
});

// DELETE /api/addresses/:id
router.delete('/:id', async (req, res) => {
  try {
    const auth = await authenticate(req, res);
    if (!auth) return undefined;
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ success: false, error: 'id is required' });
    const { error } = await auth.supabase.from('customer_addresses').delete().eq('id', id).eq('customer_id', auth.user.id);
    if (error) return res.status(400).json({ success: false, error: error.message });
    return res.json({ success: true });
  } catch (e) {
    console.error('Delete address failed', e);
    return res.status(500).json({ success: false, error: 'Could not remove the address' });
  }
});

module.exports = router;
