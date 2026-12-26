// Queue = sorted set "dispatch" (score = next time to look at the order).
// Lua scripts run atomically in Redis, so parallel workers cannot double-assign.
const { r, id, publish, OFFER_MS, OFFLINE_MS } = require('./core');
const { surge, rank } = require('./bonus');

const CLAIM = `
local ids = redis.call('ZRANGEBYSCORE','dispatch','-inf',ARGV[1],'LIMIT',0,50)
for _,i in ipairs(ids) do redis.call('ZADD','dispatch',ARGV[1]+5000,i) end
return ids`;

// drop finished orders, wait on a live offer, release an expired one
const PREPARE = `
local o,now = 'o:'..ARGV[1], tonumber(ARGV[2])
if redis.call('HGET',o,'status') ~= 'READY' or redis.call('HEXISTS',o,'rider') == 1 then
  redis.call('ZREM','dispatch',ARGV[1]) return 0 end
local f = redis.call('HGET',o,'offer')
if f then
  local exp = tonumber(redis.call('HGET','f:'..f,'exp'))
  if exp > now then redis.call('ZADD','dispatch',exp,ARGV[1]) return 0 end
  local rd = redis.call('HGET','f:'..f,'rider')
  redis.call('SREM','load:'..rd,ARGV[1]); redis.call('SREM','offers:'..rd,f)
  redis.call('SADD','tried:'..ARGV[1],rd); redis.call('HDEL',o,'offer')
end
return 1`;

// offered orders reserve a capacity slot immediately
const OFFER = `
local oid,rd,f,exp = ARGV[1],ARGV[2],ARGV[3],ARGV[4]
local o = 'o:'..oid
if redis.call('HGET',o,'status') ~= 'READY' or redis.call('HEXISTS',o,'rider') == 1
   or redis.call('HEXISTS',o,'offer') == 1 then return 'STOP' end
if redis.call('SISMEMBER','tried:'..oid,rd) == 1 then return 'SKIP' end
if redis.call('SCARD','load:'..rd) >= tonumber(redis.call('HGET','u:'..rd,'cap')) then return 'SKIP' end
redis.call('SADD','load:'..rd,oid); redis.call('SADD','offers:'..rd,f)
redis.call('HSET','f:'..f,'order',oid,'rider',rd,'exp',exp)
redis.call('HSET',o,'offer',f); redis.call('ZADD','dispatch',exp,oid)
return 'OK'`;

const ACCEPT = `
local f,rd,now = 'f:'..ARGV[1], ARGV[2], tonumber(ARGV[3])
if redis.call('HGET',f,'rider') ~= rd then return 'NOT_FOUND' end
local oid = redis.call('HGET',f,'order'); local o = 'o:'..oid
if redis.call('HGET',o,'rider') == rd and redis.call('HGET',o,'accepted') == ARGV[1] then return oid end
if redis.call('HGET',o,'offer') ~= ARGV[1] or tonumber(redis.call('HGET',f,'exp')) < now
   or redis.call('HGET',o,'status') ~= 'READY' then return 'EXPIRED' end
redis.call('HSET',o,'rider',rd,'accepted',ARGV[1]); redis.call('HDEL',o,'offer')
redis.call('SREM','offers:'..rd,ARGV[1]); redis.call('ZREM','dispatch',oid)
return oid`;

async function dispatch(orderId) {
  const now = Date.now();
  if (!await r.eval(PREPARE, 0, orderId, now)) return;
  const o = await r.hgetall('o:' + orderId);
  const s = await surge();
  const near = await r.geosearch('geo', 'FROMLONLAT', o.rlng, o.rlat,
    'BYRADIUS', s.radius_km, 'km', 'ASC', 'COUNT', 200, 'WITHDIST');
  for (const rider of await rank(o, near, s.batch_drop_km)) {
    if (+(await r.zscore('seen', rider)) < now - OFFLINE_MS) continue;
    const res = await r.eval(OFFER, 0, orderId, rider, id('off'), Date.now() + OFFER_MS);
    if (res !== 'SKIP') return;
  }
  await r.del('tried:' + orderId); // nobody left: start a new round in 5s
}

async function accept(offerId, riderId) {
  const res = await r.eval(ACCEPT, 0, offerId, riderId, Date.now());
  if (res.startsWith('o_')) await publish(res);
  return res;
}

async function sweep() {
  const old = await r.zrangebyscore('seen', '-inf', Date.now() - OFFLINE_MS);
  if (old.length) await r.multi().zrem('geo', ...old).zrem('seen', ...old).exec();
}

function startWorker() {
  const loop = async () => {
    try {
      const ids = await r.eval(CLAIM, 0, Date.now());
      // oldest waiting order gets riders first
      const aged = await Promise.all(ids.map(async i => [i, +(await r.hget('o:' + i, 'at_READY'))]));
      for (const [i] of aged.sort((a, b) => a[1] - b[1])) await dispatch(i);
    } catch (e) { console.error('dispatch', e.message); }
    setTimeout(loop, 200);
  };
  loop();
  setInterval(() => sweep().catch(e => console.error(e.message)), 5000);
}
module.exports = { startWorker, dispatch, accept };
