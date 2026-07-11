# HEDI-ONE-ONE Backend — Open Issues

This file documents high-priority, high-difficulty engineering issues for the backend repository.

---

## Issue #1 — Implement Distributed Rate Limiting with Token Bucket Algorithm Across API Replicas

**Labels:** `enhancement` `high-difficulty` `security` `performance`

**Difficulty:** ⭐⭐⭐⭐⭐

### Background

The API uses `express-rate-limit` with `rate-limit-redis` (`src/middleware/rateLimit.ts`) to enforce per-IP request quotas. The current implementation uses a fixed-window counter — a well-known vulnerability that allows up to 2× the stated limit in a burst across a window boundary. In a multi-replica Kubernetes deployment (HPA config in `deploy/k8s/hpa.yaml`), each replica shares the Redis store for counting, but the counter key strategy does not account for load-balanced source IPs behind the Nginx ingress (`X-Forwarded-For` header chain).

### Problem

- Fixed-window counters allow a "double-spend" attack at window boundaries.
- `X-Forwarded-For` parsing trusts the first IP in the chain, which can be spoofed by clients behind the ingress — attackers can bypass rate limits by manipulating this header.
- Different rate limit tiers (authenticated users vs. anonymous, curator vs. regular user) are not implemented — all requests share a single bucket.
- There is no adaptive rate limiting — a user who has never triggered a limit gets the same quota as one who has been rate-limited 10 times in the past hour.

### Proposed Solution

