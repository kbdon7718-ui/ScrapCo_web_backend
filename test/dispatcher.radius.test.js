/* Radius broadcast dispatch: runs against an in-memory fake of the Supabase
 * query builder and a mocked fetch, so no real vendor receives anything. */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// ---------------------------------------------------------------- fake DB ---
function createFakeDb() {
  const db = { pickups: [], pickup_offers: [], vendor_backends: [], pickup_vendor_rejections: [], profiles: [] };

  class Query {
    constructor(table) {
      this.table = table;
      this.filters = [];
      this.op = 'select';
      this.returning = false;
      this.limitN = null;
      this.single = false;
    }
    select() {
      if (this.op !== 'select') this.returning = true;
      return this;
    }
    update(payload) { this.op = 'update'; this.payload = payload; return this; }
    upsert(rows, opts) { this.op = 'upsert'; this.payload = rows; this.conflict = (opts?.onConflict || '').split(','); return this; }
    delete() { this.op = 'delete'; return this; }
    eq(c, v) { this.filters.push((r) => String(r[c]) === String(v)); return this; }
    in(c, arr) { const s = arr.map(String); this.filters.push((r) => s.includes(String(r[c]))); return this; }
    is(c, v) { this.filters.push((r) => (r[c] ?? null) === v); return this; }
    not(c, _op, v) { this.filters.push((r) => (r[c] ?? null) !== v); return this; }
    lt(c, v) { this.filters.push((r) => r[c] != null && new Date(r[c]) < new Date(v)); return this; }
    limit(n) { this.limitN = n; return this; }
    maybeSingle() { this.single = true; return this.exec(); }
    then(resolve, reject) { return this.exec().then(resolve, reject); }
    async exec() {
      const rows = db[this.table] || (db[this.table] = []);
      const matched = rows.filter((r) => this.filters.every((f) => f(r)));
      let data = null;
      if (this.op === 'select') data = matched.slice(0, this.limitN ?? undefined).map((r) => ({ ...r }));
      if (this.op === 'update') {
        matched.forEach((r) => Object.assign(r, this.payload));
        data = this.returning ? matched.map((r) => ({ ...r })) : null;
      }
      if (this.op === 'upsert') {
        for (const row of this.payload) {
          const found = rows.find((r) => this.conflict.every((k) => String(r[k]) === String(row[k])));
          if (found) Object.assign(found, row);
          else rows.push({ ...row });
        }
      }
      if (this.op === 'delete') db[this.table] = rows.filter((r) => !matched.includes(r));
      if (this.single) {
        const arr = Array.isArray(data) ? data : [];
        if (arr.length > 1) return { data: null, error: { message: 'multiple rows' } };
        return { data: arr[0] || null, error: null };
      }
      return { data, error: null };
    }
  }

  const client = {
    from: (table) => new Query(table),
    auth: { admin: { getUserById: async () => ({ data: null }) } },
  };
  return { db, client };
}

// --------------------------------------------------------------- wiring -----
const fake = createFakeDb();
const clientPath = path.join(__dirname, '..', 'supabase', 'client.js');
require.cache[clientPath] = { id: clientPath, filename: clientPath, loaded: true, exports: { createServiceClient: () => fake.client } };

const calls = [];
const failingVendors = new Set();
global.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  calls.push({ url, body });
  if (failingVendors.has(body.vendor_id) && url.endsWith('/api/offer')) {
    return { ok: false, status: 503, text: async () => 'down' };
  }
  return { ok: true, status: 200, text: async () => '' };
};

process.env.NODE_ENV = 'test';
const dispatcher = require('../services/dispatcher');
const { advanceWave } = dispatcher._internal;

// Base point (Narnaul). ~0.009 degrees latitude is ~1 km.
const BASE = { lat: 28.05, lng: 76.12 };
const north = (km) => ({ latitude: BASE.lat + km / 111.2, longitude: BASE.lng });

function vendor(id, km, extra = {}) {
  const at = north(km);
  return { vendor_id: id, latitude: at.latitude, longitude: at.longitude, offer_url: 'https://gd.example.com/api/offer', is_available: true, ...extra };
}

