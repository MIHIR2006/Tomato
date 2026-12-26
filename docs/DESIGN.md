# Tomato Live: design and module contracts

One Node 24 deployable (TypeScript run directly by Node, no build step), Fastify 5, Zod 4, Postgres 17 through Drizzle, Redis 7, BullMQ, SSE.

## Principles

1. **Redis suggests, Postgres decides.** Redis holds positions, the queue and pub/sub. Every assignment is one Postgres transaction, guarded by constraints that hold even if the code is wrong.
2. **Dispatch never runs in an HTTP request.** Marking an order READY commits, then enqueues.
3. **Database state is the outbox.** `READY AND rider_id IS NULL AND next_dispatch_at <= now()` means "needs dispatch". A sweeper re-enqueues such orders, so a lost Redis job delays an order by about a second and never loses it.
4. **Lock order is always order row, offer row, rider row.** No deadlocks.
5. **Publish and enqueue only after commit.**

## Conventions for all modules

- Relative imports end in `.ts`. Only erasable TypeScript: no enums, no parameter properties, no namespaces.
- Routes are `FastifyPluginAsyncZod` plugins, paths without the `/api` prefix (added in `src/app.ts`).
- Every route has `schema` with `tags`, `summary`, zod `body`/`params`/`querystring`, `response` for success and `...errorResponses(...)`. Public routes set `security: []`.
- Guard with `preValidation: requireRole(...)`, so auth is checked before the body. Read the caller with `actorOf(req)`.
- Throw helpers from `src/lib/errors.ts`; never build error bodies by hand. Format: `{"error": {"code", "message", "details?", "request_id"}}`.
- JSON is snake_case. Timestamps are ISO strings. Money is a number with at most 2 decimals; compare amounts in whole cents.
- Ids in paths are validated with `z.uuid()`.
- Comments only where the reason is not obvious from the code.

## Order state machine

| From | To | Who |
|---|---|---|
| PLACED | ACCEPTED | system on payment success; restaurant and admin only if already paid |
| ACCEPTED | READY | restaurant, admin |
| READY | PICKED_UP | the assigned rider, admin |
| PICKED_UP | DELIVERED | the assigned rider, admin |
| PLACED, ACCEPTED | CANCELLED | customer, restaurant, admin |
| READY | CANCELLED | restaurant, admin |

- Payment success moves PLACED to ACCEPTED by itself. A restaurant posting ACCEPTED on an ACCEPTED order acknowledges it: 200, sets `restaurant_ack_at` once, event RESTAURANT_ACKNOWLEDGED. Every other same-state or unlisted move is 409 `ILLEGAL_TRANSITION` with `details: {from, to, allowed}`.
- Check order: party to the order (403), then legality of the move (409), then role (403), then payment (409 `PAYMENT_REQUIRED`) and rider (409 `NO_RIDER_ASSIGNED`).
- Cancelling a paid order sets `payment_status = REFUND_PENDING`, except that the CHECK `orders_accept_needs_payment` only covers non-cancelled states. It cancels a pending offer (`releaseReservedSlot`) or releases the assigned rider (`releaseOccupiedSlot`; `rider_id` stays for the record).
- DELIVERED calls `releaseOccupiedSlot`.

## Modules and owners

### A. auth, eval
`src/modules/auth/{routes,service}.ts`, `src/modules/eval/routes.ts`

- `POST /auth/register` `{role: customer|restaurant|rider, name, email, password (min 8), lat?, lng?, capacity?}`: 201 `{token, user: {id, role, name, email}}`. Restaurant requires lat/lng. Rider creates the `riders` row (capacity 1 to 10, default 2). Duplicate email: 409 `EMAIL_TAKEN`. Never admin.
- `POST /auth/login` `{email, password}`: 200 same shape, 401 `INVALID_CREDENTIALS` with the same answer and similar timing for unknown email and wrong password. scrypt from `node:crypto`, `timingSafeEqual`. Both limited by `config.rateLimit.max = RATE_LIMIT_AUTH_MAX`, per IP.
- `GET /auth/me`.
- `seedAdmin()` upserts from env, no-op when unset.
- `POST /eval/actors` (public, only registered when `EVAL_HOOKS_ENABLED`) exactly as in the brief. `riders`, `restaurants`, `customers` default 0, max 1000 each; `near` accepts lat/lng aliases through `PointInput`, default Bengaluru 12.9716, 77.5946; `rider_capacity` default 2, 1 to 10. Restaurants sit exactly at `near`. Customers are spread 1 to 3 km around it. Riders get no location: they are offline until their first ping. Bulk inserts in one transaction, ids from `randomUUID()`, so 100 riders take well under a second. Rate limited to 60/min.

