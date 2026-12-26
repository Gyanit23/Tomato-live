const Redis = require('ioredis');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

const url = process.env.REDIS_URL || 'redis://localhost:6379';
const r = new Redis(url);
const sub = new Redis(url);
const SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const OFFER_MS = 30000, OFFLINE_MS = 60000, RADIUS_KM = 5;

class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const fail = (s, c, m) => { throw new ApiError(s, c, m); };
const id = p => p + '_' + crypto.randomBytes(8).toString('hex');
const sign = (sub, role) => jwt.sign({ sub, role }, SECRET, { expiresIn: '1d' });
const km = (a, b) => {
  const d = x => x * Math.PI / 180;
  const h = Math.sin(d(b.lat - a.lat) / 2) ** 2 +
    Math.cos(d(a.lat)) * Math.cos(d(b.lat)) * Math.sin(d(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
};

async function view(orderId) {
  const o = await r.hgetall('o:' + orderId);
  if (!o.id) fail(404, 'NOT_FOUND', 'Order not found');
  let rider = null, eta = null;
  if (o.rider) {
    const [p] = await r.geopos('geo', o.rider);
    rider = { id: o.rider, location: p ? { lat: +p[1], lng: +p[0] } : null };
  }
  if (!['DELIVERED', 'CANCELLED'].includes(o.status)) {
    const from = { lat: +o.rlat, lng: +o.rlng }, to = { lat: +o.lat, lng: +o.lng };
    const at = rider?.location;
    const dist = o.status === 'PICKED_UP' ? km(at || from, to) : (at ? km(at, from) : 2) + km(from, to);
    const prep = ['PLACED', 'ACCEPTED'].includes(o.status) ? 10 : 0;
    eta = Math.ceil(prep + dist / 20 * 60); // 20 km/h
  }
  return { id: o.id, status: o.status, total: +o.total, paid: o.paid === '1',
    customer_id: o.customer, restaurant_id: o.restaurant, rider, eta_minutes: eta };
}
const publish = async orderId => r.publish('track', JSON.stringify(await view(orderId)));

module.exports = { km, r, sub, SECRET, OFFER_MS, OFFLINE_MS, RADIUS_KM, ApiError, fail, id, sign, view, publish };
