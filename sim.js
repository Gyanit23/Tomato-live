// Needs a running server with ENABLE_EVAL=true. Env: BASE, ORDERS, RIDERS
const crypto = require('crypto');
const BASE = process.env.BASE || 'http://localhost:3000';
const ORDERS = +process.env.ORDERS || 200, RIDERS = +process.env.RIDERS || 100;
const near = { lat: 28.6692, lng: 77.4538 };
const sleep = ms => new Promise(f => setTimeout(f, ms));
async function api(path, token, body, headers = {}) {
  const res = await fetch(BASE + path, { method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, ...headers },
    body: typeof body === 'string' ? body : body && JSON.stringify(body) });
  const json = await res.json();
  if (!res.ok) throw new Error(path + ' ' + JSON.stringify(json));
  return json;
}
function pay(o) {
  const raw = JSON.stringify({ id: crypto.randomUUID(), type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test').update(`${t}.${raw}`).digest('hex');
  return api('/api/payments/webhook', '', raw, { 'x-signature': `t=${t},v1=${v1}` });
}
async function run() {
  const a = await api('/api/eval/actors', '', { riders: RIDERS, restaurants: 10, customers: 20, near, rider_capacity: 2 });
  const ping = () => Promise.all(a.riders.map(x => api(`/api/riders/${x.id}/location`, x.token,
    { lat: near.lat + (Math.random() - .5) / 200, lng: near.lng + (Math.random() - .5) / 200 })));
  await ping();
  const timer = setInterval(() => ping().catch(() => {}), 5000);
  const orders = [];
  for (let i = 0; i < ORDERS; i++) {
    const c = a.customers[i % 20], s = a.restaurants[i % 10];
    const o = await api('/api/orders', c.token, { restaurant_id: s.id, items: [{ name: 'Thali', qty: 1, price: 150 }] },
      { 'idempotency-key': crypto.randomUUID() });
    await pay(o);
    for (const status of ['ACCEPTED', 'READY']) await api(`/api/orders/${o.id}/status`, s.token, { status });
    orders.push(o.id);
  }
  const owner = new Map(); let doubles = 0, overload = 0;
  const held = new Map(a.riders.map(x => [x.id, new Set()]));
  const end = Date.now() + 120000;
  while (owner.size < ORDERS && Date.now() < end) {
    await Promise.all(a.riders.map(async x => {
      const { offers } = await api(`/api/riders/${x.id}/offers`, x.token);
      for (const f of offers) {
        try { await api(`/api/riders/${x.id}/offers/${f.offer_id}/accept`, x.token, {}); } catch { continue; }
        if (owner.has(f.order_id) && owner.get(f.order_id) !== x.id) doubles++;
        owner.set(f.order_id, x.id); held.get(x.id).add(f.order_id);
        if (held.get(x.id).size > x.capacity) overload++;
      }
      // deliver one per round so capacity frees up
      const [oid] = held.get(x.id);
      if (oid) {
        for (const status of ['PICKED_UP', 'DELIVERED']) await api(`/api/orders/${oid}/status`, x.token, { status });
        held.get(x.id).delete(oid);
      }
    }));
    await sleep(200);
  }
  clearInterval(timer);
  console.log({ orders: orders.length, assigned: owner.size, doubleAssignments: doubles, overCapacity: overload });
  if (doubles || overload || owner.size < ORDERS) process.exitCode = 1;
}
run().catch(e => { console.error(e.message); process.exit(1); });
