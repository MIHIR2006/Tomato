# Tomato Live

Backend for food order dispatch and live tracking in one city. When an order is READY, a queue worker offers it to the nearest free rider, the rider has 30 seconds to accept, and the customer watches status, rider position and ETA over Server-Sent Events.

Node 24 (runs the TypeScript directly, no build step), Fastify 5, Zod 4, Postgres 17 with Drizzle, Redis 7, BullMQ. One deployable; `ROLE=api|worker|all` splits it if needed.

- Live demo: `/demo` (a city you can start with one click, while `EVAL_HOOKS_ENABLED=true`)
- Proof of the guarantees, computed from the database on each call: `/api/ops/invariants`
- API docs (OpenAPI): `/docs`
- Health: `/health`, metrics: `/metrics` (Prometheus)
- Design and module contracts: [docs/DESIGN.md](docs/DESIGN.md)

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

The API listens on `http://localhost:3000`. Database migrations run on boot.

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

### Walk-through: actors to delivered

Bash, with `curl`, `openssl` and `node`. Needs `EVAL_HOOKS_ENABLED=true`.

```bash
B=http://localhost:3000/api
SECRET=whsec_aiopen_r2_test
pick() { node -pe "JSON.parse(require('fs').readFileSync(0,'utf8'))$1"; }
post() { curl -sS -X POST "$B$1" -H "Authorization: Bearer $2" -H 'content-type: application/json' -d "$3"; echo; }

ACTORS=$(curl -sS -X POST $B/eval/actors -H 'content-type: application/json' \
  -d '{"riders":1,"restaurants":1,"customers":1,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}')
RIDER=$(echo "$ACTORS" | pick .riders[0].id);       RT=$(echo "$ACTORS" | pick .riders[0].token)
REST=$(echo "$ACTORS" | pick .restaurants[0].id);   ST=$(echo "$ACTORS" | pick .restaurants[0].token)
CT=$(echo "$ACTORS" | pick .customers[0].token)

# 1. Place an order
ORDER_JSON=$(curl -sS -X POST $B/orders -H "Authorization: Bearer $CT" \
  -H "Idempotency-Key: demo-$(date +%s)" -H 'content-type: application/json' \
  -d "{\"restaurant_id\":\"$REST\",\"items\":[{\"name\":\"Masala dosa\",\"quantity\":2,\"price\":120}],\"dropoff\":{\"lat\":12.985,\"lng\":77.605}}")
echo "$ORDER_JSON"
ORDER=$(echo "$ORDER_JSON" | pick .id); TOTAL=$(echo "$ORDER_JSON" | pick .total)

# 2. Pay: the signed webhook moves the order to ACCEPTED
BODY="{\"id\":\"evt_$(date +%s)\",\"type\":\"payment.succeeded\",\"data\":{\"order_id\":\"$ORDER\",\"amount\":$TOTAL}}"
T=$(date +%s)
SIG=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | awk '{print $NF}')
curl -sS -X POST $B/payments/webhook -H "X-Signature: t=$T,v1=$SIG" -H 'content-type: application/json' -d "$BODY"; echo

echo "Live stream, run in a second terminal:"
echo "curl -N '$B/orders/$ORDER/track?token=$CT'"

# 3. Rider comes online, kitchen finishes
post /riders/$RIDER/location $RT '{"lat":12.975,"lng":77.597}'
post /orders/$ORDER/status $ST '{"status":"READY"}'

# 4. Rider sees the offer and accepts it (within 30 s)
sleep 2
OFFERS=$(curl -sS $B/riders/$RIDER/offers -H "Authorization: Bearer $RT"); echo "$OFFERS"
OFFER=$(echo "$OFFERS" | pick .offers[0].offer_id)
post /riders/$RIDER/offers/$OFFER/accept $RT '{}'

# 5. Pick up, move, deliver
post /orders/$ORDER/status $RT '{"status":"PICKED_UP"}'
post /riders/$RIDER/location $RT '{"lat":12.981,"lng":77.602}'
post /support/ask $CT '{"question":"where is my order?"}'
post /orders/$ORDER/status $RT '{"status":"DELIVERED"}'

curl -sS $B/orders/$ORDER -H "Authorization: Bearer $CT"; echo
```

`npm run pay -- <orderId> [baseUrl]` sends the same signed payment event without the shell signing.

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

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | required | Postgres |
| `REDIS_URL` | required | Redis (use `noeviction`) |
| `JWT_SECRET` | required, 16+ chars | token signing; the example value is refused when `NODE_ENV=production` |
| `PAYMENT_WEBHOOK_SECRET` | required | webhook HMAC; `whsec_aiopen_r2_test` for the evaluation |
| `EVAL_HOOKS_ENABLED` | `false` | registers `POST /api/eval/actors` |
| `PORT` | `3000` | HTTP port |
| `ROLE` | `all` | `all`, `api` or `worker` |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | unset | seeds one admin on boot |
| `GEMINI_API_KEY` | unset | enables model-written support answers through Gemini |
| `ANTHROPIC_API_KEY` | unset | the same through Claude; Gemini wins when both are set |
| `SUPPORT_MODEL` | `gemini-helium` or `claude-haiku-5-5`, by key | model for support |
| `JWT_EXPIRES_IN` | `24h` | token lifetime |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | accepted signature age |
| `RIDER_OFFLINE_AFTER_MS` | `60000` | silence before a rider is offline |
| `OFFER_TTL_MS` | `30000` | time to accept an offer |
| `DISPATCH_RADIUS_KM`, `DISPATCH_MAX_RADIUS_KM` | `5`, `12` | search radius and its ceiling |
| `DISPATCH_RETRY_MS`, `DISPATCH_SWEEP_MS`, `DISPATCH_CONCURRENCY` | `2000`, `1000`, `16` | dispatch loop |
| `RIDER_SPEED_KMH`, `ROAD_FACTOR`, `PREP_MINUTES` | `22`, `1.35`, `12` | ETA model |
| `RIDER_STALE_AFTER_MS` | `12000` | missed pings before a rider ranks behind riders who still ping |
| `SUPPORT_LLM_MAX_PER_MINUTE` | `60` | model calls per minute over all users |
| `TRACK_STREAMS_MAX` | `50` | open tracking streams per user |
| `RATE_LIMIT_MAX`, `RATE_LIMIT_SUPPORT_MAX`, `RATE_LIMIT_AUTH_MAX` | `1200`, `30`, `30` | requests per minute, per user or per IP |
| `DB_POOL_MAX`, `LOG_LEVEL` | `30`, `info` | pool size, logging |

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

