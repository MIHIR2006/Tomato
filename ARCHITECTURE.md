# Architecture

One Node server holds the API, the dispatch worker and the live tracking gateway. Postgres stores orders and decides every assignment. Redis holds rider positions, the job queue and live messages.

**Redis suggests, Postgres decides.** Losing Redis can delay an order, but cannot assign it twice.

## Diagram

![High-level design](docs/high-level-design.png)

The numbers follow one order:

1. The customer places an order with an `Idempotency-Key`.
2. The payment provider sends a signed event. The order becomes ACCEPTED only after payment succeeds.
3. The restaurant marks the food READY.
4. The API commits that to Postgres, then adds a dispatch job to the queue. Dispatch never runs inside the HTTP request.
5. The worker asks Redis for the nearest online riders.
6. It reserves a slot on one rider and saves the offer, in one Postgres transaction.
7. The rider accepts within 30 seconds, or the offer moves to the next rider.
8. The customer follows the rider and the ETA over Server-Sent Events.

Editable versions: [high-level design](docs/high-level-design.excalidraw), [system design with the guarantees](docs/system-design.excalidraw). Module contracts: [docs/DESIGN.md](docs/DESIGN.md).

## Data model

### Postgres

Defined in [src/db/schema.ts](src/db/schema.ts).

```mermaid
erDiagram
  users ||--o| riders : "is a"
  users ||--o{ orders : "places / prepares"
  riders ||--o{ orders : delivers
  orders ||--o{ offers : "offered as"
  riders ||--o{ offers : receives
  orders ||--o{ order_events : logs
  orders ||--o{ payment_events : "paid by"
```

| Table | Holds | Rule enforced by the database |
|---|---|---|
| `users` | customers, restaurants, riders, admins | unique email |
| `riders` | capacity, active orders, pending offers | CHECK `active_orders + pending_offers <= capacity` |
| `orders` | status, payment, items, total, rider, dispatch bookkeeping | unique `(customer_id, idempotency_key)`; CHECK that no unpaid order is accepted and no order is picked up without a rider |
| `offers` | one offer of one order to one rider, with its expiry time | at most one PENDING and one ACCEPTED offer per order (partial unique indexes) |
| `order_events` | timeline of every order | |
| `payment_events` | webhook events already processed | event id is the primary key, so a replay changes nothing |

### Redis

| Key | Type | Holds |
|---|---|---|
| `riders:geo` | GEO | searchable positions of online riders |
| `riders:seen` | sorted set | time of the last ping, which decides online or offline |
| `riders:last` | hash | last known position, kept after a rider goes offline |
| `order:{id}`, `rider:{id}` | pub/sub | order changes and pings for live tracking |
| BullMQ `dispatch` queue | jobs | dispatch jobs and 30-second offer timers |

### Order states

`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`. An order can be cancelled until it is picked up. Any other move is refused with 409 `ILLEGAL_TRANSITION`.

## Trade-offs

| Choice | Why | Cost |
|---|---|---|
| Postgres row locks instead of a Redis lock | A lock with a time limit can expire while its owner is paused, leaving two owners. A transaction cannot. | Every assignment depends on one Postgres primary |
| Positions only in Redis | A ping is one round trip that overwrites the last. Nothing grows and Postgres is not touched. | No position history |
| BullMQ plus a sweeper | Jobs start at once; every second the sweeper finds orders whose job was lost | A lost job costs about a second |
| Slot reserved when the offer is sent | A rider with one free slot never holds several offers that would fail on accept | An ignored offer blocks that slot for up to 30 s |
| Server-Sent Events instead of WebSocket | Data flows one way, over plain HTTP, and browsers reconnect by themselves | No messages from the client on that channel |
| One deployable | Simple to run and test. `ROLE=api` or `ROLE=worker` splits it. | API and worker share CPU until split |
| ETA from distance, road factor and average speed | No outside service that can fail | Does not know about traffic |
| AI answers checked against the database, with a template as fallback | A wrong status never reaches the customer | Some correct model answers are replaced by the template |

### Known limits

- A rider who stopped pinging less than 12 seconds ago still looks online, so an order offered to them waits the full 30 seconds.
- Item prices come from the request, because the brief has no menu service. The server computes the total.
- `POST /api/eval/actors` is public, as the test hook requires. Switch `EVAL_HOOKS_ENABLED` off outside evaluation.
- Payment is a mock, so `REFUND_PENDING` is a status without a real refund.
