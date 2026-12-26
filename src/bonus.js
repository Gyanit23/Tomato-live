// Bonus: rate limiting, 2-order batching, surge-aware assignment.
const { r, km, ApiError, OFFLINE_MS, RADIUS_KM } = require('./core');

const limit = (name, max) => async (req, res, next) => {
  try {
    const key = `rl:${name}:${req.user?.sub || req.ip}:${Math.floor(Date.now() / 60000)}`;
    const [[, n]] = await r.multi().incr(key).expire(key, 120).exec();
    if (n <= max) return next();
    res.set('Retry-After', String(60 - new Date().getSeconds()));
    next(new ApiError(429, 'RATE_LIMITED', 'Too many requests, try again shortly'));
  } catch (e) { next(e); }
};

let cache = { at: 0 };
async function surge() {
  if (Date.now() - cache.at < 1000) return cache;
  const waiting = await r.zcard('dispatch');
  let free = 0;
  for (const rd of await r.zrangebyscore('seen', Date.now() - OFFLINE_MS, '+inf'))
    if (await r.scard('load:' + rd) < +(await r.hget('u:' + rd, 'cap'))) free++;
  const active = waiting > free;
  cache = { at: Date.now(), active, waiting, free_riders: free,
    radius_km: active ? 8 : RADIUS_KM, batch_drop_km: active ? 3 : 2 };
  return cache;
}

const rest = o => ({ lat: +o.rlat, lng: +o.rlng });
const drop = o => ({ lat: +o.lat, lng: +o.lng });

// near = [[riderId, distanceKm]] sorted by distance. Riders who can batch go first.
async function rank(order, near, dropKm) {
  const batch = [], others = [];
  for (const [rider, dist] of near) {
    const load = await r.smembers('load:' + rider);
    let fits = false;
    if (load.length === 1 && +dist <= 1.5) {
      const o = await r.hgetall('o:' + load[0]);
      fits = o.rider === rider && o.status === 'READY' &&
        km(rest(o), rest(order)) <= 1 && km(drop(o), drop(order)) <= dropKm;
    }
    (fits ? batch : others).push(rider);
  }
  return [...batch, ...others];
}

// Stop order: all pickups first, then nearest drop next.
async function route(riderId) {
  const all = await Promise.all((await r.smembers('load:' + riderId)).map(i => r.hgetall('o:' + i)));
  const mine = all.filter(o => o.rider === riderId);
  const stops = mine.filter(o => o.status === 'READY').map(o => ({ type: 'PICKUP', order_id: o.id, ...rest(o) }));
  const left = [...mine];
  let at = stops.at(-1) || (left[0] && rest(left[0]));
  while (left.length) {
    left.sort((a, b) => km(at, drop(a)) - km(at, drop(b)));
    const o = left.shift();
    at = drop(o);
    stops.push({ type: 'DROP', order_id: o.id, ...at });
  }
  return stops;
}
module.exports = { limit, surge, rank, route };