1. Replace the fixed-window counter with a **token bucket** algorithm implemented in a Lua script executed atomically in Redis (avoiding race conditions). The Lua script should accept `key`, `capacity`, `refillRate`, and `requested` parameters.
2. Extract the trusted client IP using the `X-Forwarded-For` header only up to the ingress hop count (configured via `TRUSTED_PROXY_HOPS` env var). Fall back to `req.ip` if the header is absent or malformed.
3. Implement three rate limit tiers keyed on the authenticated user ID (from the JWT) rather than IP alone: `anonymous`, `user`, `curator`. Each tier has a separate `capacity` and `refillRate`.
4. Add an adaptive penalty: each time a user exhausts their bucket, their `refillRate` is halved for the next hour (stored as a Redis sorted set with expiry). This self-heals after the penalty period.
5. Expose rate limit headers (`X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, `Retry-After`) on all responses including non-limited ones.

### Acceptance Criteria

- [ ] The token bucket Lua script is atomic — concurrent requests from the same client never exceed capacity.
- [ ] `X-Forwarded-For` spoofing does not bypass rate limiting when `TRUSTED_PROXY_HOPS=1`.
- [ ] Authenticated requests use user-ID keying; anonymous requests use IP keying.
- [ ] The adaptive penalty halves the refill rate after each exhaustion, minimum floor of 10% of the original rate.
- [ ] All rate limit tiers are covered by integration tests using a real Redis instance (via Docker in CI).
- [ ] The Lua script is tested independently using `ioredis`'s `eval` — no external dependencies.

### Technical Considerations

- `ioredis` supports `redis.eval(script, numkeys, ...keys, ...args)` for Lua execution.
- The `rate-limit-redis` package should be replaced by the custom Lua-based store to avoid version drift.
- Redis cluster mode (if used in production) requires `EVALSHA` with key-slot alignment — the Lua script must use `{user}:bucket` as the key pattern.

---

## Issue #2 — Zero-Downtime Prisma Schema Migration with Backward-Compatible Rollout Strategy

**Labels:** `enhancement` `high-difficulty` `database` `devops`

**Difficulty:** ⭐⭐⭐⭐⭐

### Background

The API uses Prisma for schema management (`packages/api/prisma/`). Blue-green deployments (`deploy/k8s/blue-green/`) mean two versions of the API run simultaneously during rollout — the old (blue) version and the new (green) version. Prisma's `migrate deploy` runs migrations at container startup, which means a breaking schema change (e.g., renaming a column, dropping a nullable column) applied by the green pod will break the blue pod's queries while the rollout is in progress.

### Problem

- There is no explicit expand-contract migration pattern — destructive schema changes are applied atomically, breaking the blue deployment.
- `migrate deploy` runs in the API container at startup, not as a pre-deploy job — if migration fails, the pod crash-loops and the rollout stalls.
- There is no database-level locking strategy to prevent two replicas from running migrations simultaneously (Prisma uses an advisory lock, but this is not verified to be compatible with PgBouncer in transaction mode).
- Rollback of a migration is manual — there is no automated rollback path if the green pod's migration causes degraded database performance.

### Proposed Solution

1. Extract migration execution into a dedicated **Kubernetes Job** (`deploy/k8s/migration-job.yaml`) that runs before the Deployment rollout begins (using Argo CD's `PreSync` hook or a Helm pre-upgrade hook). The API pods start only after the Job completes successfully.
2. Enforce the **expand-contract** pattern: all migrations must be split into two phases — Phase 1 (expand: add new columns/tables as nullable, deploy new code that writes to both old and new columns), Phase 2 (contract: drop old columns after all pods have been updated). Add a CI lint step that rejects migrations with destructive operations (`DROP COLUMN`, `ALTER COLUMN ... NOT NULL`) unless marked as Phase 2.
3. Add a `prisma migrate diff` check in CI that fails if the migration would produce a non-backward-compatible change against the previous schema version.
4. Implement a migration lock using Postgres advisory locks (`SELECT pg_try_advisory_lock(12345)`) to prevent concurrent migration runs — fall back gracefully if the lock cannot be acquired.
5. Add automated rollback: if the API health check fails within 2 minutes of migration completion, the migration job triggers `prisma migrate resolve --rolled-back` and alerts on-call via the alertmanager webhook.

### Acceptance Criteria

- [ ] Migrations run as a pre-deploy Kubernetes Job, not at container startup.
- [ ] The CI pipeline rejects migrations with `DROP COLUMN` that are not tagged as Phase 2.
- [ ] Two migration jobs running simultaneously never both acquire the advisory lock.
- [ ] The automated rollback fires and Prisma marks the migration as rolled-back within 3 minutes of a health check failure.
- [ ] Integration tests cover the advisory lock contention scenario using two concurrent Prisma clients.

### Technical Considerations

- PgBouncer in transaction mode does not support advisory locks — the migration job must connect directly to Postgres, not via PgBouncer. Use a separate `DATABASE_URL_DIRECT` env var.
- Prisma's `@prisma/adapter-pg` (currently used) supports direct connections — this should be configured for the migration job only.

---

## Issue #3 — JWT Refresh Token Rotation with Reuse Detection and Device Session Management

**Labels:** `enhancement` `high-difficulty` `security` `authentication`

**Difficulty:** ⭐⭐⭐⭐⭐

### Background

The API issues JWTs for authentication (`src/services/auth.service.ts`). Currently, access tokens have a fixed expiry with no refresh token mechanism — users are logged out when the token expires, and there is no way to silently renew sessions. More critically, there is no device session concept — a token stolen from one device can be used from any device with no detection.

### Problem

- No refresh token mechanism exists — users must re-authenticate when access tokens expire.
- Access tokens are long-lived to compensate (a security anti-pattern).
- There is no token revocation capability — a compromised token is valid until expiry with no way to invalidate it.
- There is no device fingerprinting or session tracking — a stolen token is indistinguishable from the legitimate holder.
- The `POST /auth/logout` endpoint (if it exists) does not invalidate anything server-side.

### Proposed Solution

1. Implement a **refresh token rotation** system: issue short-lived access tokens (15 minutes) and longer-lived refresh tokens (7 days). Refresh tokens are stored hashed (Argon2) in a new `refresh_tokens` Prisma table with `userId`, `tokenHash`, `deviceId`, `createdAt`, `lastUsedAt`, `expiresAt`, and `revokedAt` fields.
2. Implement **reuse detection**: each refresh token is single-use. When a refresh token is used, a new one is issued and the old one is immediately invalidated. If a token that has already been used is presented again (reuse detected), the entire token family for that user is revoked — all sessions across all devices are terminated and the user is notified via email.
3. Add a `devices` concept: each token is bound to a `deviceId` (a stable client-generated UUID stored in `localStorage`). The `GET /auth/sessions` endpoint lists all active sessions with `deviceId`, `lastSeen`, `userAgent`, and `ipAddress`.
4. `DELETE /auth/sessions/:deviceId` revokes a specific session. `DELETE /auth/sessions` revokes all sessions (emergency logout).
5. Access token claims include a `jti` (JWT ID) that is checked against a Redis blocklist on each request (for immediate revocation without waiting for expiry).

### Acceptance Criteria

- [ ] Access tokens expire in 15 minutes; refresh tokens expire in 7 days.
- [ ] Refresh token reuse triggers full token family revocation and an email alert.
- [ ] `GET /auth/sessions` returns all active sessions for the authenticated user.
- [ ] `DELETE /auth/sessions/:deviceId` immediately invalidates that session's tokens.
- [ ] The Redis blocklist check adds no more than 2ms of latency to request processing (measured in performance tests).
- [ ] All auth flows (login, refresh, logout, reuse detection) are covered by integration tests.

### Technical Considerations

- Refresh tokens must be transmitted via `HttpOnly` `Secure` cookies to prevent XSS theft, not in the response body. The access token continues to be returned in the response body for use in `Authorization: Bearer` headers.
- The `argon2` library (already a dependency) should be used to hash refresh tokens before storage.
- The `jti` blocklist in Redis uses `SET jti:${jti} 1 EX ${remainingTtl}` — keys self-expire, so no manual cleanup is needed.

---

## Issue #4 — Implement GraphQL Subscriptions for Real-Time Notifications with Persisted Queries

**Labels:** `enhancement` `high-difficulty` `graphql` `real-time`

**Difficulty:** ⭐⭐⭐⭐⭐

### Background

The notification system (`src/services/notification.service.ts`) currently pushes notifications via Web Push to browsers. Polling-based clients (mobile apps, dashboards) have no efficient way to receive real-time in-app notifications without Web Push. A GraphQL subscription layer would allow any client to subscribe to notification streams with fine-grained filtering, replacing both polling and the current Web Push pathway for in-app notifications.

### Problem

- In-app notification delivery relies on Web Push, which requires service worker registration and VAPID key setup — overhead not all clients can support.
- REST polling for notifications (`GET /v1/notifications`) generates significant read traffic at scale.
- There is no typed, client-driven filtering for notifications — clients receive all notifications and filter client-side.
- The existing REST API has no server-to-client push capability for arbitrary events.

### Proposed Solution

1. Add a **GraphQL layer** alongside the existing REST API using `graphql-yoga` (lightweight, supports subscriptions natively via WebSocket). The schema should be generated from the existing Zod validation schemas using `zod-to-graphql` or a manual mapping layer.
2. Implement a `Subscription.notifications` field that streams new notifications to the authenticated subscriber, with optional filter arguments (`types: [NotificationType!]`, `workerId: ID`).
3. Use Redis Pub/Sub as the subscription transport layer — when `notification.service.ts` creates a notification, it publishes to a Redis channel `notifications:${userId}`. The GraphQL subscription resolver subscribes to this channel and forwards events to the WebSocket connection.
4. Implement **persisted queries** (stored by hash on the server) to prevent arbitrary query execution and reduce bandwidth on mobile clients.
5. Add a query complexity limit (max depth: 5, max complexity score: 100) to prevent denial-of-service via deeply nested queries.

### Acceptance Criteria

- [ ] `subscription { notifications(types: [JOB_APPLICATION]) { id type payload createdAt } }` delivers events within 500ms of creation.
- [ ] Persisted queries are validated — non-persisted queries are rejected with `PERSISTED_QUERY_NOT_FOUND` in production.
- [ ] Redis channel cleanup occurs when a WebSocket connection closes (no orphaned subscriptions).
- [ ] Query depth > 5 or complexity > 100 returns a `QUERY_TOO_COMPLEX` error.
- [ ] The GraphQL endpoint is authenticated using the same JWT middleware as the REST API.
- [ ] Integration tests cover subscription delivery, Redis channel lifecycle, and complexity limits.

### Technical Considerations

- `graphql-yoga` runs as Express middleware — mount it at `/graphql` alongside the existing REST routes.
- Redis Pub/Sub requires a separate Redis client connection from the main `ioredis` instance (ioredis clients in subscribe mode cannot issue regular commands).
- Persisted query storage can use Redis with a `TTL` of 30 days — no database schema changes required.

---

## Issue #5 — Implement Idempotent Webhook Delivery with Exponential Backoff and Dead Letter Queue

**Labels:** `enhancement` `high-difficulty` `reliability` `integrations`

**Difficulty:** ⭐⭐⭐⭐⭐

### Background

The webhook service (`src/services/webhook.service.ts`) delivers events to registered endpoints using a simple `fetch` call. If the delivery fails (network error, 5xx response, timeout), the event is lost with no retry mechanism. For integrations with payment systems, compliance tools, and third-party marketplaces, lost webhook events can cause data inconsistencies that are difficult to detect and repair.

### Problem

- Webhook delivery is fire-and-forget — failures are logged but not retried.
- There is no idempotency key — if a delivery is retried manually, the receiving system may process the event twice.
- The webhook signing mechanism uses HMAC-SHA256 (`X-HEDI-ONE-ONE-Signature`) but the signature is not tied to a delivery attempt ID, allowing replay attacks if the payload is intercepted.
- There is no dead letter queue — failed deliveries are permanently lost after the initial failure.
- Concurrent webhook deliveries for the same endpoint are not throttled — a flood of events can overwhelm slow consumer endpoints.

### Proposed Solution

1. Move webhook delivery to a **persistent job queue** backed by Redis using BullMQ (`bullmq` package). Each delivery attempt is a job with a unique `deliveryId` (UUID v4) stored in the `X-HEDI-ONE-ONE-Delivery` header and in the Prisma `webhook_deliveries` table.
2. Implement exponential backoff with jitter: retry intervals of 10s, 30s, 2m, 10m, 30m, 2h, 8h (7 attempts). After the 7th failure, move the job to a **dead letter queue** (a separate BullMQ queue) and send an alert to the webhook owner.
3. Each delivery attempt generates a fresh HMAC signature that includes the `deliveryId` and `timestamp` to prevent replay attacks. Receiving systems can verify that the `timestamp` is within a 5-minute window.
4. Per-endpoint concurrency is limited to 1 concurrent delivery (BullMQ's `concurrency` option per queue). New deliveries queue behind in-flight ones to prevent consumer overwhelm.
5. The `GET /v1/webhooks/:id/deliveries` endpoint lists all delivery attempts with their status, response code, response body (truncated to 1KB), and next retry time.

### Acceptance Criteria

- [ ] A failed webhook delivery is retried up to 7 times with exponential backoff.
- [ ] After 7 failures, the delivery is moved to the dead letter queue and the owner is notified.
- [ ] The HMAC signature includes `deliveryId` and `timestamp` — a replayed request with a timestamp older than 5 minutes is rejected by the reference verification code in the docs.
- [ ] Per-endpoint concurrency is capped at 1 — a slow endpoint never receives parallel delivery attempts.
- [ ] `GET /v1/webhooks/:id/deliveries` correctly returns all attempts including dead-letter entries.
- [ ] The BullMQ job processor is covered by integration tests using `bullmq`'s in-memory test utilities.

### Technical Considerations

- BullMQ requires a dedicated Redis connection (separate from the main `ioredis` instance) with `maxRetriesPerRequest: null` for blocking operations.
- The `webhook_deliveries` Prisma model should store `endpoint`, `payload` (JSON), `deliveryId`, `statusCode`, `responseBody`, `attemptNumber`, `nextRetryAt`, `finalStatus` (`pending | success | failed | dead_letter`).
- BullMQ's `Worker` should run in the existing scheduler worker (`src/workers/scheduler.worker.ts`) to avoid spawning a separate process.
