# Tomato Live

Backend for food order dispatch and live tracking in one city. When an order is READY, a queue worker offers it to the nearest free rider, the rider has 30 seconds to accept, and the customer watches status, rider position and ETA over Server-Sent Events.

Node 24 (runs the TypeScript directly, no build step), Fastify 5, Zod 4, Postgres 17 with Drizzle, Redis 7, BullMQ. One deployable; `ROLE=api|worker|all` splits it if needed.

**Live: https://tomato-production-7e42b002.up.railway.app** ([demo](https://tomato-production-7e42b002.up.railway.app/demo), [API docs](https://tomato-production-7e42b002.up.railway.app/docs), [guarantees checked in the live database](https://tomato-production-7e42b002.up.railway.app/api/ops/invariants))

- Live demo: `/demo` (a city you can start with one click, while `EVAL_HOOKS_ENABLED=true`)
- Proof of the guarantees, computed from the database on each call: `/api/ops/invariants`
- API docs (OpenAPI): `/docs`
- Health: `/health`, metrics: `/metrics` (Prometheus)
- Architecture, data model and trade-offs: [ARCHITECTURE.md](ARCHITECTURE.md)
- Module contracts: [docs/DESIGN.md](docs/DESIGN.md)

![High-level design: customers, restaurants and riders call one Node server; a queue worker finds riders in Redis, and Postgres decides every assignment](docs/high-level-design.png)

Follow the numbers 1 to 8 for the life of one order. Editable in Excalidraw: [high-level design](docs/high-level-design.excalidraw), [system design with the three guarantees](docs/system-design.excalidraw).

![The live demo: riders on the streets of Ahmedabad, every order as a ticket, and both guarantees](docs/demo.png)

## Quick start

With Node 24 and Docker:

```bash
docker compose up -d postgres redis
cp .env.example .env
npm install
npm start
```

Or everything in containers:

```bash
docker compose --profile app up --build
```

The API listens on `http://localhost:3000`. Database migrations run on boot. The settings you need are explained in [.env.example](.env.example); optional ones, with their defaults, are in [src/config.ts](src/config.ts).

## Test logins

There are no shared passwords. One call creates a rider, a restaurant and a customer and returns a token for each, valid for 24 hours:

```bash
curl -X POST https://tomato-production-7e42b002.up.railway.app/api/eval/actors -H 'content-type: application/json' \
  -d '{"riders":1,"restaurants":1,"customers":1,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}'
```

Send a token as `Authorization: Bearer <token>`, or paste it under **Authorize** in `/docs`. For a login with email and password, use `POST /api/auth/register` and then `POST /api/auth/login`. An admin account is created at start from `ADMIN_EMAIL` and `ADMIN_PASSWORD`, and cannot be registered.

## Feature status

| Requirement | Status |
|---|---|
| M1 Auth, roles, validation, one error format | Done |
| M2 Order state machine, idempotent creation | Done |
| M3 Rider locations in Redis, offline after 60 s | Done |
| M4 Dispatch to the nearest rider, 30 s to accept, safe in parallel | Done |
| M5 Live tracking with ETA | Done. The ETA uses distance and average speed, not traffic |
| M6 Signed, idempotent payment webhook | Done, with a mock provider |
| M7 AI support and delay reasons | Done. Uses Gemini through tool calls; when the model is slow, busy or wrong, a template answers from the same order data |
| G1 Tests for dispatch races | Done |
| G2 Simulator | Done |
| Bonus: batching, surge-aware assignment, rate limiting | Done |

## Architecture

```mermaid
flowchart LR
  C[Customer / Restaurant / Rider] -->|HTTP| API[Fastify API]
  P[Mock payment provider] -->|signed webhook| API
  API -->|transactions| PG[(Postgres)]
  API -->|pings: GEO + last seen| R[(Redis)]
  API -->|enqueue after commit| Q[[BullMQ queue in Redis]]
  Q --> W[Dispatch worker + sweeper]
  W -->|lock order, reserve slot, create offer| PG
  W -->|nearest riders| R
  API -->|publish| PS[[Redis pub/sub]]
  W -->|publish| PS
  PS --> SSE[SSE tracking stream]
  SSE --> C
```

Redis suggests, Postgres decides. Redis holds positions, the queue and pub/sub. Every assignment is a Postgres transaction guarded by constraints that hold even if the code is wrong.

Code layout: `src/modules/{auth,eval,orders,payments,riders,dispatch,tracking,support,ops,insights,demo}`, schema in `src/db/schema.ts`.

## API

All paths are under `/api`. Send `Authorization: Bearer <token>`.