### B. orders
`src/modules/orders/{machine,service,routes}.ts` (`json.ts` exists)

- `machine.ts` is pure: the table above, `checkTransition(...)`, unit tested exhaustively over all pairs and roles.
- `POST /orders` (customer), `Idempotency-Key` header required, 1 to 200 chars, else 400 `IDEMPOTENCY_KEY_REQUIRED`. Body: `{restaurant_id, items: [{name, quantity, price}], dropoff?: {lat, lng, address?}}`. Accept aliases through preprocess and keep values strict: `restaurantId`; `qty` for quantity (default 1); `unit_price` for price; `item_id`, `id` or `menu_item_id` for name; `drop`, `delivery_location`, `delivery_address`, `location` for dropoff, and for dropoff the point aliases in `src/lib/geo.ts`. `price` optional: there is no menu service in the brief, so a missing price uses `DEFAULT_ITEM_PRICE = 100`. 1 to 50 items, quantity an integer 1 to 50, price 0 to 100000. Missing dropoff uses the customer's saved location, else 400 `DROPOFF_REQUIRED`. Unknown restaurant: 404. Total is computed on the server in cents.
- Response 201 with the order at top level. Same key and same body: 200, same order, header `idempotent-replayed: true`. Same key, different body: 409 `IDEMPOTENCY_KEY_REUSED`. Implement with `INSERT ... ON CONFLICT DO NOTHING` on (customer_id, idempotency_key), then select, so 50 parallel requests with one key create one order. `request_hash` is sha256 of the normalised body.
- `promised_at` is set when the order becomes ACCEPTED: now + `computeEta(order, null)` + 10 minutes slack.
- `GET /orders/:id`: OrderJson plus `eta` (`Eta | null`, using `getRiderLocation` when a rider is assigned) and `timeline` (events). Parties and admin only: 403 for others, 404 when missing.
- `GET /orders?status=&limit=`: the caller's own orders, admin sees all, newest first, default 20, max 100: `{orders: []}`.
- `POST /orders/:id/status` `{status, reason?}`; case-insensitive, `CANCELED` accepted. Returns OrderJson.
- `transitionOrder`: transaction with `SELECT ... FOR UPDATE` on the order, check, update status and timestamps, insert `order_events`, adjust capacity last. READY also sets `next_dispatch_at = now()`. After commit: `publishOrderChanged`, and on READY `enqueueDispatch`.
- `applyPayment`: see D. Unknown order 404; amount mismatch 422 `AMOUNT_MISMATCH`; already paid: `changed: false`; cancelled order: `REFUND_PENDING`, no status change.

### C. riders, tracking
`src/modules/riders/{location,routes}.ts`, `src/modules/tracking/{hub,eta,routes}.ts`

- Redis keys: `riders:geo` (GEO), `riders:seen` (sorted set, score = last seen ms). A ping is one pipelined round trip: GEOADD, ZADD, PUBLISH `rider:{id}`. No Postgres, no growth: each ping overwrites the last.
- `POST /riders/:id/location` (that rider only, else 403) `{lat, lng}` with aliases. 200 `{rider_id, lat, lng, seen_at, online: true}`.
- `GET /riders/:id/location` (that rider, admin): position and `online`; 404 `NOT_FOUND` when never seen.
- `GET /riders/nearby?lat=&lng=&radius_km=&limit=` (admin, restaurant): `{riders: [{rider_id, lat, lng, distance_km}]}` nearest first, online only.
- Offline is decided at read time by comparing the score with now minus `RIDER_OFFLINE_AFTER_MS`, so it is exact even if the sweeper is late. The sweeper (every 5 s) removes them from `riders:geo` but keeps `riders:seen` and the last position (hash `riders:last`, or simply keep the member in a second GEO key; pick the simplest) so tracking can show the last known point.
- `GET /orders/:id/track` SSE. `config: {allowQueryToken: true}`, parties and admin only. Subscribe first, then read, then send a snapshot, so no event is lost in between. Every message is an unnamed SSE event (`data: {...}\n\n`) with `id:` and the full state: `{type: snapshot|status|location|eta, order_id, status, rider: {id, lat, lng, online, seen_at} | null, rider_location: {lat, lng} | null, eta_seconds, eta_minutes, eta_at, at}`. Location messages come from `rider:{id}`; when an order message brings a new rider, switch the subscription. Resend `eta` every 10 s even without pings. Comment heartbeat every 15 s. Close the stream after a final DELIVERED or CANCELLED message. Headers: `cache-control: no-cache, no-transform`, `x-accel-buffering: no`, plus CORS. Use `reply.hijack()`, and clean up on `close`. Document the SSE response in OpenAPI by hand.
- ETA is pure and unit tested: travel seconds = haversine x `ROAD_FACTOR` / `RIDER_SPEED_KMH`. PLACED or ACCEPTED: remaining prep (`PREP_MINUTES` from accepted_at, never below 1 minute) + 3 min pickup + restaurant to drop. READY without rider: 4 min + restaurant to drop. READY with rider: rider to restaurant + 1 min + restaurant to drop. PICKED_UP: rider to drop + 1 min. No rider position: use the restaurant. DELIVERED or CANCELLED: null. `eta_minutes` is rounded up, at least 1.

