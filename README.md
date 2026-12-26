# Tomato Live
Order dispatch and live tracking backend (Node.js, Express, Redis).

## Run
    docker compose up --build        # API :3000, docs at /docs
    npm install && npm test          # race test (needs Redis; wipes DB 15)
    npm run sim                      # 200 orders, 100 riders

## Design
- State: Redis (AOF). Status, accept, offer, payment and idempotency use atomic Lua scripts.
- Queue: sorted set `dispatch`; score is the next check time. It covers retries, 30s offer timeout and crash recovery.
- An offer reserves a rider capacity slot, so capacity cannot be exceeded.
- Locations: Redis GEO plus last-seen set; silent 60s means offline.
- Tracking: SSE `GET /api/orders/:id/track` (Bearer header or `?token=`), fed by Redis pub/sub.

## Request bodies
- Order: `{"restaurant_id","items":[{"name","qty","price"}],"delivery":{"lat","lng"}}`
- Status: `{"status":"ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED"}`
- Location: `{"lat","lng"}`
- Support: `{"order_id","question"}`

## Limits
Item prices come from the client (no menu module). Single Redis node. 

## Bonus
- Batching: a rider holding one un-picked order (restaurants within 1 km, drops within 2 km) is offered the second first. See `GET /api/riders/:id/route`.
- Surge (waiting orders > free riders): radius 5 to 8 km, batch drop limit 2 to 3 km. See `GET /api/ops/surge` (admin).
- Rate limits per minute: auth 20 per IP, orders 600 per customer, support 10 per user. Returns 429.
