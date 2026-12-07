# Archived Unapplied Draft Migrations

Do **not** move files from this directory back into `supabase/migrations/`, and do **not** record their timestamps in `supabase_migrations.schema_migrations`.

## Archived Files

### `20261030000000_secure_mark_fee_paid_manual.sql`
- **SHA-256:** `e3a0ba4ed46aeab585200c1b062ec720fb3a981d09e2ba34c7a5212624187677`
- **Reason Archived (Stage 3.4):** Superseded unapplied October draft (`-- Status: UNAPPLIED — PROPOSED FOR REVIEW ONLY`). Production Supabase (`pcwlceklvjuddghogfbf`) intentionally never applied this draft and superseded all four functions inside it (`mark_fee_paid_manual`, `create_gateway_payment_order`, `confirm_gateway_payment`, `fail_gateway_payment`) in later migrations (`20261101000000`, `20261202000000`, `20261203000000`, `20261206000001`).
- **Why Removed from `supabase/migrations/`:** Keeping an unapplied `20261030000000` timestamp alongside applied `20261101000000`–`20261206000001` migrations causes root `supabase db push` to abort with `DbPushMissingRemoteError` and risks older SQL overwriting newer production security definitions if pushed with `--include-all`.
- **Preserved Regression References:** `tests/p0-mark-fee-paid-manual.test.ts` and `tests/p0-settlement-hardening.test.ts` were updated in Stage 3.4 to read this exact preserved snapshot from `docs/migrations-archive/`.