### D. payments
`src/modules/payments/routes.ts`, `scripts/mock-pay.ts`

- `POST /payments/webhook`, public, own raw-body JSON parser scoped to this plugin, exempt from the per-IP limit.
- Header `X-Signature: t=<unix>,v1=<hex>`. HMAC-SHA256 over `"<t>.<raw body>"` with `timingSafeEqual`. Missing, malformed or wrong: 401 `INVALID_SIGNATURE`. `|now - t| > WEBHOOK_TOLERANCE_SECONDS`: 401 `STALE_SIGNATURE`. Verify before parsing. Then invalid JSON or shape: 400.
- One transaction: insert into `payment_events` with `ON CONFLICT DO NOTHING`. Zero rows means a replay: 200 `{received: true, duplicate: true}` and nothing else happens. Otherwise `applyPayment`; if it throws, the event row rolls back too, so a corrected retry works. After commit publish when changed. 200 `{received: true, duplicate: false, order_id, order_status}`.
- `payment.failed` sets FAILED only when PENDING. Unknown types: stored, 200.
- `scripts/mock-pay.ts <orderId> [baseUrl]` is the mock provider: signs and sends an event.

### E. dispatch
`src/modules/dispatch/{queue,worker,engine,scoring,routes}.ts` (`capacity.ts` exists)

- Queue `dispatch`, jobs `dispatch {orderId}` and `offer-timeout {offerId}` (delay `OFFER_TTL_MS`). Concurrency `DISPATCH_CONCURRENCY`. Remove completed and failed jobs. No `:` in job ids.
- `dispatchOrder(orderId)`: load the order, get candidates from `findNearbyRiders`, load capacity and load from Postgres, drop full riders and riders already tried in this round, rank with `scoring.ts`. Then one transaction: lock the order `FOR UPDATE SKIP LOCKED` (locked: another worker has it, return), re-check READY, no rider, no pending offer; walk the ranking with `reserveSlot` until one succeeds; insert the offer with `expires_at = now() + OFFER_TTL_MS` (database clock); event OFFER_SENT. After commit enqueue `offer-timeout`. Nobody available: `next_dispatch_at = now() + DISPATCH_RETRY_MS`, attempts + 1, event NO_RIDER_FOUND only the first time per round; when riders were excluded only because they were tried this round, start the next round.
- `expireOffer(offerId)`: lock order, then offer; only if still PENDING and past `expires_at` (database clock): EXPIRED, release slot, event, and dispatch again at once.
- **Retry**: `DISPATCH_RETRY_MS` doubles after every 5 failed attempts, up to 30 s, so orders nobody can serve do not crowd out new ones. A rider who comes online or finishes an order wakes the waiting orders near them at once.
- Sweeper every `DISPATCH_SWEEP_MS`: claim waiting orders with `UPDATE ... SET next_dispatch_at = now() + interval ... RETURNING id` (longest due first) and enqueue; expire pending offers past `expires_at`.
- `GET /riders/:id/offers` (that rider): exactly `{offers: [{offer_id, order_id, ...}]}`, pending and unexpired only. Extras: `expires_at`, `distance_km`, `pickup`, `dropoff`, `batched_with`.
- `POST /riders/:id/offers/:offerId/accept` (that rider, else 403). Transaction: read the offer, 404 if it is not theirs; lock order, lock offer; PENDING and unexpired (database clock), else 409 `OFFER_EXPIRED`, `OFFER_ALREADY_ACCEPTED`, `OFFER_NOT_AVAILABLE`; order still READY with no rider, else 409 `ORDER_NOT_AVAILABLE`; set offer ACCEPTED, order `rider_id`, `assigned_at`, clear `next_dispatch_at`; event OFFER_ACCEPTED; `occupyReservedSlot`. Publish after commit. 200 `{offer_id, order_id, status: "ACCEPTED", order}`.
- `POST /riders/:id/offers/:offerId/reject`: REJECTED, release slot, dispatch again at once.
- `GET /riders/:id/orders` (that rider): active orders.
- **Batching** (bonus): a rider who already holds a pending or accepted order still in READY, whose pickup is within 0.3 km and drop within 1.5 km of this one, gets a score bonus of 1.0 km (1.5 km under surge). Same `batch_id` on both orders when accepted; `batched_with` in the offer and its `reason`. Without a batch match the nearest rider always wins.
- **Ranking tiers**: riders with a recent ping first, then those silent for more than `RIDER_STALE_AFTER_MS` (12 s, at least one missed ping), then those who let an offer run out in the last 60 s (`dispatch:cooldown:{riderId}` in Redis). Distance and batching decide within a tier. All three are still offered orders, so a lone rider is never locked out.
- **Surge** (bonus): `surge = waiting READY orders / max(1, free slots of online riders)`, counted within `DISPATCH_MAX_RADIUS_KM` of the pickup and cached about 1 s per cell of roughly 5 km. Orders ready for more than 30 minutes do not count. Radius grows from `DISPATCH_RADIUS_KM` with attempts and surge up to `DISPATCH_MAX_RADIUS_KM`. `getSurge()` is exported for ops.

