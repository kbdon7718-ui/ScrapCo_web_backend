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
    gte(c, v) { this.filters.push((r) => r[c] != null && new Date(r[c]) >= new Date(v)); return this; }
    order() { return this; }
    insert(rows) { this.op = 'upsert'; this.payload = rows; this.conflict = ['__never__']; return this; }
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
        const touched = [];
        for (const row of this.payload) {
          const found = rows.find((r) => this.conflict.every((k) => String(r[k]) === String(row[k])));
          if (found) {
            Object.assign(found, row);
            touched.push(found);
          } else {
            const created = { id: `${this.table}-${rows.length + 1}`, ...row };
            rows.push(created);
            touched.push(created);
          }
        }
        data = this.returning ? touched.map((r) => ({ ...r })) : null;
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
    storage: {
      from: () => ({
        createSignedUrls: async (paths) => ({ data: paths.map((p) => ({ path: p, signedUrl: `https://signed.example/${p}` })), error: null }),
      }),
    },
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
  fake.db.pickup_bids = [];
  fake.db.pickup_vendor_blocks = [];
  fake.db.pickup_media = [];
  fake.db.scrap_rates = [];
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

// ------------------------------------------------- board, offers, partners --
const board = require('../services/board');

function boardPickup(extra = {}) {
  return {
    latitude: BASE.lat,
    longitude: BASE.lng,
    address: 'House 12, Gali 4, Sector 5, Narnaul',
    expected_amount: 900,
    pickup_items: [{ estimated_quantity: 10, scrap_type_id: 't1', scrap_types: { name: 'Iron', unit: 'kg', category: 'recyclables' } }],
    ...extra,
  };
}

test('board lists open orders without private details', async () => {
  reset({ pickup: boardPickup(), vendors: [vendor('A', 1)] });
  pickupRow().status = 'NO_VENDOR_AVAILABLE';
  fake.db.scrap_rates = [{ scrap_type_id: 't1', rate_per_kg: 20, is_active: true, effective_from: '2026-01-01' }];
  fake.db.pickup_media = [{ id: 'm1', pickup_id: 'p1', storage_path: 'uploads/u/x.jpg', media_type: 'image', created_at: '2026-01-01' }];
  const posts = await board.listBoard(fake.client, 'A', {});
  assert.equal(posts.length, 1);
  const post = posts[0];
  assert.equal(post.area, 'Sector 5, Narnaul');
  assert.equal(post.estimatedAmount, 200);
  assert.equal(post.expectedAmount, 900);
  assert.deepEqual(post.photos, ['https://signed.example/uploads/u/x.jpg']);
  assert.equal(post.distanceKm, 1);
  assert.deepEqual(post.items, [{ name: 'Iron', unit: 'kg', quantity: 10, category: 'recyclables' }]);
  for (const key of ['address', 'latitude', 'longitude', 'customer_id', 'customerName', 'phone']) {
    assert.equal(post[key], undefined, `board must not expose ${key}`);
  }
  assert.ok(!JSON.stringify(post).includes('House 12'));
});

test('board hides orders beyond 1000 km and orders the vendor was released from', async () => {
  reset({ pickup: boardPickup(), vendors: [vendor('FAR', 1500), vendor('B', 2)] });
  pickupRow().status = 'NO_VENDOR_AVAILABLE';
  assert.equal((await board.listBoard(fake.client, 'FAR', {})).length, 0);
  fake.db.pickup_vendor_blocks = [{ pickup_id: 'p1', vendor_ref: 'B' }];
  assert.equal((await board.listBoard(fake.client, 'B', {})).length, 0);
});

test('taking an order from the board: first vendor wins at the customer price, popups withdrawn', async () => {
  reset({ pickup: boardPickup(), vendors: [vendor('A', 1), vendor('B', 1), vendor('C', 1)] });
  await dispatcher.dispatchPickup('p1');
  calls.length = 0;
  const [x, y] = await Promise.all([
    dispatcher.assignVendor('p1', 'C', { agreedAmount: 900 }),
    dispatcher.assignVendor('p1', 'B', { agreedAmount: 900 }),
  ]);
  assert.equal([x, y].filter(Boolean).length, 1);
  assert.equal(pickupRow().status, 'ASSIGNED');
  assert.equal(pickupRow().agreed_amount, 900);
  await flush();
  assert.equal(withdrawnFrom().length, 2);
});

test('price offers: vendor offers, customer picks one, other offers declined', async () => {
  reset({ pickup: boardPickup(), vendors: [vendor('A', 1), vendor('B', 3)] });
  pickupRow().status = 'NO_VENDOR_AVAILABLE';
  const bad = await board.placeBid(fake.client, { pickupId: 'p1', vendorRef: 'A', amount: 0 });
  assert.equal(bad.status, 400);
  const a = await board.placeBid(fake.client, { pickupId: 'p1', vendorRef: 'A', amount: 850, note: 'Can come today' });
  const b = await board.placeBid(fake.client, { pickupId: 'p1', vendorRef: 'B', amount: 950 });
  assert.ok(a.bid.id && b.bid.id);
  const updated = await board.placeBid(fake.client, { pickupId: 'p1', vendorRef: 'A', amount: 1000 });
  assert.equal(updated.bid.amount, 1000);
  assert.equal(fake.db.pickup_bids.length, 2, 'one offer per vendor, updated in place');

  const forCustomer = (await board.pendingBidsByPickup(fake.client, ['p1'])).get('p1');
  assert.equal(forCustomer.length, 2);
  assert.equal(forCustomer[0].vendor_ref, undefined, 'customer sees no vendor ids');

  const bidB = fake.db.pickup_bids.find((x) => x.vendor_ref === 'B');
  const won = await dispatcher.assignVendor('p1', 'B', { agreedAmount: 950, bidId: bidB.id });
  assert.equal(won.assigned_vendor_ref, 'B');
  assert.equal(pickupRow().agreed_amount, 950);
  const statuses = Object.fromEntries(fake.db.pickup_bids.map((x) => [x.vendor_ref, x.status]));
  assert.deepEqual(statuses, { A: 'declined', B: 'accepted' });

  const late = await board.placeBid(fake.client, { pickupId: 'p1', vendorRef: 'A', amount: 1200 });
  assert.equal(late.status, 409);
});

