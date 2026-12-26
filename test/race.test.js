// Parallel dispatch race test. Uses Redis DB 15 and WIPES it.
process.env.REDIS_URL = 'redis://localhost:6379/15';
const test = require('node:test');
const assert = require('node:assert');
const { r, sub } = require('../src/core');
const { dispatch, accept } = require('../src/dispatch');

test('no double assignment, capacity respected', async t => {
  t.after(() => { r.disconnect(); sub.disconnect(); });
  await r.flushdb();
  for (let i = 0; i < 5; i++) {
    await r.hset('u:r' + i, { role: 'rider', cap: 2 });
    await r.geoadd('geo', 77.45, 28.66, 'r' + i);
    await r.zadd('seen', Date.now(), 'r' + i);
  }
  const ids = Array.from({ length: 30 }, (_, i) => 'o_' + i);
  for (const o of ids) await r.hset('o:' + o, { id: o, status: 'READY', total: 1, rlat: 28.66, rlng: 77.45, lat: 28.67, lng: 77.46 });
  await Promise.all([...ids, ...ids, ...ids].map(dispatch));
  let accepted = 0;
  for (let i = 0; i < 5; i++) {
    const offers = await r.smembers('offers:r' + i);
    assert.ok(offers.length <= 2);
    const res = await Promise.all(offers.map(f => accept(f, 'r' + i)));
    accepted += res.filter(x => x.startsWith('o_')).length;
    assert.ok(await r.scard('load:r' + i) <= 2);
  }
  assert.strictEqual(accepted, 10);
});
