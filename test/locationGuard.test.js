const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isPrivateHost,
  validateOfferUrl,
  allowPrivateOfferUrls,
  validCoords,
  authorizeLocation,
} = require('../vendor/locationGuard');

test('isPrivateHost blocks local and internal hosts', () => {
  for (const h of [
    'localhost', 'app.localhost', '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.5',
    '169.254.169.254', '0.0.0.0', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1',
    'backend', 'db.internal', 'printer.local',
  ]) {
    assert.equal(isPrivateHost(h), true, `${h} should be private`);
  }
});

test('isPrivateHost allows public hosts', () => {
  for (const h of ['gd-10-0-backend-2.onrender.com', 'example.com', '8.8.8.8', '172.15.0.1', '172.32.0.1', '193.168.1.1']) {
    assert.equal(isPrivateHost(h), false, `${h} should be public`);
  }
});

test('validateOfferUrl accepts public https and rejects bad input', () => {
  assert.equal(validateOfferUrl('https://gd-10-0-backend-2.onrender.com/api/offer').ok, true);
  assert.equal(validateOfferUrl('http://example.com/offer').ok, true);
  assert.equal(validateOfferUrl('ftp://example.com/x').ok, false);
  assert.equal(validateOfferUrl('not a url').ok, false);
  assert.equal(validateOfferUrl('https://user:pw@example.com/x').ok, false);
  assert.equal(validateOfferUrl('http://169.254.169.254/latest/meta-data').ok, false);
  assert.equal(validateOfferUrl('http://localhost:5000/api/offer').ok, false);
  assert.equal(validateOfferUrl('http://localhost:5000/api/offer', { allowPrivate: true }).ok, true);
});

test('allowPrivateOfferUrls only in dev/test or when explicitly enabled', () => {
  assert.equal(allowPrivateOfferUrls({}), false);
  assert.equal(allowPrivateOfferUrls({ NODE_ENV: 'production' }), false);
  assert.equal(allowPrivateOfferUrls({ NODE_ENV: 'development' }), true);
  assert.equal(allowPrivateOfferUrls({ NODE_ENV: 'production', ALLOW_LOCAL_OFFER_URLS: 'true' }), true);
});

test('validCoords', () => {
  assert.equal(validCoords(28.6, 77.2), true);
  assert.equal(validCoords(91, 0), false);
  assert.equal(validCoords(0, -181), false);
  assert.equal(validCoords(NaN, 0), false);
});

test('authorizeLocation: signed, bad signature and unsigned modes', () => {
  const good = () => ({ ok: true });
  const bad = () => ({ ok: false, error: 'Invalid signature' });

  assert.deepEqual(authorizeLocation({ headers: { 'x-scrapco-signature': 'abc' } }, good, {}), { allow: true, signed: true });

  const rejected = authorizeLocation({ headers: { 'x-scrapco-signature': 'abc' } }, bad, {});
  assert.equal(rejected.allow, false);
  assert.equal(rejected.status, 401);

  // No signature: allowed as legacy unsigned ping by default...
  assert.deepEqual(authorizeLocation({ headers: {} }, good, {}), { allow: true, signed: false });
  // ...and refused once the flag is switched off.
  const strict = authorizeLocation({ headers: {} }, good, { ALLOW_UNSIGNED_VENDOR_LOCATION: 'false' });
  assert.equal(strict.allow, false);
  assert.equal(strict.status, 401);
});