| Method and path | Who | Purpose |
|---|---|---|
| `POST /auth/register`, `POST /auth/login`, `GET /auth/me` | public, any | accounts and JWT |
| `POST /eval/actors` | public, only with `EVAL_HOOKS_ENABLED` | create test riders, restaurants, customers with tokens |
| `POST /orders` | customer | place an order; needs `Idempotency-Key` |
| `GET /orders`, `GET /orders/:id` | parties, admin | list; order with ETA and timeline |
| `POST /orders/:id/status` | by role, see below | move the state machine |
| `GET /orders/:id/track` | parties, admin | live stream (SSE) |
| `POST /riders/:id/location`, `GET /riders/:id/location` | rider (GET also admin) | ping, last position |
| `GET /riders/nearby` | admin | online riders around a point |
| `GET /riders/:id/offers` | rider | pending offers |
| `POST /riders/:id/offers/:offerId/accept`, `.../reject` | rider | answer an offer |
| `GET /riders/:id/orders` | rider | active orders |
| `POST /payments/webhook` | signed | payment events |
| `POST /support/ask` | customer, admin | "where is my order?", "why is it late?" |
| `GET /orders/:id/dispatch` | parties, admin | why this rider: every offer with distance, rank, surge, batch and outcome |
| `GET /ops/invariants` | public | double assignments, riders over capacity, drifted counters: all must be 0 |
| `GET /ops/dispatch-stats?minutes=` | public | time from READY to offer and to assignment, p50, p95, max |
| `GET /ops/delays`, `GET /ops/surge` | admin | late orders by reason, surge factor |

State machine:

| From | To | Who |
|---|---|---|
| PLACED | ACCEPTED | system on payment success (restaurant and admin only if already paid) |
| ACCEPTED | READY | restaurant, admin |
| READY | PICKED_UP | assigned rider, admin |
| PICKED_UP | DELIVERED | assigned rider, admin |
| PLACED, ACCEPTED | CANCELLED | customer, restaurant, admin |
| READY | CANCELLED | restaurant, admin |

Any other move answers 409 `ILLEGAL_TRANSITION` with the allowed targets.

Errors always look like this:

```json
{ "error": { "code": "ILLEGAL_TRANSITION", "message": "...", "details": {}, "request_id": "..." } }
```

## Live tracking stream

`GET /api/orders/:id/track` is a Server-Sent Events stream for the order's customer, restaurant, assigned rider or an admin. `EventSource` cannot set headers, so this route also accepts `?token=<jwt>`. The query string is kept out of the request logs.

Each message is an unnamed event with an `id:` and the full state, so a client never has to merge deltas:

```
id: 3
data: {"type":"location","order_id":"...","status":"PICKED_UP","rider":{"id":"...","lat":12.981,"lng":77.602,"online":true,"seen_at":"..."},"rider_location":{"lat":12.981,"lng":77.602},"eta_seconds":420,"eta_minutes":7,"eta_at":"...","at":"..."}
```

- `type`: `snapshot` (first message), `status`, `location`, or `eta` (resent every 10 s even without pings).
- `rider` and `rider_location` are null until a rider is assigned. ETA fields are null once the order is DELIVERED or CANCELLED.
- A comment heartbeat goes out every 15 s. The server closes the stream after the final DELIVERED or CANCELLED message.

```js
new EventSource(`/api/orders/${id}/track?token=${jwt}`).onmessage = (e) => console.log(JSON.parse(e.data));
```

ETA is straight-line distance times a road factor at an average rider speed, plus remaining preparation and handover minutes. There is no routing or traffic data.

## Walkthrough questions

### How is double assignment prevented?

Three layers, all in Postgres:

1. **Row locks.** Dispatch locks the order with `FOR UPDATE SKIP LOCKED`, so a second worker on the same order gives up at once. It then re-checks that the order is READY, has no rider and has no pending offer. Accept locks the order, then the offer, and re-checks both.
2. **Partial unique indexes.** At most one PENDING and at most one ACCEPTED offer can exist per order (`offers_one_pending_per_order`, `offers_one_accepted_per_order`).
3. **Capacity counters with a CHECK.** A slot is claimed by one conditional `UPDATE` on the rider row when the offer is made, not when it is accepted, and `active_orders + pending_offers <= capacity` is a table constraint.

Lock order is always order, offer, rider, which avoids deadlocks. Redis is only used to suggest candidates, so stale positions can cause a worse choice but not a double assignment.

### What happens when a rider accepts after the timeout?

