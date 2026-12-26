const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const swagger = require('swagger-ui-express');
const { r, sub, SECRET, ApiError, fail, id, sign, view, publish } = require('./core');
const { startWorker, accept } = require('./dispatch');
const support = require('./support');
const { limit, surge, route } = require('./bonus');

const app = express();
app.set('trust proxy', 1);
const h = fn => (req, res, next) => fn(req, res).catch(next);
const num = (v, min, max, name) =>
  (typeof v === 'number' && v >= min && v <= max) ? v : fail(400, 'VALIDATION', `Invalid ${name}`);
const point = p => ({ lat: num(p?.lat, -85, 85, 'lat'), lng: num(p?.lng, -180, 180, 'lng') });
const auth = (...roles) => (req, res, next) => {
  try {
    const t = req.headers.authorization?.replace('Bearer ', '') || req.query.token;
    req.user = jwt.verify(t, SECRET);
  } catch { return next(new ApiError(401, 'UNAUTHORIZED', 'Valid token required')); }
  if (roles.length && !roles.includes(req.user.role))
    return next(new ApiError(403, 'FORBIDDEN', 'Role not allowed'));
  next();
};

// ---- payment webhook (needs raw body, so it comes before express.json) ----
const PAY = `
local o = 'o:'..ARGV[2]
if redis.call('SISMEMBER','events',ARGV[1]) == 1 then return 'REPLAY' end
if redis.call('EXISTS',o) == 0 then return 'NOT_FOUND' end
if tonumber(redis.call('HGET',o,'total')) ~= tonumber(ARGV[3]) then return 'AMOUNT' end
if redis.call('HGET',o,'status') == 'CANCELLED' then return 'CANCELLED' end
redis.call('SADD','events',ARGV[1]); redis.call('HSET',o,'paid','1')
return 'OK'`;
app.post('/api/payments/webhook', express.raw({ type: '*/*' }), h(async (req, res) => {
  const m = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(req.headers['x-signature'] || '');
  if (!m || !Buffer.isBuffer(req.body)) fail(401, 'BAD_SIGNATURE', 'Missing signature');
  const want = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test')
    .update(m[1] + '.').update(req.body).digest();
  if (!crypto.timingSafeEqual(want, Buffer.from(m[2], 'hex'))) fail(401, 'BAD_SIGNATURE', 'Signature mismatch');
  if (Math.abs(Date.now() / 1000 - +m[1]) > 300) fail(401, 'STALE', 'Timestamp too old');
  let e;
  try { e = JSON.parse(req.body); } catch { fail(400, 'VALIDATION', 'Bad JSON'); }
  if (!e?.id || e.type !== 'payment.succeeded' || !e.data?.order_id) fail(400, 'VALIDATION', 'Bad event');
  const out = await r.eval(PAY, 0, e.id, e.data.order_id, e.data.amount);
  if (out !== 'OK') fail(out === 'NOT_FOUND' ? 404 : 409, out, 'Webhook rejected');
  await publish(e.data.order_id);
  res.json({ ok: true });
}));

app.use(express.json({ limit: '50kb' }));

// ---- auth ----
const hash = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
async function addUser(role, data = {}) {
  const uid = id(role.slice(0, 3));
  await r.hset('u:' + uid, { role, ...data });
  return { id: uid, token: sign(uid, role) };
}
app.post('/api/auth/register', limit('auth', 20), h(async (req, res) => {
  const { email, password, role, location } = req.body || {};
  if (typeof email !== 'string' || !email.includes('@') || typeof password !== 'string' || password.length < 8
    || !['customer', 'restaurant', 'rider'].includes(role)) fail(400, 'VALIDATION', 'email, password(8+), role required');
  const loc = role === 'restaurant' ? point(location) : {};
  if (!await r.set('lock:' + email, '1', 'NX')) fail(409, 'EXISTS', 'Email already used');
  const salt = crypto.randomBytes(16).toString('hex');
  const u = await addUser(role, { ...loc, ...(role === 'rider' && { cap: 2 }) });
  await r.hset('email:' + email, { id: u.id, role, salt, pw: hash(password, salt) });
  res.status(201).json(u);
}));
app.post('/api/auth/login', limit('auth', 20), h(async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string') fail(400, 'VALIDATION', 'email and password required');
  if (email === 'admin' && process.env.ADMIN_PASSWORD && password === process.env.ADMIN_PASSWORD)
    return res.json({ token: sign('admin', 'admin') });
  const u = await r.hgetall('email:' + email);
  if (!u.id || hash(password, u.salt) !== u.pw) fail(401, 'UNAUTHORIZED', 'Wrong credentials');
  res.json({ id: u.id, token: sign(u.id, u.role) });
}));

// ---- test hook ----
if (process.env.ENABLE_EVAL === 'true') app.post('/api/eval/actors', h(async (req, res) => {
  const b = req.body || {}, near = point(b.near), cap = num(b.rider_capacity ?? 2, 1, 10, 'rider_capacity');
  const make = (n, fn) => Promise.all(Array.from({ length: num(n ?? 0, 0, 1000, 'count') }, fn));
  const jitter = () => ({ lat: near.lat + (Math.random() - .5) / 100, lng: near.lng + (Math.random() - .5) / 100 });
  res.json({
    riders: await make(b.riders, async () => ({ ...await addUser('rider', { cap }), capacity: cap })),
    restaurants: await make(b.restaurants, () => addUser('restaurant', jitter())),
    customers: await make(b.customers, () => addUser('customer'))
  });
}));