function reset({ vendors, pickup }) {
  fake.db.pickups = [{ id: 'p1', status: 'REQUESTED', created_at: new Date().toISOString(), ...pickup }];
  fake.db.pickup_offers = [];
  fake.db.vendor_backends = vendors;
  calls.length = 0;
  failingVendors.clear();
}

const pickupRow = () => fake.db.pickups[0];
const offersTo = () => calls.filter((c) => c.url.endsWith('/api/offer')).map((c) => c.body.vendor_id).sort();
const withdrawnFrom = () => calls.filter((c) => c.url.endsWith('/offer/withdraw')).map((c) => c.body.vendor_id).sort();
const flush = () => new Promise((r) => setTimeout(r, 20));
function expireCurrentRing() {
  pickupRow().assignment_expires_at = new Date(Date.now() - 1000).toISOString();
}

// ----------------------------------------------------------------- tests ----
test('first ring goes to every available vendor within 2 km at once', async () => {
  reset({
    pickup: { latitude: BASE.lat, longitude: BASE.lng },
    vendors: [vendor('A', 1), vendor('B', 1.5), vendor('OFF', 1, { is_available: false }), vendor('C', 4), vendor('D', 30)],
  });
  await dispatcher.dispatchPickup('p1');
  assert.deepEqual(offersTo(), ['A', 'B']);
  assert.equal(pickupRow().status, 'FINDING_VENDOR');
  assert.equal(pickupRow().dispatch_radius_km, 2);
  assert.ok(new Date(pickupRow().assignment_expires_at) > new Date());
});

test('first accept wins and the offer is withdrawn from the others', async () => {
  const won = await dispatcher.confirmVendorAcceptance('p1', 'B');
  assert.equal(won.status, 'ASSIGNED');
  assert.equal(pickupRow().assigned_vendor_ref, 'B');
  await flush();
  assert.deepEqual(withdrawnFrom(), ['A']);
  const late = await dispatcher.confirmVendorAcceptance('p1', 'A');
  assert.equal(late, null);
});

test('two vendors accepting at the same moment: only one gets it', async () => {
  reset({ pickup: { latitude: BASE.lat, longitude: BASE.lng }, vendors: [vendor('A', 1), vendor('B', 1)] });
  await dispatcher.dispatchPickup('p1');
  const [a, b] = await Promise.all([
    dispatcher.confirmVendorAcceptance('p1', 'A'),
    dispatcher.confirmVendorAcceptance('p1', 'B'),
  ]);
  assert.equal([a, b].filter(Boolean).length, 1);
});

test('when the whole ring rejects, the next ring is tried right away', async () => {
  reset({
    pickup: { latitude: BASE.lat, longitude: BASE.lng },
    vendors: [vendor('A', 1), vendor('B', 1.5), vendor('C', 4), vendor('D', 30)],
  });
  await dispatcher.dispatchPickup('p1');
  calls.length = 0;

  const first = await dispatcher.handleVendorRejection('p1', 'A');
  assert.deepEqual(first, { waiting: true });
  assert.deepEqual(offersTo(), []);

  await dispatcher.handleVendorRejection('p1', 'B');
  assert.deepEqual(offersTo(), ['C']);
  assert.equal(pickupRow().dispatch_radius_km, 5);
});

test('no answer in time: ring expires, empty rings are skipped, rejected vendors are not asked again', async () => {
  calls.length = 0;
  expireCurrentRing();
  await dispatcher._internal.sweepExpiredOffersOnce();
  await flush();
  // 20 km ring has nobody new (C was already asked), so it jumps to 50 km for D.
  assert.deepEqual(offersTo(), ['D']);
  assert.equal(pickupRow().dispatch_radius_km, 50);
  assert.deepEqual(withdrawnFrom(), ['C']);
  const statuses = Object.fromEntries(fake.db.pickup_offers.map((o) => [o.vendor_ref, o.status]));
  assert.deepEqual(statuses, { A: 'rejected', B: 'rejected', C: 'expired', D: 'offered' });

  const won = await dispatcher.confirmVendorAcceptance('p1', 'D');
  assert.equal(won.assigned_vendor_ref, 'D');
});

test('an expired offer cannot be accepted', async () => {
  reset({ pickup: { latitude: BASE.lat, longitude: BASE.lng }, vendors: [vendor('A', 1), vendor('C', 4)] });
  await dispatcher.dispatchPickup('p1');
  expireCurrentRing();
  await dispatcher._internal.sweepExpiredOffersOnce();
  assert.equal(await dispatcher.confirmVendorAcceptance('p1', 'A'), null);
  assert.equal(pickupRow().status, 'FINDING_VENDOR');
});