The accept is refused with 409 `OFFER_EXPIRED`. Expiry is judged by the database clock inside the accept transaction, so it does not matter whether the expiry job has run yet. A delayed BullMQ job marks the offer EXPIRED, frees the reserved slot and offers the order to the next rider; a sweeper does the same if that job is lost. If accept and expiry race, both lock the order first, so one of them wins and the other sees the result.

### How do location writes scale?

A ping writes only to Redis, never to Postgres: one pipelined round trip with `ZADD` (last seen), `GEOADD` (search index), `HSET` (last known position) and `PUBLISH` (live tracking). Each ping overwrites the last, so memory grows with the number of riders, not the number of pings.

10,000 riders pinging every 5 s is 2,000 writes per second, which is about 8,000 Redis commands per second in 2,000 round trips. The HTTP layer adds token verification and a rate-limit counter in Redis for each request. API instances keep no rider state, so they can be added behind a load balancer. When one Redis is not enough, shard by city key: a rider and the orders that need that rider are in the same city, so no query crosses shards. This is a calculation from the design, not a load test.

A rider silent for 60 s is treated as offline at read time (last seen compared with now), and a sweeper removes it from the search index.

## Bonus features

| Feature | How to see it live |
|---|---|
| Batching 2 orders on one route | Create one rider with capacity 2. Mark two orders from the same restaurant with nearby drop-offs READY, then accept the first offer and poll again. The second offer carries `batched_with`, and both orders get the same `batch_id`. Limits: pickups within 0.3 km, drops within 1.5 km. |
| Surge-aware assignment | Create more READY orders than the online riders have free slots, then call `GET /api/ops/surge` as admin (set `ADMIN_EMAIL` and `ADMIN_PASSWORD`, then log in). The search radius grows with surge and with failed attempts. |
| Rate limiting | Call `POST /api/auth/login` more than 30 times in a minute from one IP. The answer is 429 `RATE_LIMITED`. |
| Ops delay view | `GET /api/ops/delays` as admin: late or at-risk orders with a reason, and counts per reason. |

## Testing

```bash
docker compose up -d postgres redis
npm run typecheck
npm test                  # or: npm run test:unit, npm run test:integration
```

Integration tests create their own `tomato_test_*` databases and use separate Redis database numbers, which is why Redis is started with `--databases 128`. CI (`.github/workflows/ci.yml`) runs typecheck and tests.

The simulator drives a running server over HTTP and checks the guarantees from outside:

```bash
npm run simulate -- --base http://localhost:3000 --riders 100 --orders 200 --seconds 60
# the evaluation shape: 100 riders, 300 orders in 2 minutes
npm run simulate -- --riders 100 --orders 300 --seconds 120
# let riders ignore some offers, to exercise expiry and reassignment
npm run simulate -- --riders 20 --orders 30 --seconds 30 --ignore-rate 0.1
```

It fails (exit code 1) if an order is accepted twice, a rider holds more than its capacity, an order's `rider_id` differs from who accepted it, or an order is not placed or never gets a rider. It also opens 5 tracking streams and prints latency percentiles and HTTP errors by code. An ignored offer takes 30 s to expire, so keep the ignore rate low on short runs. `--help` lists all flags.

`scripts/evaluate.ts` is a black-box acceptance suite. It was written from the brief alone, without sight of the implementation, and checks about 150 points over HTTP, among them 20 parallel accepts, forged and replayed webhooks, the 30 s timeout, offline riders and an ETA that falls as the rider approaches:

```bash
node scripts/evaluate.ts --base http://localhost:3000          # add --slow for the 60 s offline check
```

`npm run chaos` is a failure drill (about 75 s, needs Docker). During a simulator run it kills the dispatch worker, cuts every Postgres connection and replaces Redis with an empty one, then checks that every order was assigned once and delivered. It uses its own Redis container and database and removes both.

### Results

| Check | Result |
|---|---|
| Simulator on the live server: 100 riders, 300 orders in 2 minutes | 300 delivered, no double assignment |
| Same run on one laptop, food ready to rider assigned | p50 0.60 s, max 1.23 s |
| `evaluate.ts` on the live server | 147 pass, 3 warnings, 0 fail |
| `npm test` | 516 tests pass |
| `npm run chaos`: worker killed, Postgres cut off, Redis emptied | 120 of 120 orders delivered |

## AI usage log

| Tool | Used for |
|---|---|
| Claude Code (Anthropic) | Writing most of the code, tests, scripts, demo page, diagrams and documentation, from the brief and my direction. Several agents worked on separate modules in parallel, and others reviewed the result. |
| Gemini API (Google) | Part of the product: writes support answers at run time, from tool calls over real order data |

AI-written code was checked with the automated tests, a simulator that verifies the guarantees over HTTP, an acceptance suite written from the brief alone, and a failure drill.