// ---- orders ----
const CREATE = `
local k = ARGV[1]
if redis.call('EXISTS',k) == 1 then
  if redis.call('HGET',k,'body') ~= ARGV[2] then return 'CONFLICT' end
  return redis.call('HGET',k,'order') end
redis.call('HSET',k,'body',ARGV[2],'order',ARGV[3])
redis.call('HSET','o:'..ARGV[3],unpack(cjson.decode(ARGV[4])))
redis.call('SADD','orders',ARGV[3])
return ARGV[3]`;
app.post('/api/orders', auth('customer'), limit('orders', 600), h(async (req, res) => {
  const key = req.headers['idempotency-key'];
  if (!key) fail(400, 'VALIDATION', 'Idempotency-Key header required');
  const { restaurant_id, items, delivery } = req.body || {};
  const rest = await r.hgetall('u:' + restaurant_id);
  if (rest.role !== 'restaurant') fail(400, 'VALIDATION', 'Unknown restaurant_id');
  if (!Array.isArray(items) || !items.length) fail(400, 'VALIDATION', 'items required');
  const total = items.reduce((s, i) => s + num(i?.price, 0, 1e6, 'price') * num(i?.qty, 1, 100, 'qty'), 0);
  const to = delivery ? point(delivery) : { lat: +rest.lat, lng: +rest.lng };
  const oid = id('o');
  const fields = Object.entries({ id: oid, status: 'PLACED', total: Math.round(total * 100) / 100, paid: 0,
    customer: req.user.sub, restaurant: restaurant_id, rlat: rest.lat, rlng: rest.lng,
    lat: to.lat, lng: to.lng, at_PLACED: Date.now() }).flat().map(String);
  const out = await r.eval(CREATE, 0, `idem:${req.user.sub}:${key}`, JSON.stringify(req.body), oid, JSON.stringify(fields));
  if (out === 'CONFLICT') fail(422, 'IDEMPOTENCY_CONFLICT', 'Key reused with a different body');
  res.status(out === oid ? 201 : 200).json(await view(out));
}));

const canSee = async (orderId, u) => {
  const v = await view(orderId);
  if (u.role !== 'admin' && ![v.customer_id, v.restaurant_id, v.rider?.id].includes(u.sub))
    fail(403, 'FORBIDDEN', 'Not your order');
  return v;
};
app.get('/api/orders/:id', auth(), h(async (req, res) => res.json(await canSee(req.params.id, req.user))));

const MOVE = `
local oid,to,who,role = ARGV[1],ARGV[2],ARGV[3],ARGV[4]
local o = 'o:'..oid
local from = redis.call('HGET',o,'status')
if not from then return 'NOT_FOUND' end
local rider = redis.call('HGET',o,'rider')
local mine = role == 'admin'
  or (role == 'restaurant' and redis.call('HGET',o,'restaurant') == who)
  or (role == 'customer' and redis.call('HGET',o,'customer') == who)
  or (role == 'rider' and rider == who)
if not mine then return 'FORBIDDEN' end
local ok = false
if to == 'ACCEPTED' then ok = from == 'PLACED' and role == 'restaurant'
  if ok and redis.call('HGET',o,'paid') ~= '1' then return 'UNPAID' end
elseif to == 'READY' then ok = from == 'ACCEPTED' and role == 'restaurant'
elseif to == 'PICKED_UP' then ok = from == 'READY' and role == 'rider'
elseif to == 'DELIVERED' then ok = from == 'PICKED_UP' and role == 'rider'
elseif to == 'CANCELLED' then
  ok = (from == 'PLACED' and role ~= 'rider')
    or (from == 'ACCEPTED' and (role == 'restaurant' or role == 'admin'))
    or (from == 'READY' and role == 'admin') end
if not ok then return 'ILLEGAL' end
redis.call('HSET',o,'status',to,'at_'..to,ARGV[5])
if to == 'READY' then redis.call('ZADD','dispatch',ARGV[5],oid) end
if to == 'DELIVERED' or to == 'CANCELLED' then
  local f = redis.call('HGET',o,'offer')
  if f then rider = redis.call('HGET','f:'..f,'rider'); redis.call('SREM','offers:'..rider,f); redis.call('HDEL',o,'offer') end
  if rider then redis.call('SREM','load:'..rider,oid) end
  redis.call('ZREM','dispatch',oid)
end
return 'OK'`;
app.post('/api/orders/:id/status', auth('restaurant', 'rider', 'customer', 'admin'), h(async (req, res) => {
  const out = await r.eval(MOVE, 0, req.params.id, String(req.body?.status), req.user.sub, req.user.role, Date.now());
  if (out !== 'OK') fail({ NOT_FOUND: 404, FORBIDDEN: 403 }[out] || 409, out, 'Status change rejected');
  await publish(req.params.id);
  res.json(await view(req.params.id));
}));