test('nearest vendor 40 km away: small rings are skipped without waiting', async () => {
  reset({ pickup: { latitude: BASE.lat, longitude: BASE.lng }, vendors: [vendor('FAR', 40)] });
  await dispatcher.dispatchPickup('p1');
  assert.deepEqual(offersTo(), ['FAR']);
  assert.equal(pickupRow().dispatch_radius_km, 50);
});

test('unreachable vendor backend: moves to the next ring immediately', async () => {
  reset({ pickup: { latitude: BASE.lat, longitude: BASE.lng }, vendors: [vendor('DOWN', 1), vendor('UP', 3)] });
  failingVendors.add('DOWN');
  await dispatcher.dispatchPickup('p1');
  assert.deepEqual(offersTo(), ['DOWN', 'UP']); // a 503 is not retried
  assert.equal(pickupRow().dispatch_radius_km, 5);
});

test('nobody within 1000 km: marked no vendor available', async () => {
  reset({ pickup: { latitude: BASE.lat, longitude: BASE.lng }, vendors: [vendor('X', 3000)] });
  await dispatcher.dispatchPickup('p1');
  assert.deepEqual(offersTo(), []);
  assert.equal(pickupRow().status, 'NO_VENDOR_AVAILABLE');
});

test('last ring times out: marked no vendor available', async () => {
  reset({ pickup: { latitude: BASE.lat, longitude: BASE.lng }, vendors: [vendor('A', 900)] });
  await dispatcher.dispatchPickup('p1');
  assert.equal(pickupRow().dispatch_radius_km, 1000);
  expireCurrentRing();
  await advanceWave('p1', pickupRow().dispatch_wave);
  assert.equal(pickupRow().status, 'NO_VENDOR_AVAILABLE');
});

test('pickup without GPS goes to all available vendors in one round', async () => {
  reset({ pickup: { latitude: null, longitude: null }, vendors: [vendor('A', 1), vendor('B', 300), vendor('C', 3000)] });
  await dispatcher.dispatchPickup('p1');
  assert.deepEqual(offersTo(), ['A', 'B', 'C']);
  await dispatcher.handleVendorRejection('p1', 'A');
  await dispatcher.handleVendorRejection('p1', 'B');
  await dispatcher.handleVendorRejection('p1', 'C');
  assert.equal(pickupRow().status, 'NO_VENDOR_AVAILABLE');
});

test('customer cancel withdraws open offers', async () => {
  reset({ pickup: { latitude: BASE.lat, longitude: BASE.lng }, vendors: [vendor('A', 1), vendor('B', 1)] });
  await dispatcher.dispatchPickup('p1');
  pickupRow().status = 'CANCELLED';
  await dispatcher.cancelDispatch('p1');
  assert.deepEqual(withdrawnFrom(), ['A', 'B']);
  assert.equal(await dispatcher.confirmVendorAcceptance('p1', 'A'), null);
});

test('retry after "no vendor" starts again from 2 km and can ask the same vendors', async () => {
  reset({ pickup: { latitude: BASE.lat, longitude: BASE.lng }, vendors: [vendor('A', 1)] });
  await dispatcher.dispatchPickup('p1');
  await dispatcher.handleVendorRejection('p1', 'A');
  assert.equal(pickupRow().status, 'NO_VENDOR_AVAILABLE');
  calls.length = 0;
  await dispatcher.dispatchPickup('p1');
  assert.deepEqual(offersTo(), ['A']);
  assert.equal(pickupRow().dispatch_radius_km, 2);
});

test('legacy one-by-one offer still in flight can be accepted', async () => {
  reset({
    pickup: {
      status: 'FINDING_VENDOR',
      latitude: BASE.lat,
      longitude: BASE.lng,
      assigned_vendor_ref: 'OLD',
      assignment_expires_at: new Date(Date.now() + 60000).toISOString(),
    },
    vendors: [vendor('OLD', 1)],
  });
  const won = await dispatcher.confirmVendorAcceptance('p1', 'OLD');
  assert.equal(won.status, 'ASSIGNED');
});
