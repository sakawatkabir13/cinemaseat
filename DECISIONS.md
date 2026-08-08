# CinemaSeat architecture decisions

## Redis holds vs PostgreSQL row locks

Decision: acquire a short-lived seat hold with Redis `SET key hold_id NX EX HOLD_TTL_SECONDS`, then enforce a PostgreSQL partial unique index on `(showtime_id, seat_id)` for durable bookings whose status is `CONFIRMED`.

Why: Redis performs a single atomic in-memory operation, so 100 contenders do not queue on a database row or consume long database transactions. Native key expiry returns abandoned seats automatically. The hold ID is the value, not a boolean, so release/extension Lua scripts mutate a key only when the caller still owns it.

Tradeoffs: Redis is another stateful dependency, and a process can fail after claiming Redis but before recording the hold. That causes temporary under-selling until TTL, never overselling. Redis expiry and PostgreSQL commit cannot be one distributed transaction, so the callback extends an owned key before committing. PostgreSQL's booking uniqueness constraint is the final correctness barrier if an unusual Redis/database race still occurs. A PostgreSQL-only `SELECT ... FOR UPDATE` design would reduce infrastructure but would either hold transactions open during checkout or require a more complicated claim table with cleanup; both are less suitable for bursty hackathon traffic. Redis expiry immediately fixes live availability, but the current design has no reconciler to mark the corresponding historical PostgreSQL row `EXPIRED`; Scenario B proved the seat can be rebooked safely while that audit row remains `HELD`.

## Modular monolith vs split services

Decision: one FastAPI deployment with internal `catalog`, `booking`, and `payment` modules.

Why: catalog browsing, payment callbacks, and booking creation share models and require tight transactional behavior. One process and one migration chain keep local setup to a single Compose command and make the critical callback-to-booking transaction easy to reason about.

Tradeoffs: modules cannot scale or deploy independently. Initial payment dispatch and a periodic stale-payment recovery sweep execute as FastAPI background work. The sweep makes a crash-restart self-healing by reusing `booking_ref` as the gateway idempotency key, but it does not run while all API instances are down. A production evolution would persist a charge outbox and run it in a separate worker while keeping the same service boundary and idempotency key. Splitting services now would add network failure modes and distributed transactions without a demonstrated scaling need.

## Callback deduplication strategy

Decision: persist every accepted provider event in `payment_events`, whose database primary key is the gateway `event_id`. Lock the corresponding payment row, transition it only from a valid prior state, and rely on unique constraints for one payment per hold and one booking per hold/seat.

Why: an application-only "already seen" check has a race under simultaneous duplicate deliveries. The database unique key is authoritative across processes and restarts. The stable `booking_ref` lets a callback find the payment even when gateway race mode delivers before `/charge` responds. `revenue_counted` changes to true only with the first successful booking transition; replays only recognize the existing event.

Real-gateway verification: `/pay` now allow-lists and forwards `X-Mock-Mode` and `X-Mock-Force` so the documented provider paths can be exercised end to end. The real container's success, failure, duplicate, timeout, and callback-before-response race modes all reached the expected database states. In the final host-generated burst of 100 correctly signed duplicate callbacks contending on one payment row, all 100 returned 200; p95 was 0.563001 seconds and maximum was 0.635870 seconds against the gateway's 5-second callback timeout. This verifies the tested load point, not an unlimited breakpoint.

Tradeoffs: locking the payment row serializes callbacks for the same payment, so sufficiently higher concurrency or database-pool exhaustion could eventually cross the provider timeout. The event table also grows and needs retention/archival at scale. Valid duplicate, malformed, and unknown-reference deliveries return 200 because retrying cannot help; transient internal failures return 503 and use the gateway's backoff retries. Those retries are finite, so production systems commonly accept valid events into a durable ingress queue before acknowledging them.

## OTP gate vs separate gateway demonstration

Decision: OTP remains an explicitly separate demonstration feature and does not gate `hold -> pay -> booking`. The problem requires integration with the provided OTP endpoints, but it does not define whose identity is verified, whether verification is required for every purchase, how resend changes a reference, or what recovery policy applies to the documented 10% silent loss. Adding only an `otp_ref` check to `/pay` would look like authorization while providing neither a complete identity boundary nor a safe recovery flow. The frontend therefore labels OTP as optional, and `/otp/send` plus `/otp/verify` exercise the real gateway independently.

Tradeoffs: the core booking demo stays available when OTP delivery is lost, but it does not reproduce Zayan being blocked at OTP during checkout and must not be presented as an OTP-protected purchase flow. A production version that requires phone verification should bind a verified, expiring OTP reference to the same customer and hold in server-side storage, require that binding in `/pay`, implement resend/rate limits, and define what happens to the hold when delivery fails.

## Refund lifecycle

Decision: a valid `REFUNDED` callback for a `SUCCEEDED` payment sets the payment to `REFUNDED`, reverses `revenue_counted`, and cancels its booking without recreating a Redis hold. Booking uniqueness applies only to `CONFIRMED` rows, so a later buyer can acquire a normal new hold and booking for the same seat.

Why: a refunded seat must become sellable again, not stay stranded.

Tradeoffs: cancellation preserves the original booking as an audit record, so the database uses a partial unique index for the one-confirmed-booking invariant instead of unconditional historical row uniqueness.
