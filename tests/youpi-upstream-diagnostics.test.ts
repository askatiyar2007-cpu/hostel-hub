import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  formatYoupiDiagnosticsSummary,
  YoupiPaymentGatewayAdapter,
  type YoupiUpstreamDiagnostics,
} from '@/lib/payments/youpi-adapter';
import { handleYoupiCreateOrder } from '@/lib/payments/youpi-handlers';
import { encryptMerchantSecret } from '@/lib/payments/credentials-crypto';

const TEST_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const OWNER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const HOSTEL_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const USER_STU = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const PROF_STU = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
const STU_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
const FEE_ID = '11111111-1111-4111-8111-111111111111';
const ALLOC_ID = '55555555-5555-4555-8555-555555555551';
const MERCH_EXT = 'merch_diag_alpha';
const RA_EXT = 'ra_diag_alpha_1';
const SECRET_API_KEY = 'yp_live_supersecret.TOKENVALUE998877665544';
const SECRET_WEBHOOK = 'whsec_supersecret_webhook_signing_key_12345';

function makeValidOrderBody(overrides: Record<string, unknown> = {}) {
  return {
    paymentOrderId: 'ord_diag_001',
    merchantId: MERCH_EXT,
    merchantOrderId: 'SK_DIAG_001',
    status: 'PENDING',
    settlementState: 'NOT_RECONCILED',
    reservationHeld: false,
    isUncertain: false,
    awaitingReconciliation: false,
    canRetry: true,
    canCancel: true,
    amount: '5000.00',
    amountPaise: '500000',
    currency: 'INR',
    clientChannel: 'WEB',
    attemptId: 'att_diag_001',
    upiUri: 'upi://pay?pa=9257266461@ybl&pn=Blue%20Sky&am=5000.00&cu=INR&tr=YP_DIAG_1',
    payeeName: 'Blue Sky',
    checkoutUrl: null,
    activeAttempt: {
      attemptId: 'att_diag_001',
      attemptNumber: 1,
      status: 'PENDING',
      upiTrRef: 'YP_DIAG_1',
      payeeVpa: '9257266461@ybl',
      upiUri: 'upi://pay?pa=9257266461@ybl&pn=Blue%20Sky&am=5000.00&cu=INR&tr=YP_DIAG_1',
      utr: null,
      failureReason: null,
      expiresAt: '2099-01-01T00:05:00.000Z',
      createdAt: '2026-12-20T00:00:00.000Z',
    },
    attemptsCount: 1,
    reconciledAt: null,
    expiresAt: '2099-01-01T00:05:00.000Z',
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

function makeAdapter(
  fetchImpl: typeof fetch,
  events: YoupiUpstreamDiagnostics[],
  extra?: Partial<ConstructorParameters<typeof YoupiPaymentGatewayAdapter>[0]>
) {
  return new YoupiPaymentGatewayAdapter({
    baseUrl: 'https://youpi.example',
    merchantId: MERCH_EXT,
    apiKey: SECRET_API_KEY,
    webhookSecret: SECRET_WEBHOOK,
    mode: 'live',
    timeoutMs: 5000,
    fetchImpl,
    onDiagnostic: (e) => events.push(e),
    ...extra,
  });
}

function makeCreateInput(idemKey = 'idem_diag_1', merchantOrderId = 'SK_DIAG_001') {
  return {
    merchantOrderId,
    amountPaise: 500000n,
    currency: 'INR' as const,
    clientChannel: 'WEB' as const,
    receivingAccountId: RA_EXT,
    idempotencyKey: idemKey,
  };
}

function buildMinimalDbSimulator() {
  const fee = {
    id: FEE_ID,
    student_id: STU_ID,
    allocation_id: ALLOC_ID,
    hostel_id: HOSTEL_ID,
    month_year: '2027-10',
    amount_due: 5000,
    amount: 5000,
    status: 'pending',
    due_date: '2027-10-15',
    paid_date: null as string | null,
  };
  const payments: Array<Record<string, unknown>> = [];
  const auditLogs: Array<{ notes: string; gateway_status: string }> = [];
  const merchId = '99999999-0000-4000-8000-000000000001';
  const accId = '88888888-0000-4000-8000-000000000001';
  const merchantRow = {
    id: merchId,
    owner_id: OWNER_ID,
    provider: 'youpi',
    external_merchant_id: MERCH_EXT,
    api_key_encrypted: encryptMerchantSecret(SECRET_API_KEY),
    webhook_secret_encrypted: encryptMerchantSecret(SECRET_WEBHOOK),
    webhook_secret_previous_encrypted: null,
    credential_key_id: 'yp_live_supersecret',
    credential_environment: 'LIVE',
    is_active: true,
  };
  const accountRow = {
    id: accId,
    hostel_id: HOSTEL_ID,
    owner_id: OWNER_ID,
    gateway_merchant_id: merchId,
    provider: 'youpi',
    external_merchant_id: MERCH_EXT,
    external_receiving_account_id: RA_EXT,
    payee_vpa: '9257266461@ybl',
    payee_name: 'Blue Sky',
    is_active: true,
  };

  function makeTableQuery(table: string) {
    const filters: Array<[string, unknown]> = [];
    const chain = {
      select: () => chain,
      eq: (col: string, val: unknown) => {
        filters.push([col, val]);
        return chain;
      },
      in: (col: string, vals: unknown[]) => {
        filters.push([`${col}__in`, vals]);
        return chain;
      },
      or: () => chain,
      order: () => chain,
      limit: () => chain,
      maybeSingle: async () => {
        if (table === 'profiles') return { data: { id: PROF_STU, user_id: USER_STU, email: 'stu@example.test', phone_number: '9999999999' }, error: null };
        if (table === 'students') return { data: { id: STU_ID, profile_id: PROF_STU }, error: null };
        if (table === 'student_fees') return { data: { ...fee }, error: null };
        if (table === 'hostels') return { data: { id: HOSTEL_ID, owner_id: OWNER_ID, name: 'Blue Sky' }, error: null };
        if (table === 'payment_gateway_hostel_accounts') return { data: { ...accountRow }, error: null };
        if (table === 'payment_gateway_merchants') return { data: { ...merchantRow }, error: null };
        return { data: null, error: null };
      },
      then: (resolve: (v: { data: unknown[]; error: null }) => unknown) => {
        if (table === 'payments') return Promise.resolve(resolve({ data: payments.map((p) => ({ ...p })), error: null }));
        if (table === 'payment_gateway_hostel_accounts') return Promise.resolve(resolve({ data: [{ ...accountRow }], error: null }));
        if (table === 'payment_gateway_merchants') return Promise.resolve(resolve({ data: [{ ...merchantRow }], error: null }));
        return Promise.resolve(resolve({ data: [], error: null }));
      },
    };
    return chain;
  }

  const client = {
    from: (table: string) => makeTableQuery(table),
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name === 'init_youpi_gateway_payment_order') {
        const held = payments.find(
          (p) =>
            p.gateway_reservation_held === true ||
            p.gateway_is_uncertain === true ||
            ['pending', 'pending_verification'].includes(String(p.status))
        );
        if (held) {
          return {
            data: {
              success: false,
              conflict_type: 'active_gateway_order',
              active_payment_id: held.id,
              active_order_id: held.reference_number,
              error: 'An active payment session is already held pending verification for this fee.',
            },
            error: null,
          };
        }
        const newId = `pay_${payments.length + 1}`;
        const row = {
          id: newId,
          student_fees_id: args.p_fee_id,
          fee_id: args.p_fee_id,
          student_id: STU_ID,
          allocation_id: ALLOC_ID,
          hostel_id: HOSTEL_ID,
          amount: 5000,
          amount_paid: 5000,
          amount_paise: String(args.p_amount_paise),
          payment_mode: 'gateway',
          gateway_provider: 'youpi',
          reference_number: String(args.p_tracking_order_id),
          gateway_order_id: String(args.p_tracking_order_id),
          gateway_attempt_id: null,
          idempotency_key: String(args.p_idempotency_key),
          status: 'pending',
          payment_status: 'pending',
          gateway_status: 'INITIATED',
          gateway_settlement_state: 'NOT_RECONCILED',
          gateway_reservation_held: false,
          gateway_is_uncertain: false,
        };
        payments.push(row);
        return {
          data: {
            success: true,
            idempotent_replay: false,
            payment_id: newId,
            reference_number: row.reference_number,
            status: 'pending',
            gateway_status: 'INITIATED',
            gateway_settlement_state: 'NOT_RECONCILED',
            amount_paise: row.amount_paise,
          },
          error: null,
        };
      }
      if (name === 'apply_youpi_gateway_progress_state') {
        const target = payments.find((p) => p.reference_number === args.p_order_id);
        if (!target) return { data: { success: false }, error: null };
        target.gateway_status = String(args.p_gateway_status);
        target.gateway_settlement_state = String(args.p_settlement_state);
        target.gateway_reservation_held = Boolean(args.p_reservation_held);
        target.gateway_is_uncertain = String(args.p_gateway_status) === 'PENDING_VERIFICATION';
        target.status = String(args.p_gateway_status) === 'PENDING_VERIFICATION' ? 'pending_verification' : 'failed';
        target.payment_status = target.status;
        auditLogs.push({
          notes: String(args.p_notes || ''),
          gateway_status: String(args.p_gateway_status),
        });
        return {
          data: {
            success: true,
            gateway_status: target.gateway_status,
            status: target.status,
            reservation_held: target.gateway_reservation_held,
            is_uncertain: target.gateway_is_uncertain,
          },
          error: null,
        };
      }
      return { data: null, error: new Error(`Unexpected RPC: ${name}`) };
    },
  } as unknown as SupabaseClient;

  return { client, fee, payments, auditLogs };
}