### F. support, ops
`src/modules/support/{routes,tools,delay,agent}.ts`, `src/modules/ops/routes.ts`

- `POST /support/ask` (customer, admin) `{question | message | query | text, order_id? | orderId?}`. Without an id: the caller's most recent active order, else their latest; none at all: 404. Goes through `getOrderFor`, so nobody can ask about another customer's order.
- Response `{answer, order_id, status, eta_minutes, delay: {is_late, reason, minutes_late, explanation}, tools_used: [], source: "llm" | "template"}`. `status` and the rest come from the database, never from the model.
- Tools: `get_order_status`, `get_delay_reason`, bound on the server to the authorised order id; the model cannot pass another id.
- Model `SUPPORT_MODEL` through Gemini (`gemini.ts`, when `GEMINI_API_KEY` is set) or `@anthropic-ai/sdk`, short timeout (8 s), few turns. The answer is checked afterwards: it must state the real status and must not claim another one; otherwise, and on any error or without a key, the template answer over the same tools is used.
- `delay.ts` is pure and unit tested: from order, events, rider location and now to one of `ON_TIME, PAYMENT_PENDING, KITCHEN_DELAY, NO_RIDER_AVAILABLE, RIDER_NOT_RESPONDING, RIDER_DELAY_TO_RESTAURANT, RIDER_OFFLINE, DELIVERY_IN_TRAFFIC, CANCELLED` with evidence.
- `GET /ops/delays?limit=` (admin): late or at-risk orders with reason, and `counts` per reason. `GET /ops/surge` (admin): `getSurge()`.

### G. simulator, packaging, docs
`scripts/simulate.ts`, `Dockerfile`, `.dockerignore`, `.github/workflows/ci.yml`, `README.md`

- `npm run simulate -- --base http://localhost:3000 --riders 100 --orders 200 --seconds 60`: HTTP only, no imports from `src`. Creates actors, moves riders and pings every 5 s, places orders spread over the period, signs webhooks, walks orders to READY, polls offers, accepts, picks up, delivers. Verifies from the outside: no order with two riders, no rider over capacity at any time, every order assigned. Prints counts, time from READY to offer and to assignment (p50, p95, max), exits 1 on any violation.

### H. demo
`src/modules/demo/*`, `public/*`, `scripts/build-map.ts`

- `city.ts` plays restaurants, customers, riders and the payment provider through the same HTTP routes as any client (inside the process, with `app.inject`). `streets.ts` finds their way: a graph of the streets in `public/ahmedabad.json`, A* over it, one-way streets open both ways, and crossing over allowed where a road is mapped as two carriageways.
- `feed.ts` sends one stream to all viewers. Positions come from the Redis channels, orders and both guarantees from Postgres.
- `map.js` draws the streets on one canvas and `demo.js` everything that moves on a second one. Panning and zooming redraw the first and fetch nothing.
- `lib/public-files.ts` serves the files: read and compressed once, `ETag` with 304, fonts cached for good. API answers are not compressed: they are small and frequent.