Measured on 2026-12-24 with the API, the worker, Postgres and Redis on one laptop. The 120 s simulation and `evaluate.ts` ran at the same time, each against its own server.

| Run | Result |
|---|---|
| Simulator, 100 riders, 300 orders, 120 s | PASS: 300 assigned, 300 delivered, no double assignment, no HTTP errors |
| Food ready to rider assigned, same run | p50 0.60 s, p95 1.07 s, max 1.23 s, of which up to 1 s is the simulated rider polling for offers |
| HTTP, same run, 17,763 requests | p50 10 ms, p95 29 ms, max 247 ms |
| `evaluate.ts --slow --no-sim` | 148 pass, 2 warnings, 0 fail |
| `npm test` | 514 tests pass |
| `npm run chaos` | PASS: 120 of 120 delivered after killing the worker, cutting Postgres connections and emptying Redis |
| Docker image, production mode, 30 riders, 60 orders | PASS: 60 of 60 delivered |
| Two servers behind a round-robin balancer, both with a worker, 100 riders, 300 orders, 60 s | PASS: 300 of 300 delivered, no double assignment, slowest assignment 1.16 s, requests split evenly |

The two warnings are deliberate. A restaurant posting ACCEPTED on an order that payment already accepted gets 200, not 409. And a rider who went silent less than 12 s ago still looks online, so an order offered to one waits the full 30 s before it moves on.

## Deploying to Railway

1. Push the repository to GitHub.
2. In Railway, create a project and add a **PostgreSQL** and a **Redis** database.
3. Add a service from the GitHub repository. Railway detects the `Dockerfile`. In the service settings set the healthcheck path to `/health` and leave Serverless off, because a sleeping service stops the dispatch worker. The restart policy is On Failure by default.
4. Set the service variables. The `${{...}}` references assume the database services are named `Postgres` and `Redis`.

   ```
   DATABASE_URL=${{Postgres.DATABASE_URL}}
   REDIS_URL=${{Redis.REDIS_URL}}
   PORT=3000
   JWT_SECRET=<a long random string>
   PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test
   EVAL_HOOKS_ENABLED=true
   ADMIN_EMAIL=<optional>
   ADMIN_PASSWORD=<optional>
   GEMINI_API_KEY=<optional>
   ```

5. Under Networking, generate a public domain. Check `https://<domain>/health` and `https://<domain>/docs`.
6. Run `npm run simulate -- --base https://<domain>`.

The server listens on `::` and the Redis client uses `family: 0`, so IPv4 and IPv6 private networks both work. BullMQ needs Redis with `maxmemory-policy noeviction`; check with `CONFIG GET maxmemory-policy`. Railway closes a request after 15 minutes, so tracking clients should reconnect, which `EventSource` does by itself.

## Decisions and assumptions

- Payment success moves an order to ACCEPTED by itself. A restaurant posting ACCEPTED afterwards is an acknowledgement, recorded once.
- Item prices come from the request because the brief has no menu service. A missing price counts as 100. The total is computed on the server.
- `POST /api/eval/actors` is unauthenticated, as the test hook requires. Switch `EVAL_HOOKS_ENABLED` off outside evaluation. That also removes `/demo`.
- Without `GEMINI_API_KEY` or `ANTHROPIC_API_KEY`, `/api/support/ask` answers from templates over the same order tools. With a key, the model's answer is checked against the real status and replaced by the template if it does not match. Status, ETA and delay reason always come from the database.
- Rate limits per address read `X-Real-IP`, which Railway's edge is documented to set. Behind another proxy, make sure it sets or strips that header, because otherwise clients can choose their own address.
- The order tables double as the outbox: a READY order with no rider is picked up again by the sweeper, so a lost queue job delays it but does not lose it.
- Cancelling a paid order marks it `REFUND_PENDING`; the mock provider has no refund call.
- When Postgres or Redis cannot be reached, the API answers 503 `SERVICE_UNAVAILABLE` with `Retry-After`. Any other unexpected error is a 500 without details.

## Demo map and fonts

The demo city is around Law Garden in Ahmedabad, far from the default test location, so demo riders never receive offers for test orders. The page draws the streets itself from `public/ahmedabad.json` (about 90 KB compressed), and simulated riders drive along the same streets. Nothing is loaded from other sites.

- Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), under the [Open Database License 1.0](https://opendatacommons.org/licenses/odbl/1-0/). `public/ahmedabad.json` is derived from it and is under the same licence. `scripts/build-map.ts` shows how to rebuild it.
- Fonts: Khand and Mukta, SIL Open Font License 1.1, texts in `public/fonts/`.
