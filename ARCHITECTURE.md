# Tomato Live: Architecture

## Overview
One Node.js (Express) deployable with Redis as the only datastore.

```mermaid
flowchart LR
  C[Customer / Restaurant / Rider] -->|REST + JWT| API[Order API]
  P[Payment provider] -->|signed webhook| API
  API --> R[(Redis)]
  W[Dispatch worker] <--> R
  R -->|pub/sub| S[SSE gateway]
  S --> C
```

## Modules
| File | Responsibility |
|---|---|
| `src/server.js` | Routes, auth, validation, order state machine, webhook, SSE, docs |
| `src/dispatch.js` | Dispatch worker, offers, accept, offline sweep |
| `src/bonus.js` | Rate limiting, batching, surge |
| `src/support.js` | Support answers and delay reasons |
| `src/core.js` | Redis clients, errors, tokens, order view, ETA |

## Order lifecycle
`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`

- `ACCEPTED` needs a verified payment.
- Cancel: from `PLACED` (customer, restaurant, admin), `ACCEPTED` (restaurant, admin), `READY` (admin).

## Dispatch
1. Marking an order `READY` adds it to the sorted set `dispatch`. The HTTP request does no matching.
2. The worker polls every 200 ms and claims due orders, oldest ready first within each batch.
3. It searches Redis GEO for online riders within 5 km (8 km during surge).
4. One rider gets an offer valid for 30 s. The offer reserves a capacity slot.
5. On timeout the slot is released and the next rider is tried.

## Concurrency and idempotency
- Offer, accept, status change, order creation and payment run as Lua scripts, which Redis executes atomically.
- An order holds at most one live offer, so two riders cannot win it.
- Capacity is checked and reserved in the same script.
- Order creation is keyed on customer + `Idempotency-Key`.
- Webhooks are checked by HMAC signature, 5-minute timestamp window and event id.

## Main Redis data
| Key | Content |
|---|---|
| `o:{id}` | Order |
| `u:{id}` | User: role, location, capacity |
| `f:{offerId}` | Offer and expiry |
| `load:{rider}` | Orders reserved or carried |
| `geo`, `seen` | Rider positions and last ping |
| `dispatch` | Orders waiting, scored by next check time |

## Tracking and ETA
Status changes and rider pings are published on the `track` channel and pushed to SSE subscribers. ETA is straight-line distance at 20 km/h, plus 10 minutes preparation before `READY`.

## AI support
The model gets order data only through the `get_order` tool. An answer that names a wrong status is replaced by a rule-based one, which is also used when no API key is set.

## Trade-offs and limits
- Redis only: simple and fast, but the free Render instance loses data on restart.
- One dispatch loop handles up to 50 due orders per cycle.
- Item prices come from the client because there is no menu module.
- Location writes would need sharding by city or zone at larger scale.
- ETA ignores roads and traffic.