describe('YouPI-PG upstream create-order diagnostics & timeout safety', () => {
  beforeEach(() => {
    process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY = TEST_ENC_KEY;
    delete process.env.YOUPI_ALLOWED_PILOT_HOSTEL_IDS;
  });

  it('1. Valid compact JSON responses still succeed cleanly without error diagnostics', async () => {
    const events: YoupiUpstreamDiagnostics[] = [];
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(makeValidOrderBody()), {
        status: 201,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })
    );
    const adapter = makeAdapter(fetchMock as unknown as typeof fetch, events);
    const res = await adapter.createOrderV2(makeCreateInput());

    expect(res.accepted).toBe(true);
    expect(res.outcome).toBe('created');
    expect(res.httpStatus).toBe(201);
    expect(res.order?.paymentOrderId).toBe('ord_diag_001');
    expect(events).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('2. Empty and whitespace-only response bodies are classified as EMPTY_BODY and stay ambiguous', async () => {
    for (const [status, body] of [
      [200, ''],
      [502, '   \n\t '],
    ] as const) {
      const events: YoupiUpstreamDiagnostics[] = [];
      const fetchMock = vi.fn(async () =>
        new Response(body, {
          status,
          headers: { 'content-type': 'application/json', 'content-length': String(body.length) },
        })
      );
      const adapter = makeAdapter(fetchMock as unknown as typeof fetch, events);
      const res = await adapter.createOrderV2(makeCreateInput());

      expect(res.accepted).toBe(false);
      expect(res.outcome).toBe('ambiguous');
      expect(res.errorCode).toBe('MALFORMED_OR_OVERSIZED_RESPONSE');
      expect(res.diagnostics?.errorCategory).toBe('EMPTY_BODY');
      expect(res.diagnostics?.httpStatus).toBe(status);
      expect(res.diagnostics?.contentType).toBe('application/json');
      expect(res.diagnostics?.contentLengthHeader).toBe(body.length);
      expect(res.diagnostics?.bytesRead).toBe(body.length);
      expect(events).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it('3. Invalid JSON (HTML, truncated, array root) classifies as INVALID_JSON while valid JSON failing DTO validation classifies as INVALID_DTO', async () => {
    const cases = [
      { status: 502, ct: 'text/html; charset=utf-8', body: '<html><body>502 Bad Gateway</body></html>', expectedCategory: 'INVALID_JSON' },
      { status: 201, ct: 'application/json', body: '{"paymentOrderId":"ord_trunc"', expectedCategory: 'INVALID_JSON' },
      { status: 200, ct: 'application/json', body: '[1,2,3]', expectedCategory: 'INVALID_JSON' },
      { status: 200, ct: 'application/json', body: '{"unexpected":"shape"}', expectedCategory: 'INVALID_DTO' },
    ];
    for (const c of cases) {
      const events: YoupiUpstreamDiagnostics[] = [];
      const fetchMock = vi.fn(async () =>
        new Response(c.body, {
          status: c.status,
          headers: { 'content-type': c.ct, 'content-length': String(Buffer.byteLength(c.body)) },
        })
      );
      const adapter = makeAdapter(fetchMock as unknown as typeof fetch, events);
      const res = await adapter.createOrderV2(makeCreateInput());

      expect(res.accepted).toBe(false);
      expect(res.outcome).toBe('ambiguous');
      expect(res.errorCode).toBe('MALFORMED_OR_OVERSIZED_RESPONSE');
      expect(res.diagnostics?.errorCategory).toBe(c.expectedCategory);
      expect(res.diagnostics?.httpStatus).toBe(c.status);
      expect(res.diagnostics?.bytesRead).toBe(Buffer.byteLength(c.body));
      expect(res.diagnostics?.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(events).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it('4. Oversized responses are rejected cleanly via Content-Length and streaming cap without buffering unlimited data', async () => {
    // 4a: Oversized Content-Length header rejected before calling getReader()
    const eventsHeader: YoupiUpstreamDiagnostics[] = [];
    const headerStream = new ReadableStream<Uint8Array>({
      pull() {},
    });
    const getReaderSpy = vi.spyOn(headerStream, 'getReader');
    const headerResp = new Response(headerStream, {
      status: 200,
      headers: { 'content-type': 'application/json', 'content-length': String(300 * 1024) },
    });
    const adapterHeader = makeAdapter(
      vi.fn(async () => headerResp) as unknown as typeof fetch,
      eventsHeader
    );
    const resHeader = await adapterHeader.createOrderV2(makeCreateInput());

    expect(resHeader.outcome).toBe('ambiguous');
    expect(resHeader.diagnostics?.errorCategory).toBe('RESPONSE_TOO_LARGE');
    expect(resHeader.diagnostics?.contentLengthHeader).toBe(300 * 1024);
    expect(resHeader.diagnostics?.bytesRead).toBe(0);
    expect(getReaderSpy).not.toHaveBeenCalled();

    // 4b: Streaming body exceeds 256 KB without Content-Length header -> cancelled mid-stream
    const eventsStream: YoupiUpstreamDiagnostics[] = [];
    const cancelSpy = vi.fn();
    let chunksPulled = 0;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(new Uint8Array(100 * 1024).fill(65));
      },
      cancel() {
        cancelSpy();
      },
    });
    const adapterStream = makeAdapter(
      vi.fn(async () =>
        new Response(hugeStream, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      ) as unknown as typeof fetch,
      eventsStream
    );
    const resStream = await adapterStream.createOrderV2(makeCreateInput());

    expect(resStream.outcome).toBe('ambiguous');
    expect(resStream.diagnostics?.errorCategory).toBe('RESPONSE_TOO_LARGE');
    expect(resStream.diagnostics?.bytesRead).toBeLessThanOrEqual(256 * 1024);
    expect(resStream.diagnostics?.bytesRead).toBe(200 * 1024);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(chunksPulled).toBeLessThanOrEqual(4);
  });

  it('5. Mid-stream interruptions are classified as BODY_STREAM_FAILURE with partial bytesRead preserved', async () => {
    const events: YoupiUpstreamDiagnostics[] = [];
    let step = 0;
    const brokenStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        step += 1;
        if (step === 1) {
          controller.enqueue(new TextEncoder().encode('{"partial":'));
        } else {
          controller.error(new TypeError('Socket reset while reading chunk'));
        }
      },
    });
    const adapter = makeAdapter(
      vi.fn(async () =>
        new Response(brokenStream, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      ) as unknown as typeof fetch,
      events
    );
    const res = await adapter.createOrderV2(makeCreateInput());

    expect(res.accepted).toBe(false);
    expect(res.outcome).toBe('ambiguous');
    expect(res.diagnostics?.errorCategory).toBe('BODY_STREAM_FAILURE');
    expect(res.diagnostics?.bytesRead).toBe(11);
    expect(res.diagnostics?.sanitizedErrorName).toBe('TypeError');
    expect(res.internalCause).toBeInstanceOf(TypeError);
  });

  it('6. HTTP error responses with valid JSON preserve safe UPSTREAM_HTTP_ERROR metadata', async () => {
    const events502: YoupiUpstreamDiagnostics[] = [];
    const body502 = JSON.stringify({ error: 'Upstream database unavailable', code: 'DB_UNAVAILABLE' });
    const res502 = await makeAdapter(
      vi.fn(async () =>
        new Response(body502, {
          status: 502,
          headers: { 'content-type': 'application/json', 'content-length': String(body502.length) },
        })
      ) as unknown as typeof fetch,
      events502
    ).createOrderV2(makeCreateInput());

    expect(res502.outcome).toBe('ambiguous');
    expect(res502.httpStatus).toBe(502);
    expect(res502.diagnostics?.errorCategory).toBe('UPSTREAM_HTTP_ERROR');
    expect(res502.diagnostics?.contentType).toBe('application/json');
    expect(res502.diagnostics?.bytesRead).toBe(body502.length);

    const events400: YoupiUpstreamDiagnostics[] = [];
    const body400 = JSON.stringify({ error: 'Invalid receiving account', code: 'NO_RECEIVING_ACCOUNT' });
    const res400 = await makeAdapter(
      vi.fn(async () =>
        new Response(body400, {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      ) as unknown as typeof fetch,
      events400
    ).createOrderV2(makeCreateInput());

    expect(res400.outcome).toBe('definitive_rejection');
    expect(res400.httpStatus).toBe(400);
    expect(res400.diagnostics?.errorCategory).toBe('UPSTREAM_HTTP_ERROR');
  });

  it('7. Both header-phase and mid-body-stream timeouts classify as UPSTREAM_TIMEOUT (never MALFORMED) and stay fail-closed', async () => {
    // 7a: Timeout before headers
    const eventsHeader: YoupiUpstreamDiagnostics[] = [];
    const resHeader = await makeAdapter(
      vi.fn(async () => {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }) as unknown as typeof fetch,
      eventsHeader
    ).createOrderV2(makeCreateInput());

    expect(resHeader.outcome).toBe('ambiguous');
    expect(resHeader.httpStatus).toBe(408);
    expect(resHeader.errorCode).toBe('UPSTREAM_TIMEOUT');
    expect(resHeader.diagnostics?.errorCategory).toBe('UPSTREAM_TIMEOUT');

    // 7b: Timeout mid-body stream (previously misclassified as MALFORMED_OR_OVERSIZED_RESPONSE)
    const eventsBody: YoupiUpstreamDiagnostics[] = [];
    let pushed = false;
    const slowStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!pushed) {
          pushed = true;
          controller.enqueue(new TextEncoder().encode('{"paymentOrderId":'));
        } else {
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'TimeoutError';
          controller.error(err);
        }
      },
    });
    const resBody = await makeAdapter(
      vi.fn(async () =>
        new Response(slowStream, {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      ) as unknown as typeof fetch,
      eventsBody
    ).createOrderV2(makeCreateInput());

    expect(resBody.outcome).toBe('ambiguous');
    expect(resBody.httpStatus).toBe(408);
    expect(resBody.errorCode).toBe('UPSTREAM_TIMEOUT');
    expect(resBody.diagnostics?.errorCategory).toBe('UPSTREAM_TIMEOUT');
    expect(resBody.diagnostics?.httpStatus).toBe(201);
    expect(resBody.diagnostics?.bytesRead).toBe(18);
  });

  it('8. Diagnostic logs redact secrets/PII/UPI URIs/header injection, internalCause is non-enumerable, and telemetry errors never crash payment handling', async () => {
    const events: YoupiUpstreamDiagnostics[] = [];
    const sensitiveBody = `{"bad": "upi://pay?pa=9257266461@ybl&key=${SECRET_API_KEY}&wh=${SECRET_WEBHOOK}&email=victim@example.com&phone=9999999999"`;
    const adapter = makeAdapter(
      vi.fn(async () =>
        new Response(sensitiveBody, {
          status: 502,
          headers: {
            'content-type': `text/html; token=${SECRET_API_KEY}`,
            'x-merchant-key': SECRET_API_KEY,
            authorization: `Bearer ${SECRET_WEBHOOK}`,
          },
        })
      ) as unknown as typeof fetch,
      events
    );
    const res = await adapter.createOrderV2(makeCreateInput());
    const serializedEvent = JSON.stringify(events[0]);
    const serializedResult = JSON.stringify(res);
    const summary = formatYoupiDiagnosticsSummary(events[0]);

    for (const secret of [
      SECRET_API_KEY,
      SECRET_WEBHOOK,
      '9257266461@ybl',
      'upi://pay',
      'victim@example.com',
      '9999999999',
      'TOKENVALUE998877665544',
    ]) {
      expect(serializedEvent).not.toContain(secret);
      expect(serializedResult).not.toContain(secret);
      expect(summary).not.toContain(secret);
    }
    expect(events[0].contentType).toBe('text/html');
    expect(serializedResult).not.toContain('internalCause');
    expect(res.internalCause).toBeDefined();

    // Throwing telemetry callback must NEVER break fail-closed return
    const resilientAdapter = makeAdapter(
      vi.fn(async () => new Response('<html>oops</html>', { status: 503 })) as unknown as typeof fetch,
      events,
      {
        onDiagnostic: () => {
          throw new Error('Telemetry sink exploded');
        },
      }
    );
    const resilientRes = await resilientAdapter.createOrderV2(makeCreateInput());
    expect(resilientRes.outcome).toBe('ambiguous');
    expect(resilientRes.errorCode).toBe('MALFORMED_OR_OVERSIZED_RESPONSE');
    expect(resilientRes.diagnostics?.errorCategory).toBe('INVALID_JSON');
  });

  it('9–11. Ambiguous handler outcomes never retry, block replacement reservations (409), hide diagnostics from students, and never mark rent paid', async () => {
    const { client, fee, payments, auditLogs } = buildMinimalDbSimulator();
    const events: YoupiUpstreamDiagnostics[] = [];
    const htmlBody = '<html>502 Bad Gateway upi://pay?pa=9257266461@ybl</html>';
    const htmlBytes = Buffer.byteLength(htmlBody, 'utf8');
    const fetchMock = vi.fn(async () =>
      new Response(htmlBody, {
        status: 502,
        headers: { 'content-type': 'text/html', 'content-length': String(htmlBytes) },
      })
    );

    const deps = {
      isGatewayEnabled: () => true,
      getAuthUser: async () => ({ id: USER_STU }),
      getServiceClient: () => client,
      getBaseUrl: () => 'https://youpi.example',
      buildAdapter: () => makeAdapter(fetchMock as unknown as typeof fetch, events),
    };

    const firstRes = await handleYoupiCreateOrder(
      new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
        method: 'POST',
        body: JSON.stringify({ fee_id: FEE_ID, idempotencyKey: 'idem_first_attempt' }),
      }),
      deps
    );
    const firstJson = await firstRes.json();

    // (9) Strict single upstream call — zero automatic retries
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(firstRes.status).toBe(502);
    expect(firstJson.code).toBe('MALFORMED_OR_OVERSIZED_RESPONSE');
    expect(firstJson.recoverable).toBe(true);
    // (8) Student HTTP response NEVER contains internal diagnostics or raw upstream data
    expect(firstJson).not.toHaveProperty('diagnostics');
    expect(JSON.stringify(firstJson)).not.toContain('text/html');
    expect(JSON.stringify(firstJson)).not.toContain('INVALID_JSON');
    expect(JSON.stringify(firstJson)).not.toContain('9257266461@ybl');

    // Internal audit log DOES contain sanitized diagnostic scalars
    expect(auditLogs).toHaveLength(1);
    expect(auditLogs[0].notes).toContain('cat=INVALID_JSON');
    expect(auditLogs[0].notes).toContain('status=502');
    expect(auditLogs[0].notes).toContain('ct=text/html');
    expect(auditLogs[0].notes).toContain(`cl=${htmlBytes}`);
    expect(auditLogs[0].notes).toContain(`bytes=${htmlBytes}`);
    expect(auditLogs[0].notes).not.toContain('upi://pay');

    // (11) Rent remains unpaid and reservation stays held in PENDING_VERIFICATION
    expect(fee.status).toBe('pending');
    expect(fee.paid_date).toBeNull();
    expect(payments).toHaveLength(1);
    expect(payments[0].gateway_status).toBe('PENDING_VERIFICATION');
    expect(payments[0].gateway_settlement_state).toBe('NOT_RECONCILED');
    expect(payments[0].gateway_reservation_held).toBe(true);
    expect(payments[0].status).toBe('pending_verification');

    // (10) Attempting to create another order with a new idempotency key is rejected 409 without calling upstream
    const secondRes = await handleYoupiCreateOrder(
      new NextRequest('http://localhost:3000/api/payments/youpi/create-order', {
        method: 'POST',
        body: JSON.stringify({ fee_id: FEE_ID, idempotencyKey: 'idem_second_attempt' }),
      }),
      deps
    );
    expect(secondRes.status).toBe(409);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(payments).toHaveLength(1);
    expect(fee.status).toBe('pending');
  });
});
