// Uses Redis DB 15 and WIPES it.
process.env.REDIS_URL = 'redis://localhost:6379/15';
const test = require('node:test');
const assert = require('node:assert');
const { r, sub } = require('../src/core');
const { limit, surge, rank, route } = require('../src/bonus');

const spot = { rlat: 28.66, rlng: 77.45, lat: 28.67, lng: 77.46 };

test('bonus: batching, surge, rate limit', async t => {
  t.after(() => { r.disconnect(); sub.disconnect(); });
  await r.flushdb();
  await r.hset('o:a', { id: 'a', status: 'READY', rider: 'busy', ...spot });
  await r.sadd('load:busy', 'a');
  const near = [['idle', '0.1'], ['busy', '0.5']];
  assert.deepStrictEqual(await rank(spot, near, 2), ['busy', 'idle']);
  assert.deepStrictEqual(await rank({ ...spot, lat: 28.75 }, near, 2), ['idle', 'busy']);
  assert.deepStrictEqual((await route('busy')).map(s => s.type), ['PICKUP', 'DROP']);

  await r.zadd('dispatch', 0, 'x');
  assert.strictEqual((await surge()).radius_km, 8);

  const mw = limit('t', 2), res = { set() {} };
  const hit = () => new Promise(ok => mw({ ip: '1' }, res, ok));
  assert.strictEqual(await hit(), undefined);
  assert.strictEqual(await hit(), undefined);
  assert.strictEqual((await hit()).status, 429);
});
