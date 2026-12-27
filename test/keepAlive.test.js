const test = require('node:test');
const assert = require('node:assert/strict');
const { keepAliveIntervalMs, keepAliveTargets, pingOnce, startKeepAlive } = require('../services/keepAlive');

test('keep-alive does nothing outside Render', () => {
  assert.deepEqual(keepAliveTargets({}), []);
  assert.equal(startKeepAlive({ env: {}, fetchImpl: async () => ({ ok: true }) }), null);
});

test('on Render it pings itself and the sibling service', () => {
  assert.deepEqual(keepAliveTargets({ RENDER_EXTERNAL_URL: 'https://scrapco-web-backend.onrender.com/' }), [
    'https://scrapco-web-backend.onrender.com/health',
    'https://gd-10-0-backend-2.onrender.com/health',
  ]);
});

test('KEEP_ALIVE=0 turns it off; KEEP_ALIVE_URLS replaces the sibling and ignores junk', () => {
  assert.deepEqual(keepAliveTargets({ RENDER_EXTERNAL_URL: 'https://a.onrender.com', KEEP_ALIVE: 'off' }), []);
  assert.deepEqual(
    keepAliveTargets({ RENDER_EXTERNAL_URL: 'https://a.onrender.com', KEEP_ALIVE_URLS: 'https://b.example.com/health, nope' }),
    ['https://a.onrender.com/health', 'https://b.example.com/health']
  );
});

test('interval stays under the 15 minute sleep limit', () => {
  assert.equal(keepAliveIntervalMs({}), 8 * 60 * 1000);
  assert.equal(keepAliveIntervalMs({ KEEP_ALIVE_MS: String(3600 * 1000) }), 14 * 60 * 1000);
  assert.equal(keepAliveIntervalMs({ KEEP_ALIVE_MS: 'abc' }), 8 * 60 * 1000);
});

test('a failed ping is reported instead of thrown', async () => {
  const bad = await pingOnce('https://x.example/health', async () => { throw new Error('down'); });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'down');
  const good = await pingOnce('https://x.example/health', async () => ({ ok: true, status: 200 }));
  assert.equal(good.ok, true);
});

test('timers are scheduled and can be stopped', () => {
  const scheduled = [];
  const cleared = [];
  const stop = startKeepAlive({
    env: { RENDER_EXTERNAL_URL: 'https://a.onrender.com', KEEP_ALIVE_URLS: '' },
    fetchImpl: async () => ({ ok: true, status: 200 }),
    logger: { log() {}, warn() {} },
    setOnce: (fn, ms) => { scheduled.push(['once', ms]); return { unref() {} }; },
    setTimer: (fn, ms) => { scheduled.push(['every', ms]); return { unref() {} }; },
  });
  assert.deepEqual(scheduled, [['once', 60000], ['every', 480000]]);
  assert.equal(typeof stop, 'function');
  stop();
});