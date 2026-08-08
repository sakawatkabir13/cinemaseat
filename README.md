# CinemaSeat

CinemaSeat is a hackathon-ready movie ticket booking system designed to keep seat allocation correct under heavy concurrency. Redis provides atomic, expiring seat holds; PostgreSQL provides the durable no-oversell and callback-idempotency constraints.

## Deploy URLs

- Local Compose UI (Vite + React, served by nginx): [http://localhost:3000](http://localhost:3000)
- Local API/OpenAPI: [http://localhost:8000/docs](http://localhost:8000/docs)
- Mock gateway: [http://localhost:9000/health](http://localhost:9000/health)
- AWS production: `http://<EC2_PUBLIC_IP>:3000` (set the actual public URL as the GitHub `DEPLOY_URL` environment variable so it appears on each deployment)

## Architecture

```mermaid
flowchart LR
    Browser[Browser] -->|SPA + same-origin /api requests| Web[Vite React SPA<br/>non-root nginx :3000]
    Web -->|proxy /api/*| API[FastAPI modular monolith]
    subgraph API
      Catalog[catalog module]
      Booking[booking module]
      Payment[payment + OTP module]
    end
    Catalog --> PG[(PostgreSQL)]
    Booking --> PG
    Booking -->|SET NX EX| Redis[(Redis holds)]
    Payment --> PG
    Payment -->|background POST /charge + recovery sweep| Gateway[mock-gateway :9000]
    Gateway -->|signed at-least-once callback| Payment
    Payment --> Redis
```

The API is a modular monolith: `catalog`, `booking`, and `payment` have separate routers, schemas, and services, but share one deployable and one database transaction boundary. The web container serves the static Vite build and proxies `/api/*` to FastAPI, keeping browser traffic same-origin without widening API CORS.

## Start from a clean clone

Prerequisite: Docker with Compose v2.

```bash
git clone https://github.com/sakawatkabir13/cinemaseat.git cinemaseat
cd cinemaseat
docker compose up --build
```

That single Compose command starts PostgreSQL, Redis, the required `asifmahmoud414/mock-gateway:latest` container, FastAPI, and the Vite/React SPA on non-root nginx. The API container runs migrations and the idempotent seed script before serving; no `.env` file or manual database step is required. Copy `.env.example` to `.env` only when you want to override the Compose defaults.

Compose passes `VITE_API_BASE_URL` as a web image build argument because Vite variables are compiled into the browser bundle. Its Compose default is `/api/v1`, which uses nginx's same-origin `/api/*` proxy. For standalone local Vite development, the source default remains `http://localhost:8000/api/v1`.

The submission was also verified by cloning the public repository into a new `/tmp` directory and starting it under a new Compose project with no pre-existing volumes. All five services started, API and gateway health returned HTTP 200, and the fresh database contained 3 movies, 2 theatres, 4 showtimes, 80 seats, and Alembic revision `0002`.

To stop it:

```bash
docker compose down
```

Add `-v` only when you intentionally want to erase the local database and Redis volumes.

`HOLD_TTL_SECONDS` is required by the API process and injected through the environment by Compose (default 30 seconds). It is never hardcoded in hold acquisition. Make it longer than the expected checkout interaction; the mock payment callback itself can take up to 15 seconds.

## Exact API requests

### Get seat map

Exact method and path:

```http
GET /api/v1/showtimes/{showtime_id}/seats
```

There is no request body. Example:

```bash
curl --request GET http://localhost:8000/api/v1/showtimes/1/seats
```

Response (`200 OK`):

```json
{
  "showtime_id": 1,
  "movie_title": "The Last Orbit",
  "theatre_name": "CinemaSeat Bashundhara",
  "starts_at": "2026-08-09T12:00:00Z",
  "price": "450.00",
  "seats": [
    {"id": 1, "row_label": "A", "seat_number": 1, "seat_type": "STANDARD", "status": "AVAILABLE"}
  ]
}
```

`status` is exactly one of `AVAILABLE`, `HELD`, or `BOOKED`.

### Hold one seat

Exact method, path, headers, and body:

```http
POST /api/v1/showtimes/{showtime_id}/holds
Content-Type: application/json

{
  "seat_id": 1,
  "customer_email": "buyer@example.com"
}
```

Example:

```bash
curl --request POST http://localhost:8000/api/v1/showtimes/1/holds \
  --header 'Content-Type: application/json' \
  --data '{"seat_id":1,"customer_email":"buyer@example.com"}'
```

The winner receives `201 Created`:

```json
{
  "hold_id": "4cc83550-904a-4c27-aef0-0c3cdd6c78a0",
  "showtime_id": 1,
  "seat_id": 1,
  "status": "HELD",
  "expires_at": "2026-08-08T10:00:30Z",
  "ttl_seconds": 30
}
```

Every concurrent loser receives `409 Conflict`. Use the returned `hold_id` to pay:

```bash
curl --request POST http://localhost:8000/api/v1/pay \
  --header 'Content-Type: application/json' \
  --data '{"hold_id":"4cc83550-904a-4c27-aef0-0c3cdd6c78a0","currency":"BDT"}'
```

`POST /pay` returns `202 Accepted` after persisting local intent; it never waits for `/charge`. Poll the response's `poll_url` until `SUCCEEDED` or a terminal failure status.

## Gateway chaos handling

The force-mode observations below came from `asifmahmoud414/mock-gateway:latest`, not a test double. `POST /pay` accepts the documented `X-Mock-Mode` and `X-Mock-Force` headers and forwards only those allow-listed controls to `/charge`.

| Gateway behavior | CinemaSeat behavior | Real-container result |
|---|---|---|
| Deterministic 2-second callback | `/pay` persists first and immediately returns 202; callback completes the booking. | 202 in 25 ms; gateway delivery attempt 1 received HTTP 200; payment/booking `SUCCEEDED`. |
| `X-Mock-Force: success` | Owned hold is extended for the commit, consumed, then released from Redis. | One event, one booking, one revenue flag; hold `CONSUMED`. |
| `X-Mock-Force: fail` | Payment becomes `FAILED`; only the matching Redis hold token is released. | Zero bookings/revenue; hold `RELEASED`. |
| `X-Mock-Force: duplicate` | `payment_events.event_id` is the database dedup key. | Gateway logged two HTTP-200 deliveries with the same event ID; database retained one event/booking/revenue transition. |
| `X-Mock-Force: timeout` | Three bounded client attempts use the stable `Idempotency-Key`. | `/pay` returned 202 in 16 ms, then payment reached `INITIATION_FAILED`; no gateway payment, event, or booking was created. |
| `X-Mock-Force: race` | Callback resolves the already-persisted `booking_ref`, even before `/charge` returns its payment ID. | One `payment-race` delivery; payment and booking `SUCCEEDED` once. |
| API dies before background dispatch | A startup and periodic sweep requeues stale `PENDING`/`INITIATING` payments with the stable `booking_ref` idempotency key. | After `SIGKILL`, restart logged one recovered dispatch and the payment progressed `INITIATING` to `PENDING` to `SUCCEEDED` without manual replay. |
| Valid `REFUNDED` callback | Revenue is reversed and the linked booking is cancelled; no Redis hold is recreated. | Payment became `REFUNDED`, `revenue_counted=false`, booking `CANCELLED`, and a second buyer subsequently confirmed the same seat. |
| Random 2% `/charge` 500 | Same bounded idempotent retry path as other HTTP failures. | Logic covered by the HTTP error path; a random 500 was not claimed from this deterministic run. |
| 10% OTP delay/loss | OTP send/verify is integrated but deliberately separate from booking. | No claim that OTP gates a purchase; see `DECISIONS.md`. |
| Gateway container down | `/health` is local-only; charge attempts fail in background. | Health remained HTTP 200 in 3 ms in the gateway-outage check. |
| PostgreSQL unavailable during a valid callback | Transient/internal processing errors return 503 so the gateway retries with backoff. | Gateway attempts 1 and 2 received 503 while PostgreSQL was down; attempt 3 received 200 after recovery and confirmed the payment/booking. |
| Missing or invalid callback HMAC | Reject before parsing or changing state. | HTTP 401; valid duplicate callbacks remain HTTP 200. |

Gateway callbacks are HMAC-SHA256 verified with `GATEWAY_SECRET`. Missing or invalid signatures return HTTP 401 before any state change. Deliveries with a valid signature return HTTP 200 when they are duplicates, malformed, or reference an unknown booking; transient internal failures return 503 so the gateway can retry.

## OTP

```bash
curl -X POST http://localhost:8000/api/v1/otp/send \
  -H 'Content-Type: application/json' \
  -d '{"phone":"+8801700000000"}'

curl -X POST http://localhost:8000/api/v1/otp/verify \
  -H 'Content-Type: application/json' \
  -d '{"ref":"otp_RETURNED_REF","code":"123456"}'
```

The random gateway logs the delivered code. For a deterministic direct-gateway demo, `X-Mock-Mode: deterministic` makes the code `123456`. OTP is intentionally not a prerequisite for `/pay`; the rationale and tradeoff are explicit in `DECISIONS.md`.

## Tests

Run without installing Python locally:

```bash
docker build --target test -t cinemaseat-api-test ./api
docker run --rm cinemaseat-api-test
```

The Docker test target currently runs 7 tests. They prove that 100 concurrent requests for one seat produce exactly one hold, two concurrent callbacks carrying the same fresh `event_id` produce one event/booking/revenue transition, sequential replay remains idempotent, refund cancellation makes the seat re-holdable, invalid HMAC fails closed, expired Redis holds become available again, and `/health` returns in under one second without probing the gateway. The fresh-event race was also run manually against real PostgreSQL with `loadtest/fresh_duplicate_callback.sh`; its saved result is one `confirmed`, one `duplicate`, one event, one booking, and one revenue flag.

## Measured load scenarios

These runs were generated on 8 August 2026 from the host, outside the API container, against the real Compose stack.

### Scenario A: one seat, 100 buyers

The saved runner is `loadtest/scenario_a.sh`; complete per-request bodies and timings are in `loadtest/results/scenario_a_raw.txt`.

| Measurement | Observed |
|---|---:|
| Requests sent concurrently | 100 |
| Burst wall time | 688 ms |
| Successful holds (`201`) | 1 |
| Clean conflicts (`409`) | 99 |
| Other responses | 0 |
| Seat-map entries held for the target | 1 |
| Oversell count | 0 |

PostgreSQL contained one hold row for showtime 1/seat 7 and zero confirmed bookings for that held-but-unpaid seat. The post-burst seat map reported exactly one `HELD` target entry.

### Scenario B: abandoned hold

The saved runner is `loadtest/scenario_b.sh`; its full timestamped output and database evidence are in `loadtest/results/scenario_b_raw.txt`. The API was recreated with `HOLD_TTL_SECONDS=5` supplied through the environment.

| UTC time | Observation |
|---|---|
| 07:11:53.410 | First user held showtime 1/seat 8; API reported TTL 5 seconds. |
| 07:11:59.509 | After waiting 6 seconds, the seat map reported `AVAILABLE`. |
| 07:11:59.579 | A different user acquired the same seat with HTTP 201. |
| 07:11:59.669 | The second user's deterministic payment was accepted with HTTP 202. |
| 07:12:02.812 | Payment was `SUCCEEDED`, booking confirmed, and seat map reported `BOOKED`. |

The final database state contained exactly one confirmed booking owned by the second user. Redis expiry is authoritative for live availability; without a reconciliation worker, the first user's historical PostgreSQL hold row remains labeled `HELD` even though its key expired. This does not block or oversell the seat, but it is a known audit/reporting limitation.

### Callback lock-contention check

`loadtest/callback_latency.sh` sent 100 simultaneous correctly signed duplicate callbacks for one payment row from the host. Raw responses are in `loadtest/results/callback_latency_raw.txt`.

| Measurement | Observed |
|---|---:|
| HTTP 200 responses | 100/100 |
| p50 | 0.458057 s |
| p95 | 0.563001 s |
| Maximum | 0.635870 s |
| Gateway callback timeout | 5.000 s |
| Duplicate event rows added | 0 |

This run did not approach the gateway retry threshold. It is not a full Scenario C breakpoint test; higher concurrency could eventually exhaust the API database pool and increase row-lock wait time.

## Known gaps

- Charge dispatch and stale-payment recovery are in-process rather than a durable outbox. Restarting the API resumes stale `PENDING`/`INITIATING` payments, but recovery pauses while every API instance is down and depends on the gateway honoring the stable idempotency key.
- Redis expiry restores live seat availability, but no reconciler changes an abandoned historical PostgreSQL hold from `HELD` to `EXPIRED`.
- `SUCCEEDED_NO_HOLD` and `CONFLICT_REFUND_REQUIRED` are recorded for operator action, but CinemaSeat does not automatically call the gateway `/refund` endpoint.
- OTP is a real send/verify integration but is demo-only and does not authenticate or authorize booking.
- Transient callback failures now return 503 and rely on the gateway's finite retry window (up to 8 attempts). There is still no durable local webhook inbox if a dependency remains unavailable beyond every provider retry.
- Scenario C breakpoint testing, authentication/rate limiting, production observability, and a real public AWS deployment URL are not completed.

## AWS deployment

The `CD` workflow runs only on pushes to `main`, publishes API/web images to GHCR, then updates an EC2 Compose host. Configure a GitHub `production` environment with:

- Secrets: `EC2_HOST`, `EC2_USER`, `EC2_SSH_KEY`, `EC2_DEPLOY_PATH`
- Variable: `DEPLOY_URL` (for example `http://203.0.113.10:3000`)

The EC2 target needs Docker Compose, this repository's `docker-compose.yml`, production environment values/secrets, inbound ports 80/443 (or 3000 for the hackathon), and network access to GHCR. For production, put an AWS ALB or TLS reverse proxy in front of web/API, use RDS PostgreSQL and ElastiCache Redis by changing the two connection URLs, and keep the containers stateless.

## Repository layout

```text
api/
  app/catalog/    browse and seat-map module
  app/booking/    Redis hold and booking module
  app/payment/    charge, callback dedup, and OTP module
  migrations/     Alembic schema
  tests/          concurrency and idempotency tests
loadtest/          host-side scenarios and raw measured results
web/              Vite + React SPA, static nginx runtime, same-origin API proxy
docker-compose.yml
DECISIONS.md
```