test('change partner: released vendor is blocked, others offered again, declined offers reopen', async () => {
  reset({ pickup: boardPickup(), vendors: [vendor('A', 1), vendor('B', 1.5)] });
  pickupRow().status = 'NO_VENDOR_AVAILABLE';
  await board.placeBid(fake.client, { pickupId: 'p1', vendorRef: 'A', amount: 800 });
  await board.placeBid(fake.client, { pickupId: 'p1', vendorRef: 'B', amount: 950 });
  const bidB = fake.db.pickup_bids.find((x) => x.vendor_ref === 'B');
  await dispatcher.assignVendor('p1', 'B', { agreedAmount: 950, bidId: bidB.id });
  calls.length = 0;

  const released = await dispatcher.releaseVendor('p1');
  assert.deepEqual(released, { released: 'B' });
  assert.equal(pickupRow().status, 'FINDING_VENDOR');
  assert.equal(pickupRow().agreed_amount, null);
  assert.deepEqual(offersTo(), ['A'], 'search restarts without the released vendor');
  const statuses = Object.fromEntries(fake.db.pickup_bids.map((x) => [x.vendor_ref, x.status]));
  assert.deepEqual(statuses, { A: 'pending', B: 'withdrawn' });

  assert.equal(await dispatcher.assignVendor('p1', 'B'), null, 'released vendor cannot take it back');
  assert.equal(await dispatcher.confirmVendorAcceptance('p1', 'B'), null);
});

test('change partner is refused once the trip has started', async () => {
  reset({ pickup: boardPickup(), vendors: [vendor('A', 1)] });
  pickupRow().status = 'ON_THE_WAY';
  pickupRow().assigned_vendor_ref = 'A';
  assert.equal(await dispatcher.releaseVendor('p1'), null);
  assert.equal(pickupRow().status, 'ON_THE_WAY');
});

test('popup offers carry photos and the customer price; accepting sets the agreed price', async () => {
  reset({ pickup: boardPickup(), vendors: [vendor('A', 1)] });
  fake.db.pickup_media = [{ id: 'm1', pickup_id: 'p1', storage_path: 'uploads/u/y.jpg', media_type: 'image', created_at: '2026-01-01' }];
  await dispatcher.dispatchPickup('p1');
  const sent = calls.find((c) => c.url.endsWith('/api/offer')).body;
  assert.deepEqual(sent.photos, ['https://signed.example/uploads/u/y.jpg']);
  assert.equal(sent.expected_amount, 900);
  await dispatcher.confirmVendorAcceptance('p1', 'A');
  assert.equal(pickupRow().agreed_amount, 900);
});
// ------------------------------------------------------------ vendor notices --
const noticesTo = () => calls.filter((c) => c.url.endsWith('/api/vendor/notify')).map((c) => [c.body.vendor_id, c.body.title]);

test('vendors are told when their offer is accepted, when they are released, and when the customer cancels', async () => {
  reset({ pickup: boardPickup(), vendors: [vendor('A', 1), vendor('B', 2)] });
  pickupRow().status = 'NO_VENDOR_AVAILABLE';
  await board.placeBid(fake.client, { pickupId: 'p1', vendorRef: 'B', amount: 950 });
  const bidB = fake.db.pickup_bids.find((x) => x.vendor_ref === 'B');
  calls.length = 0;
  await dispatcher.assignVendor('p1', 'B', { agreedAmount: 950, bidId: bidB.id });
  await flush();
  assert.deepEqual(noticesTo(), [['B', 'Customer accepted your offer']]);
  assert.match(calls.find((c) => c.url.endsWith('/api/vendor/notify')).body.body, /₹950/);

  calls.length = 0;
  await dispatcher.releaseVendor('p1');
  await flush();
  assert.deepEqual(noticesTo(), [['B', 'Customer chose another partner']]);

  calls.length = 0;
  pickupRow().status = 'CANCELLED';
  await dispatcher.cancelDispatch('p1', 'A');
  await flush();
  assert.deepEqual(noticesTo(), [['A', 'Pickup cancelled by the customer']]);
});

test('taking an order from the board yourself sends no notice', async () => {
  reset({ pickup: boardPickup(), vendors: [vendor('A', 1)] });
  pickupRow().status = 'NO_VENDOR_AVAILABLE';
  calls.length = 0;
  await dispatcher.assignVendor('p1', 'A', { agreedAmount: 900 });
  await flush();
  assert.deepEqual(noticesTo(), []);
});