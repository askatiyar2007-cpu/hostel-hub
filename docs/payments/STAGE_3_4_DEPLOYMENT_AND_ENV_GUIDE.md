# Stage 3.4 Production Hosting, Environment Variables & Cutover Guide

**Target Architecture (Zero Additional Fixed Spend / Free Tier Viable):**
1. **StayKosh Website (`https://staykosh-phi.vercel.app`) — Vercel Hobby:** Next.js App Router + server APIs (`SERVICE_ROLE` + AES-256-GCM encryption at rest).
2. **YouPI-PG V2 Persistent API & Worker — Render Web Service Free (`render.yaml`)** *(or Railway / Fly.io persistent Node >= 24.22.1 container)*: runs `npm run db:migrate && npm run start:prod:api` (`NODE_ENV=production`, `OUTBOX_WORKER_ENABLED=true`).
3. **YouPI-PG Dedicated Authoritative Database — Neon Free PostgreSQL 17:** stores `merchants`, `merchant_credentials`, `receiving_accounts`, `payment_orders`, `payment_attempts`, `utr_references`, `transaction_observations`, `idempotency_records`, `webhook_events`, `background_jobs`, `reconciliation_records`, `audit_logs`, `bank_statement_imports`, and `bank_statement_lines`. *Never reuse disposable verification Neon databases.*
4. **YouPI-PG Distributed Rate Limit Store — Upstash Free Redis REST:** stores transient rate-limit counters (`RATE_LIMIT_REDIS_REST_URL`, `RATE_LIMIT_REDIS_REST_TOKEN`). Sensitive admin/reconciliation/refund routes fail closed `503` on Redis outage while payment polling degrades cleanly onto bounded emergency limits.
5. **StayKosh Ledger Database — Production Supabase (`pcwlceklvjuddghogfbf`):** Stage 3.1 migrations (`20261206000000`, `20261206000001`) already applied and verified in Stage 3.3.

---

## 1. Exact Production Environment Variables (Names & Validation Rules Only)

### A. YouPI-PG Persistent Node Service (`apps/payment-api`, `render.yaml`)

| Variable Name | Required | Rule / Expected Value |
| :--- | :--- | :--- |
| `NODE_VERSION` | Yes | `24.22.1` (`engines.node >= 24.22.1`) |
| `NODE_ENV` | Yes | `production` |
| `YOUPI_BIND_HOST` | Yes | `0.0.0.0` (so platform health checks reach port `$PORT`) |
| `YOUPI_TRUST_PROXY` | Yes | `"true"` behind Render/reverse TLS proxy |
| `DATABASE_URL` | Yes | Neon pooled (`-pooler`) PostgreSQL 17 TLS DSN (`?sslmode=verify-full` recommended; `disable`/`allow`/`prefer`/`no-verify` rejected in prod) |
| `DIRECT_DATABASE_URL` | Yes | Neon direct (non-pooled) PostgreSQL 17 TLS DSN used by `npm run db:migrate` |
| `RATE_LIMIT_REDIS_REST_URL` | Yes | Production Upstash Redis REST `https://...` URL |
| `RATE_LIMIT_REDIS_REST_TOKEN` | Yes | Production Upstash Redis REST token |
| `ENCRYPTION_MASTER_KEY` | Yes | Exactly 64 hex chars (256-bit AES-256-GCM key for merchant webhook secrets at rest) |
| `JWT_SECRET` | Yes | Random >= 32 chars (distinct, non-placeholder) |
| `STATUS_TOKEN_KEY` | Yes | Random >= 32 chars (signs `X-Status-Token`) |
| `ADMIN_API_TOKEN` | Yes | Random >= 32 chars (must differ from `OBSERVER_API_TOKEN`) |
| `OBSERVER_API_TOKEN` | Yes | Random >= 32 chars (must differ from `ADMIN_API_TOKEN`) |
| `CRON_SECRET` | Optional | Random >= 32 chars if authenticating scheduled `POST /api/v2/jobs/drain` pings |
| `INTERNAL_SERVICE_TOKEN` | Optional | Random >= 32 chars only if separate hosted `checkout-portal` connects remotely |
| `OUTBOX_WORKER_ENABLED` | Yes | `"true"` (`DurableOutboxWorker` `FOR UPDATE SKIP LOCKED` + lease reclaim) |
| `HOSTED_CHECKOUT_ENABLED` | Yes | `"false"` when using StayKosh built-in `StudentYoupiCheckoutDialog` QR/UPI intent |
| `YOUPI_ALLOW_PRIVATE_WEBHOOKS` | Yes | `"false"` (enforces public HTTPS DNS-pinned SSRF protection) |
| `YOUPI_ALLOW_DEV_TOOLS` | Yes | `"false"` |
| `YOUPI_EXPOSE_DEV_OTP` | Yes | `"false"` |

