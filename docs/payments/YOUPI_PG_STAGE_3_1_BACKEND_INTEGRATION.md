# StayKosh Stage 3.1 — YouPI-PG V2 Backend Integration & Configuration Guide

**Status:** Implemented locally (backend-only); `PAYMENT_GATEWAY_ENABLED` remains **`false`** by default.  
**Migration:** `supabase/migrations/20261206000000_youpi_pg_stage3_1_backend_foundation.sql` *(prepared, not executed against production).*

---

## 1. Environment Variables (Server-Only)

Never prefix gateway credentials, encryption keys, or `SUPABASE_SERVICE_ROLE_KEY` with `NEXT_PUBLIC_`.

| Variable | Required | Purpose & Guardrails |
|---|---|---|
| `PAYMENT_GATEWAY_ENABLED` | Yes (`false` safe default) | Must be `'true'` to enable YouPI order creation, status sync, and webhook processing. All YouPI routes fail closed (`503`) while disabled. |
| `PAYMENT_GATEWAY_PROVIDER` | Yes (`youpi`) | Set to `youpi` (or `youpi-pg`) when routing `/api/payments/create-order`, `/verify`, and `/webhook` to YouPI V2 handlers. |
| `PAYMENT_GATEWAY_MODE` | Optional (`sandbox` \| `live`) | Operational mode indicator passed to `YoupiPaymentGatewayAdapter`. |
| `YOUPI_PG_BASE_URL` | Yes (when enabled) | Origin of the YouPI-PG Payment Core API (`https://...` required in `NODE_ENV=production`). |
| `PAYMENT_CREDENTIALS_ENCRYPTION_KEY` | Yes (when mapping/paying) | 64-character hex string (32 bytes AES-256-GCM master key) used to encrypt/decrypt `payment_gateway_merchants.api_key_encrypted` and `webhook_secret_encrypted`. Missing/weak key fails closed. |
| `PAYMENT_CREDENTIALS_ENCRYPTION_KEY_PREVIOUS` | Optional | Comma-separated 64-hex prior encryption keys supported during zero-downtime key rotation. |
| `YOUPI_ALLOW_INSECURE_HTTP` | Optional (dev/test only) | Allows `http://` only for non-production / localhost testing; blocked in production. |

---

## 2. Multi-Hostel Merchant & Credential Architecture

- **`public.payment_gateway_merchants` (`service_role` only):** Stores one per-owner YouPI merchant mapping (`owner_id -> external_merchant_id`) with encrypted `yp_...` API credential and separate encrypted `whsec_...` webhook secret (+ optional `webhook_secret_previous_encrypted`). Database regex `CHECK` constraints enforce `enc:v1:<iv>:<tag>:<cipher>` ciphertext format so plaintext secrets can never be written.
- **`public.payment_gateway_hostel_accounts` (`service_role` only):** Maps each hostel (`hostel_id`) and verified hostel owner (`owner_id`) to an `external_receiving_account_id` (`ra_...`) under their merchant (`gateway_merchant_id`). A PostgreSQL `BEFORE INSERT OR UPDATE` trigger verifies `hostels.owner_id = NEW.owner_id`, merchant ownership equality, and linked `payment_methods` (`payment_type = 'upi'`, matching `hostel_id` + `owner_id`). Partial unique index `uq_pg_hostel_accounts_single_active` permits at most one active YouPI mapping per hostel while preserving historical deactivated mappings.
- **No Secret Leakage:** Neither `GET /api/owner/payments/youpi-mapping` nor student endpoints return plaintext or ciphertext API keys / webhook secrets.

---

## 3. StayKosh Backend API Routes Added

| Method & Path | Caller Auth | Behavior |
|---|---|---|
| `POST /api/payments/youpi/create-order` | Student session (Cookie or `Bearer <supabase_jwt>`) | Validates student fee ownership, excludes electricity/deposits, computes authoritative remaining rent balance in integer **paise**, ignores client amount/merchant/hostel overrides, reserves row via `init_youpi_gateway_payment_order`, calls YouPI `POST /api/v2/payments/orders`, attaches `ord_...` & Attempt #1. Holds reservation on timeout/5xx. |
| `GET /api/payments/youpi/orders/:orderId/status` | Student or Hostel Owner | Returns current payment/attempt state; with `?sync=true` (default), pulls authoritative status from YouPI V2 and settles **only** if `RECONCILED`. |
| `POST /api/payments/youpi/orders/:orderId/customer-submitted` | Student | Forwards "I Have Paid" (optional UTR/payerVpa) to YouPI `customer-submitted` and sets `PROCESSING` (`reservationHeld = true`), holding local lock even on upstream timeout. |
| `POST /api/payments/youpi/orders/:orderId/retry` | Student | Creates Attempt #N+1 via YouPI `retry` ONLY when prior attempt is `PENDING`, `FAILED`, or `CANCELLED`. Blocks uncertain/held/expired/reconciled orders (`409`). Preserves Attempt #1..#N history in `payment_gateway_attempts`. |
| `POST /api/payments/youpi/orders/:orderId/cancel` | Student | Explicitly cancels `INITIATED` or `PENDING` orders; blocks cancelling uncertain holds. |
| `POST /api/payments/youpi/webhook` | YouPI Outbox (`X-YouPI-Signature` HMAC) | Verifies exact raw body signature (`HMAC-SHA256(secret, "${ts}.${rawBody}")`) via `X-YouPI-Merchant-Id` secret lookup, validates timestamp window (`300s`), `eventVersion: '2.0'`, merchant/hostel/order/currency/paise consistency, deduplicates by `(provider, delivery_id)` / `(provider, provider_event_id)`, ignores regressive out-of-order events, never settles `OBSERVED_SUCCESS`, and settles atomically ONLY on `PAYMENT.RECONCILED`. |
| `GET`, `POST`, `PUT /api/owner/payments/youpi-mapping` | Hostel Owner (`hostels.owner_id === user.id`) | Inspects redacted readiness status (`GET`) or securely stores/rotates encrypted YouPI merchant + hostel receiving-account credentials (`POST`/`PUT`). |

---

## 4. Production Activation Checklist (Not Executed in Stage 3.1)

1. Take a pre-migration snapshot/backup of production Supabase (`pcwlceklvjuddghogfbf`).
2. Review and apply `supabase/migrations/20261206000000_youpi_pg_stage3_1_backend_foundation.sql` in a controlled SQL window and verify `REVOKE`/`GRANT`, CHECK constraints, trigger, and RPC `SECURITY DEFINER` metadata.
3. Generate and set `PAYMENT_CREDENTIALS_ENCRYPTION_KEY` (64 hex chars), `YOUPI_PG_BASE_URL`, `PAYMENT_GATEWAY_PROVIDER=youpi`, while keeping `PAYMENT_GATEWAY_ENABLED=false` until Stage 3.2 UI and merchant onboarding are validated in staging.