// ---- riders ----
const self = req => req.params.id === req.user.sub || fail(403, 'FORBIDDEN', 'Not your rider id');
app.post('/api/riders/:id/location', auth('rider'), h(async (req, res) => {
  self(req);
  const p = point(req.body), rid = req.user.sub;
  await r.multi().geoadd('geo', p.lng, p.lat, rid).zadd('seen', Date.now(), rid).exec();
  for (const oid of await r.smembers('load:' + rid))
    if (await r.hget('o:' + oid, 'rider') === rid) await publish(oid);
  res.json({ ok: true });
}));
app.get('/api/riders/:id/offers', auth('rider'), h(async (req, res) => {
  self(req);
  const offers = [];
  for (const f of await r.smembers('offers:' + req.user.sub)) {
    const x = await r.hgetall('f:' + f);
    if (+x.exp > Date.now()) offers.push({ offer_id: f, order_id: x.order });
  }
  res.json({ offers });
}));
app.post('/api/riders/:id/offers/:offerId/accept', auth('rider'), h(async (req, res) => {
  self(req);
  const out = await accept(req.params.offerId, req.user.sub);
  if (!out.startsWith('o_')) fail(out === 'NOT_FOUND' ? 404 : 409, out, 'Offer not available');
  res.json(await view(out));
}));

app.get('/api/riders/:id/route', auth('rider'), h(async (req, res) => {
  self(req);
  res.json({ stops: await route(req.user.sub) });
}));
app.get('/api/ops/surge', auth('admin'), h(async (req, res) => {
  const { at, ...s } = await surge();
  res.json(s);
}));

// ---- tracking (SSE) ----
const clients = new Map();
sub.subscribe('track');
sub.on('message', (_, msg) => {
  for (const res of clients.get(JSON.parse(msg).id) || []) res.write(`data: ${msg}\n\n`);
});
app.get('/api/orders/:id/track', auth('customer', 'admin'), h(async (req, res) => {
  const v = await canSee(req.params.id, req.user);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  res.write(`data: ${JSON.stringify(v)}\n\n`);
  if (!clients.has(v.id)) clients.set(v.id, new Set());
  clients.get(v.id).add(res);
  const beat = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => {
    clearInterval(beat);
    clients.get(v.id)?.delete(res);
    if (!clients.get(v.id)?.size) clients.delete(v.id);
  });
}));

// ---- support / ops ----
app.post('/api/support/ask', auth('customer', 'admin'), limit('support', 10), h(async (req, res) => {
  const { order_id, question } = req.body || {};
  if (typeof order_id !== 'string' || typeof question !== 'string' || question.length > 500)
    fail(400, 'VALIDATION', 'order_id and question required');
  await canSee(order_id, req.user);
  res.json(await support.ask(order_id, question));
}));
app.get('/api/ops/delays', auth('admin'), h(async (req, res) => {
  const all = await Promise.all((await r.smembers('orders')).map(support.facts));
  res.json({ delays: all.filter(f => f.delay_reason !== 'NONE').map(f => ({ order_id: f.id, reason: f.delay_reason })) });
}));

app.get('/', (req, res) => res.json({ service: 'Tomato Live', status: 'ok', docs: '/docs' }));

// ---- docs ----
const paths = {};
for (const [m, p] of [['post','/api/auth/register'],['post','/api/auth/login'],['post','/api/eval/actors'],
  ['post','/api/orders'],['get','/api/orders/{id}'],['post','/api/orders/{id}/status'],['get','/api/orders/{id}/track'],
  ['post','/api/riders/{id}/location'],['get','/api/riders/{id}/offers'],['post','/api/riders/{id}/offers/{offerId}/accept'],
  ['post','/api/payments/webhook'],['post','/api/support/ask'],['get','/api/ops/delays'],
  ['get','/api/riders/{id}/route'],['get','/api/ops/surge']]) {
  paths[p] = { ...paths[p], [m]: {
    parameters: [...p.matchAll(/{(\w+)}/g)].map(x => ({ name: x[1], in: 'path', required: true, schema: { type: 'string' } })),
    ...(m === 'post' && { requestBody: { content: { 'application/json': { schema: { type: 'object' } } } } }),
    responses: { 200: { description: 'OK' }, 400: { description: '{error:{code,message}}' } } } };
}
app.use('/docs', swagger.serve, swagger.setup({ openapi: '3.0.0', info: { title: 'Tomato Live', version: '1.0' }, paths,
  components: { securitySchemes: { jwt: { type: 'http', scheme: 'bearer' } } }, security: [{ jwt: [] }] }));

app.use((req, res, next) => next(new ApiError(404, 'NOT_FOUND', 'No such route')));
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status === 500) console.error(err);
  res.status(status).json({ error: { code: err.code || (status === 500 ? 'INTERNAL' : 'BAD_REQUEST'),
    message: status === 500 ? 'Something went wrong' : err.message } });
});

startWorker();
const port = process.env.PORT || 3000;
app.listen(port, () => console.log('Tomato Live on ' + port));