### B. StayKosh Next.js Application (Vercel Production — Server-Only Secrets)

| Variable Name | Required | Rule / Expected Value |
| :--- | :--- | :--- |
| `NEXT_PUBLIC_SUPABASE_URL` | Yes | `https://pcwlceklvjuddghogfbf.supabase.co` |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Yes | Production Supabase public anon key |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | Production Supabase `service_role` key (**never** `NEXT_PUBLIC_*`) |
| `OAUTH_INTENT_SIGNING_SECRET` | Yes | Random >= 32 chars (existing auth hardening) |
| `CRON_SECRET` | Yes | Existing cron auth secret (`vercel.json`) |
| `YOUPI_PG_BASE_URL` | Yes | Production YouPI-PG `https://...` URL (plain `http://` to remote hosts rejected in prod) |
| `PAYMENT_CREDENTIALS_ENCRYPTION_KEY` | Yes | Exactly 64 hex chars (256-bit AES-256-GCM key encrypting `payment_gateway_merchants`) |
| `YOUPI_PG_ADMIN_TOKEN` | Optional | Server-only copy of YouPI-PG `ADMIN_API_TOKEN` required only for Owner UI CSV Statement Import (`/api/owner/payments/youpi-statements/import`) |
| `PAYMENT_GATEWAY_PROVIDER` | Yes | `youpi` (or `disabled` until cutover) |
| `PAYMENT_GATEWAY_MODE` | Yes | `sandbox` for post-deploy smoke verification, `live` only upon explicit launch authorization |
| `PAYMENT_GATEWAY_ENABLED` | Yes | Keep **`"false"`** during initial deploy & verification; enable only after full pre-live checklist passes |

---

## 2. Render Free Tier Idle Behavior & Webhook Resilience

Render's `free` web service sleeps after 15 minutes without inbound HTTP traffic, pausing the background `OUTBOX_WORKER_ENABLED=true` timer until the next HTTP request arrives:
- Every inbound StayKosh checkout call or health ping wakes the Node process and automatically restarts `DurableOutboxWorker.startLoop()`, reclaiming any due jobs or expired leases from Neon PostgreSQL `background_jobs`.
- For guaranteed background retry/timeout drain during quiet periods on Free Tier without upgrading to paid instances, configure a free external monitor/scheduler every 5–10 minutes to call `POST https://<youpi-pg-host>/api/v2/jobs/drain` with `Authorization: Bearer <CRON_SECRET>` (or upgrade Render Starter / Fly / Railway persistent instance if dedicated continuous sub-minute polling is desired).

---

## 3. Webhook & Owner Consent Boundaries

- **StayKosh Webhook URL:** `https://staykosh-phi.vercel.app/api/payments/youpi/webhook` (and `/api/payments/webhook` delegates identically when `PAYMENT_GATEWAY_PROVIDER=youpi` and `PAYMENT_GATEWAY_ENABLED=true`).
- **Signature Contract:** `X-YouPI-Merchant-Id`, `X-YouPI-Timestamp` (unix seconds within ±300s), `X-YouPI-Delivery`, `X-YouPI-Signature: t=<ts>,v2=<hmacSha256Hex>` computed over `${ts}.${rawBody}` on unparsed raw request bytes.
- **Observer Limitation & Explicit Owner Consent:** YouPI-PG V2 does **not** expose automated multi-tenant Gmail OAuth or Android SMS device onboarding endpoints. Do **not** embed `READ_SMS`/`RECEIVE_SMS` into the StayKosh mobile app (`com.hostelhub.mobile`), and never ask owners for Gmail passwords. Bank statement CSV import (`/api/v2/admin/statements/import` -> `handleOwnerYoupiStatementImportPost`) + signed V2 webhooks remain the supported authoritative settlement path.
