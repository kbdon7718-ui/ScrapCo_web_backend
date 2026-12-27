/**
 * Route smoke tests: security and validation paths only. None of these requests
 * reach Supabase, so the suite needs no database and touches no real data.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');

process.env.VENDOR_WEBHOOK_SECRET = 'test-secret';
process.env.ALLOW_UNSIGNED_VENDOR_LOCATION = 'false';
// Dummy values so the Supabase clients can be constructed. They are never contacted.
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'anon-test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-test';

const app = express();
app.use(
  express.json({
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use('/api/vendor', require('../routes/vendor'));
app.use('/api/addresses', require('../routes/addresses'));
app.use('/api/pickups', require('../routes/pickups'));

let server;
let base;
test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

async function post(path, body, headers = {}) {
  const raw = JSON.stringify(body);
  const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: raw });
  return { status: res.status, json: await res.json().catch(() => null), raw };
}
const sign = (raw) => crypto.createHmac('sha256', 'test-secret').update(raw).digest('hex');
async function signedPost(path, body) {
  const raw = JSON.stringify(body);
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-scrapco-signature': sign(raw) },
    body: raw,
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

test('vendor location: unsigned request is refused when unsigned pings are switched off', async () => {
  const r = await post('/api/vendor/location', { vendor_id: 'v1', latitude: 28.6, longitude: 77.2, offer_url: 'https://evil.example/hook' });
  assert.equal(r.status, 401);
});

test('vendor location: wrong signature is refused', async () => {
  const r = await post('/api/vendor/location', { vendor_id: 'v1', latitude: 28.6, longitude: 77.2 }, { 'x-scrapco-signature': 'deadbeef' });
  assert.equal(r.status, 401);
});

test('vendor location: signed request with a private offer_url is rejected', async () => {
  for (const url of ['http://localhost:5000/api/offer', 'http://169.254.169.254/latest/meta-data', 'http://10.0.0.5/x']) {
    const r = await signedPost('/api/vendor/location', { vendor_id: 'v1', latitude: 28.6, longitude: 77.2, offer_url: url });
    assert.equal(r.status, 400, url);
    assert.match(r.json.error, /public URL/);
  }
});

test('vendor location: signed request with bad coordinates is rejected', async () => {
  const r = await signedPost('/api/vendor/location', { vendor_id: 'v1', latitude: 200, longitude: 77.2, offer_url: 'https://example.com/offer' });
  assert.equal(r.status, 400);
});

test('vendor location: vendor_id is required', async () => {
  const r = await signedPost('/api/vendor/location', { latitude: 28.6, longitude: 77.2 });
  assert.equal(r.status, 400);
});

test('other vendor routes still need a valid signature', async () => {
  for (const path of ['/api/vendor/accept', '/api/vendor/reject', '/api/vendor/on-the-way', '/api/vendor/availability']) {
    const r = await post(path, { pickupId: 'x', vendor_id: 'v1' });
    assert.equal(r.status, 401, path);
  }
});

test('customer routes need a sign-in token', async () => {
  const get = async (path) => (await fetch(base + path)).status;
  assert.equal(await get('/api/addresses'), 401);
  assert.equal(await get('/api/pickups'), 401);
  assert.equal(await get('/api/pickups/11111111-1111-1111-1111-111111111111'), 401);
  assert.equal((await post('/api/addresses', { address: '12 MG Road, Delhi' })).status, 401);
  assert.equal((await post('/api/pickups/media', { dataUrl: 'data:image/png;base64,AAAA' })).status, 401);
  assert.equal((await post('/api/pickups/11111111-1111-1111-1111-111111111111/cancel', {})).status, 401);
});

test('booking is validated before anything else', async () => {
  const noItems = await post('/api/pickups', { address: '12 MG Road', timeSlot: 'Morning' });
  assert.equal(noItems.status, 400);
  const noSlot = await post('/api/pickups', { address: '12 MG Road', items: [{ scrapTypeId: 'x', estimatedQuantity: 2 }] });
  assert.equal(noSlot.status, 400);
  const badPhone = await post('/api/pickups', {
    address: '12 MG Road',
    timeSlot: 'Morning',
    contactPhone: '123',
    items: [{ scrapTypeId: 'x', estimatedQuantity: 2 }],
  });
  assert.equal(badPhone.status, 400);
});
