// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  GMAIL_OBSERVER_CONSENT_DISCLOSURE,
  parseTransactionNotification,
  SMS_OBSERVER_CONSENT_DISCLOSURE,
  validateStudentUtrInput,
  VERIFICATION_STATUS_LABELS,
} from '@/lib/payments/observer-parser';
import {
  evaluateObservationMatch,
  ingestAndMatchTransactionObservation,
  isObservationWithinPaymentWindow,
  loadStudentUtrCrossCheckForPayments,
  reconcileStudentUtrWithHostelObservations,
  revokeObserverConsentAndPurge,
  type CandidateGatewayPaymentOrder,
} from '@/lib/payments/observer-matching';
import {
  extractEmailBodyIgnoringAttachments,
  handleLocalGmailOAuthCallback,
  pollLocalGmailTransactions,
  startLocalGmailOAuth,
} from '@/lib/payments/gmail-observer';
import {
  handleOwnerYoupiObserversGet,
  handleOwnerYoupiObserversPost,
} from '@/lib/payments/youpi-ui-handlers';
import { OwnerPaymentVerificationSection } from '@/components/owner/OwnerPaymentVerificationSection';

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@/lib/supabase/client', () => ({
  supabase: {
    auth: {
      getSession: vi.fn(async () => ({ data: { session: null } })),
    },
  },
}));

const TEST_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const OWNER_A = '11111111-1111-4111-8111-111111111111';
const OWNER_B = '22222222-2222-4222-8222-222222222222';
const HOSTEL_A = 'e8068a66-a452-4024-86df-118d544eec54';
const HOSTEL_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PAY_1 = '98e224a0-5c2a-4927-b230-ac4e8751d863';
const PAY_2 = '33333333-3333-4333-8333-333333333333';
const FEE_1 = '7cee9921-d3f9-4097-b154-fdb8daa10599';

function buildInMemoryObserverDb(options?: {
  initialOrders?: Array<Record<string, unknown>>;
  initialConnections?: Array<Record<string, unknown>>;
  initialDevices?: Array<Record<string, unknown>>;
  initialObservations?: Array<Record<string, unknown>>;
}) {
  const hostels = [
    { id: HOSTEL_A, owner_id: OWNER_A, name: 'Blue Sky' },
    { id: HOSTEL_B, owner_id: OWNER_B, name: 'Other Hostel' },
  ];
  const mappings = [
    {
      id: '1fe7d51d-f4a6-48c5-a364-ccd029c20ac4',
      hostel_id: HOSTEL_A,
      owner_id: OWNER_A,
      gateway_merchant_id: '3804d98d-2237-49d9-9861-606c730428cc',
      provider: 'youpi',
      external_merchant_id: 'merch_a',
      external_receiving_account_id: 'ra_a',
      payee_vpa: '9257266461@ybl',
      payee_name: 'blue sky',
      is_active: true,
    },
  ];
  const connections: Array<Record<string, unknown>> = [...(options?.initialConnections || [])];
  const oauthStates: Array<Record<string, unknown>> = [];
  const devices: Array<Record<string, unknown>> = [...(options?.initialDevices || [])];
  const observations: Array<Record<string, unknown>> = [...(options?.initialObservations || [])];
  const auditLogs: Array<Record<string, unknown>> = [];
  const gatewayAuditLogs: Array<Record<string, unknown>> = [];
  const orders: Array<Record<string, unknown>> = [...(options?.initialOrders || [])];
  const studentFeesTouched: string[] = [];
  const electricityTouched: string[] = [];

  function tableData(name: string): Array<Record<string, unknown>> {
    switch (name) {
      case 'hostels':
        return hostels;
      case 'payment_gateway_hostel_accounts':
        return mappings;
      case 'payment_observer_connections':
        return connections;
      case 'payment_observer_oauth_states':
        return oauthStates;
      case 'payment_observer_devices':
        return devices;
      case 'payment_transaction_observations':
        return observations;
      case 'payment_observer_consent_logs':
        return auditLogs;
      case 'payment_gateway_audit_logs':
        return gatewayAuditLogs;
      case 'payments':
        return orders;
      default:
        return [];
    }
  }

  function makeChain(tableName: string) {
    if (tableName === 'student_fees') {
      studentFeesTouched.push('touched');
    }
    if (tableName === 'student_electricity_charges') {
      electricityTouched.push('touched');
    }

    const eqFilters: Array<[string, unknown]> = [];
    const inFilters: Array<[string, unknown[]]> = [];
    let isNullCol: string | null = null;
    let orExpr: string | null = null;
    let mode: 'select' | 'insert' | 'upsert' | 'update' | 'delete' = 'select';
    let payload: Record<string, unknown> | null = null;
    let onConflictCols = '';
    let maxRows: number | null = null;

    const filterRows = (rows: Array<Record<string, unknown>>) => {
      let out = rows.filter((r) => {
        for (const [k, v] of eqFilters) {
          if (r[k] !== v) return false;
        }
        for (const [k, vals] of inFilters) {
          if (!vals.includes(r[k])) return false;
        }
        if (isNullCol && r[isNullCol] !== null && r[isNullCol] !== undefined) {
          return false;
        }
        if (orExpr && tableName === 'payment_transaction_observations') {
          const fpMatch = /fingerprint\.eq\.([^,]+)/.exec(orExpr)?.[1];
          const srcMatch = /source\.eq\.([^,]+)/.exec(orExpr)?.[1];
          const extMatch = /external_event_id\.eq\.([^)]+)/.exec(orExpr)?.[1];
          const matchesFp = Boolean(fpMatch && r.fingerprint === fpMatch);
          const matchesExt = Boolean(srcMatch && extMatch && r.source === srcMatch && r.external_event_id === extMatch);
          if (!matchesFp && !matchesExt) return false;
        }
        return true;
      });
      if (maxRows !== null) {
        out = out.slice(0, maxRows);
      }
      return out;
    };

    const exec = async () => {
      const store = tableData(tableName);
      if (mode === 'insert' && payload) {
        const rec = {
          id: payload.id || `${tableName.slice(0, 4)}_${store.length + 1}`,
          created_at: new Date().toISOString(),
          ...payload,
        };
        store.push(rec);
        return { data: [rec], error: null };
      }
      if (mode === 'upsert' && payload) {
        const keys = onConflictCols.split(',').map((s) => s.trim()).filter(Boolean);
        const existingIdx = store.findIndex((r) => keys.every((k) => r[k] === payload![k]));
        if (existingIdx >= 0) {
          Object.assign(store[existingIdx], payload);
          return { data: [store[existingIdx]], error: null };
        }
        const rec = {
          id: payload.id || `${tableName.slice(0, 4)}_${store.length + 1}`,
          created_at: new Date().toISOString(),
          ...payload,
        };
        store.push(rec);
        return { data: [rec], error: null };
      }
      if (mode === 'update' && payload) {
        const matched = filterRows(store);
        for (const r of matched) {
          Object.assign(r, payload);
        }
        return { data: matched, error: null };
      }
      if (mode === 'delete') {
        const matched = filterRows(store);
        const ids = new Set(matched);
        for (let i = store.length - 1; i >= 0; i--) {
          if (ids.has(store[i])) store.splice(i, 1);
        }
        return { data: matched, error: null };
      }
      return { data: filterRows(store), error: null };
    };

    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: (col: string, val: unknown) => {
        eqFilters.push([col, val]);
        return chain;
      },
      in: (col: string, vals: unknown[]) => {
        inFilters.push([col, vals]);
        return chain;
      },
      is: (col: string) => {
        isNullCol = col;
        return chain;
      },
      gt: () => chain,
      or: (expr: string) => {
        orExpr = expr;
        return chain;
      },
      order: () => chain,
      limit: (n: number) => {
        maxRows = n;
        return chain;
      },
      insert: (row: Record<string, unknown>) => {
        mode = 'insert';
        payload = row;
        return chain;
      },
      upsert: (row: Record<string, unknown>, opts?: { onConflict?: string }) => {
        mode = 'upsert';
        payload = row;
        onConflictCols = opts?.onConflict || '';
        return chain;
      },
      update: (row: Record<string, unknown>) => {
        mode = 'update';
        payload = row;
        return chain;
      },
      delete: () => {
        mode = 'delete';
        return chain;
      },
      maybeSingle: async () => {
        const res = await exec();
        return { data: (res.data as Array<Record<string, unknown>>)[0] ?? null, error: null };
      },
      single: async () => {
        const res = await exec();
        return { data: (res.data as Array<Record<string, unknown>>)[0] ?? null, error: null };
      },
      then: (resolve: (val: unknown) => void) => exec().then(resolve),
    };

    return chain;
  }

  return {
    client: {
      from: (tableName: string) => makeChain(tableName),
    } as unknown as SupabaseClient,
    connections,
    oauthStates,
    devices,
    observations,
    auditLogs,
    gatewayAuditLogs,
    orders,
    studentFeesTouched,
    electricityTouched,
  };
}

describe('Real Gmail + Android SMS Payment Observers & Verification Security', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY = TEST_ENC_KEY;
    delete process.env.GOOGLE_OAUTH_CLIENT_ID;
    delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    delete process.env.GOOGLE_OAUTH_REDIRECT_URI;
  });

  it('1. SMS parser extracts genuine credit notifications, handles missing UTR, strips balance, and rejects OTPs/chats/debits', () => {
    // Valid credit SMS with UTR and YPI tr ref
    const creditWithUtr = parseTransactionNotification({
      source: 'ANDROID_SMS',
      sender: 'VM-HDFCBK',
      text: 'Rs. 1.00 credited to a/c **1234 on 13-12-26 by UPI Ref no 434890123456 YPIMERCH9MXMA32WO477C099E5747 (Avl Bal Rs 15,000.00)',
      receivedAt: '2026-12-13T20:11:00Z',
    });
    expect(creditWithUtr.accepted).toBe(true);
    if (creditWithUtr.accepted) {
      expect(creditWithUtr.parsed.amountPaise).toBe(100n); // Did NOT confuse Rs 15,000 Avl Bal!
      expect(creditWithUtr.parsed.utrNormalized).toBe('434890123456');
      expect(creditWithUtr.parsed.upiTrRef).toBe('YPIMERCH9MXMA32WO477C099E5747');
      expect(creditWithUtr.parsed.senderOrBank).toBe('HDFCBK');
      expect(creditWithUtr.parsed.direction).toBe('CREDIT');
    }

    // Valid credit SMS WITHOUT UTR (banks sometimes omit UTR in short alerts)
    const creditMissingUtr = parseTransactionNotification({
      source: 'ANDROID_SMS',
      sender: 'JD-SBIUPI',
      text: 'Dear Customer, Rs 5000.00 credited to your A/c X4321 via UPI on 13Dec26. Avl Bal Rs 25000.00.',
      receivedAt: '2026-12-13T20:12:00Z',
    });
    expect(creditMissingUtr.accepted).toBe(true);
    if (creditMissingUtr.accepted) {
      expect(creditMissingUtr.parsed.amountPaise).toBe(500000n);
      expect(creditMissingUtr.parsed.utrNormalized).toBeNull();
    }

    // OTP rejection (must NEVER parse or store)
    const otpMsg = parseTransactionNotification({
      source: 'ANDROID_SMS',
      sender: 'VK-HDFCBK',
      text: 'Your OTP for UPI payment of Rs 5000 is 482910. Do not share OTP with anyone.',
    });
    expect(otpMsg).toEqual({ accepted: false, reason: 'IGNORED_OTP_OR_SENSITIVE' });

    // Personal chat rejection
    const personalMsg = parseTransactionNotification({
      source: 'ANDROID_SMS',
      sender: '+919876543210',
      text: 'Hey received Rs 5000 from my roommate yesterday',
    });
    expect(personalMsg.accepted).toBe(false);

    // Outgoing debit rejection
    const debitMsg = parseTransactionNotification({
      source: 'ANDROID_SMS',
      sender: 'AX-ICICIB',
      text: 'Acct XX9911 debited with INR 500.00 on 13-Dec-26 via UPI.',
    });
    expect(debitMsg).toEqual({ accepted: false, reason: 'IGNORED_DEBIT_OR_FAILED' });

    // Real Indian bank formats (SBI Refno, Kotak, concatenated AvlBal)
    const sbiSms = parseTransactionNotification({
      source: 'ANDROID_SMS',
      sender: 'JK-SBIUPI',
      text: 'Dear UPI user A/C X1234 credited by Rs 1.00 on date 17Dec26 trf to SHUBHAM Refno 635198765432. AvlBal:Rs.420.50',
      receivedAt: '2026-12-17T16:50:59Z',
    });
    expect(sbiSms.accepted).toBe(true);
    if (sbiSms.accepted) {
      expect(sbiSms.parsed.amountPaise).toBe(100n);
      expect(sbiSms.parsed.utrNormalized).toBe('635198765432');
      expect(sbiSms.parsed.senderOrBank).toBe('SBIUPI');
    }
  });

  it('2. Gmail parser enforces authorized bank sender domain, ignores attachments completely, and ignores OTP emails', () => {
    // Email payload with a text attachment that must be ignored + text/plain transaction body
    const extracted = extractEmailBodyIgnoringAttachments({
      mimeType: 'multipart/mixed',
      parts: [
        {
          mimeType: 'text/plain',
          body: { data: Buffer.from('INR 1.00 credited to your A/c **1234. UPI Ref 434811223344.').toString('base64url') },
        },
        {
          mimeType: 'application/pdf',
          filename: 'statement.pdf',
          body: { data: Buffer.from('FAKE_ATTACHMENT_TEXT Rs 99999').toString('base64url') },
        },
      ],
    });
    expect(extracted).toContain('INR 1.00 credited');
    expect(extracted).not.toContain('FAKE_ATTACHMENT_TEXT');

    const blockedDomain = parseTransactionNotification({
      source: 'GMAIL',
      sender: 'spoof@random-gmail-attacker.com',
      subject: 'Payment received Rs 1.00',
      text: 'INR 1.00 credited UTR 434811223344',
      enforceBankDomain: true,
    });
    expect(blockedDomain).toEqual({ accepted: false, reason: 'UNAUTHORIZED_SENDER_DOMAIN' });

    const validBankMail = parseTransactionNotification({
      source: 'GMAIL',
      sender: 'HDFC Alerts <alerts@hdfcbank.net>',
      subject: 'UPI Credit Alert: Rs. 1.00 credited',
      text: 'Rs. 1.00 credited to your account via UPI to VPA 9257266461@ybl. UTR: 434890123456',
      receivedAt: '2026-12-13T20:11:30Z',
    });
    expect(validBankMail.accepted).toBe(true);
    if (validBankMail.accepted) {
      expect(validBankMail.parsed.receivingVpa).toBe('9257266461@ybl');
      expect(validBankMail.parsed.utrNormalized).toBe('434890123456');
    }
  });

  it('3–9. Matching engine handles exact match, wrong amount, wrong VPA, missing UTR, ambiguity, conflict, and replay cleanly without marking rent paid', () => {
    const baseOrder: CandidateGatewayPaymentOrder = {
      paymentId: PAY_1,
      feeId: FEE_1,
      hostelId: HOSTEL_A,
      paymentReference: 'SK_7CEE9921_MXMA323X_797094',
      gatewayOrderId: 'ord_e92e52b5bd1046a0a6999ee1d0befa6a',
      gatewayAttemptId: 'att_0683eccdf7434e2c9863a1e19afa5205',
      gatewayStatus: 'PENDING_VERIFICATION',
      gatewaySettlementState: 'NOT_RECONCILED',
      localStatus: 'pending_verification',
      amountPaise: 100n,
      upiTrRef: 'YPIMERCH9MXMA32WO477C099E5747',
      utr: null,
      createdAt: '2026-12-13T20:10:22Z',
    };

    const parseCredit = (text: string) => {
      const res = parseTransactionNotification({
        source: 'ANDROID_SMS',
        sender: 'HDFCBK',
        text,
        receivedAt: '2026-12-13T20:11:10Z',
      });
      if (!res.accepted) throw new Error('Expected parsed message');
      return res.parsed;
    };

    // A. Exact tr ref + Rs 1 -> AWAITING_AUTHORITATIVE_VERIFICATION (provisionalOnly: true!)
    const exactMatch = evaluateObservationMatch({
      parsed: parseCredit('Rs 1.00 credited to VPA 9257266461@ybl. UTR 434890123456 Ref YPIMERCH9MXMA32WO477C099E5747'),
      expectedReceivingVpa: '9257266461@ybl',
      hostelOrders: [baseOrder],
    });
    expect(exactMatch.verificationStatus).toBe('AWAITING_AUTHORITATIVE_VERIFICATION');
    expect(exactMatch.provisionalOnly).toBe(true);
    expect(exactMatch.matchedOrder?.paymentId).toBe(PAY_1);

    // B. Incorrect amount -> REJECTED_DUPLICATE_MISMATCH
    const wrongAmount = evaluateObservationMatch({
      parsed: parseCredit('Rs 50.00 credited Ref YPIMERCH9MXMA32WO477C099E5747'),
      expectedReceivingVpa: '9257266461@ybl',
      hostelOrders: [baseOrder],
    });
    expect(wrongAmount.verificationStatus).toBe('REJECTED_DUPLICATE_MISMATCH');
    expect(wrongAmount.conflicting).toBe(true);

    // C. Incorrect receiving account VPA -> REJECTED_DUPLICATE_MISMATCH
    const wrongVpa = evaluateObservationMatch({
      parsed: parseCredit('Rs 1.00 credited to VPA attacker@okaxis UTR 434890123456'),
      expectedReceivingVpa: '9257266461@ybl',
      hostelOrders: [baseOrder],
    });
    expect(wrongVpa.matchReason).toBe('RECEIVING_ACCOUNT_VPA_MISMATCH');
    expect(wrongVpa.verificationStatus).toBe('REJECTED_DUPLICATE_MISMATCH');

    // D. Missing UTR single candidate -> POSSIBLE_PAYMENT_MATCH (never settles!)
    const missingUtr = evaluateObservationMatch({
      parsed: parseCredit('Rs 1.00 credited to your A/c **1234 via UPI.'),
      expectedReceivingVpa: '9257266461@ybl',
      hostelOrders: [baseOrder],
    });
    expect(missingUtr.verificationStatus).toBe('POSSIBLE_PAYMENT_MATCH');
    expect(missingUtr.matchReason).toBe('AMOUNT_MATCH_MISSING_UTR_REQUIRES_BANK_STATEMENT');
    expect(missingUtr.provisionalOnly).toBe(true);

    // E. Ambiguous concurrent orders sharing amount -> REJECTED_DUPLICATE_MISMATCH
    const concurrentOrders = [
      baseOrder,
      { ...baseOrder, paymentId: PAY_2, paymentReference: 'SK_SECOND', upiTrRef: 'YPISECOND99' },
    ];
    const ambiguous = evaluateObservationMatch({
      parsed: parseCredit('Rs 1.00 credited to your A/c **1234 via UPI.'),
      expectedReceivingVpa: '9257266461@ybl',
      hostelOrders: concurrentOrders,
    });
    expect(ambiguous.verificationStatus).toBe('REJECTED_DUPLICATE_MISMATCH');
    expect(ambiguous.matchReason).toContain('AMBIGUOUS_MULTIPLE_CONCURRENT_ORDERS');

    // F. Conflicting UTR observations on same candidate order -> REJECTED_DUPLICATE_MISMATCH
    const conflicting = evaluateObservationMatch({
      parsed: parseCredit('Rs 1.00 credited via UPI UTR 999888777666'),
      expectedReceivingVpa: '9257266461@ybl',
      hostelOrders: [baseOrder],
      existingObservations: [
        {
          id: 'obs_prev',
          utr: '434890123456',
          matchedPaymentId: PAY_1,
          verificationStatus: 'AWAITING_AUTHORITATIVE_VERIFICATION',
        },
      ],
    });
    expect(conflicting.verificationStatus).toBe('REJECTED_DUPLICATE_MISMATCH');
    expect(conflicting.matchReason).toBe('CONFLICTING_UTR_OBSERVATIONS_DETECTED');

    // G. Replay attack: UTR already settled on PAY_2 cannot settle PAY_1!
    const replay = evaluateObservationMatch({
      parsed: parseCredit('Rs 1.00 credited Ref YPIMERCH9MXMA32WO477C099E5747 UTR 434890123456'),
      expectedReceivingVpa: '9257266461@ybl',
      hostelOrders: [
        baseOrder,
        {
          ...baseOrder,
          paymentId: PAY_2,
          gatewayStatus: 'RECONCILED',
          gatewaySettlementState: 'RECONCILED',
          utr: '434890123456',
          upiTrRef: 'YPI_SETTLED',
        },
      ],
    });
    expect(replay.verificationStatus).toBe('REJECTED_DUPLICATE_MISMATCH');
    expect(replay.matchReason).toBe('REPLAY_UTR_ALREADY_BOUND_TO_ANOTHER_ORDER');
  });

  it('10–15. Enforces auth/hostel isolation, duplicate deduplication, Gmail OAuth expiry, consent revocation & electricity isolation', async () => {
    const db = buildInMemoryObserverDb({
      initialOrders: [
        {
          id: PAY_1,
          student_fees_id: FEE_1,
          fee_id: FEE_1,
          hostel_id: HOSTEL_A,
          payment_mode: 'gateway',
          gateway_provider: 'youpi',
          reference_number: 'SK_7CEE9921_MXMA323X_797094',
          gateway_order_id: 'ord_e92e52b5bd1046a0a6999ee1d0befa6a',
          gateway_status: 'PENDING_VERIFICATION',
          gateway_settlement_state: 'NOT_RECONCILED',
          status: 'pending_verification',
          amount: 1,
          amount_paise: 100,
          gateway_upi_tr_ref: 'YPIMERCH9MXMA32WO477C099E5747',
          created_at: '2026-12-13T20:10:22Z',
        },
      ],
    });

    // Unauthorized access rejected 401
    const unauthRes = await handleOwnerYoupiObserversGet(
      new NextRequest(`https://staykosh-phi.vercel.app/api/owner/payments/youpi-observers?hostelId=${HOSTEL_A}`),
      { getAuthUser: async () => null, getServiceClient: () => db.client }
    );
    expect(unauthRes.status).toBe(401);

    // Cross-owner (OWNER_B trying HOSTEL_A) rejected 403
    const crossOwnerRes = await handleOwnerYoupiObserversPost(
      new NextRequest('https://staykosh-phi.vercel.app/api/owner/payments/youpi-observers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostelId: HOSTEL_A, action: 'grant_consent', observerType: 'ANDROID_SMS', consentAccepted: true }),
      }),
      { getAuthUser: async () => ({ id: OWNER_B }), getServiceClient: () => db.client }
    );
    expect(crossOwnerRes.status).toBe(403);

    // Disallowed Android notification package rejected 403
    await handleOwnerYoupiObserversPost(
      new NextRequest('https://staykosh-phi.vercel.app/api/owner/payments/youpi-observers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostelId: HOSTEL_A,
          action: 'android_register_device',
          consentAccepted: true,
          deviceKey: 'dev_test_001',
          deviceName: 'Pixel Owner',
          permissionStatus: 'CONNECTED',
        }),
      }),
      { getAuthUser: async () => ({ id: OWNER_A }), getServiceClient: () => db.client }
    );
    expect(db.devices.length).toBe(1);

    const disallowedPkgRes = await handleOwnerYoupiObserversPost(
      new NextRequest('https://staykosh-phi.vercel.app/api/owner/payments/youpi-observers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostelId: HOSTEL_A,
          action: 'android_ingest_event',
          signalKind: 'NOTIFICATION',
          packageName: 'com.evil.untrusted',
          text: 'Rs 1.00 credited',
        }),
      }),
      { getAuthUser: async () => ({ id: OWNER_A }), getServiceClient: () => db.client }
    );
    expect(disallowedPkgRes.status).toBe(403);

    // Real SMS event ingestion + duplicate check (same event ingested twice -> second is duplicate!)
    const parsed = parseTransactionNotification({
      source: 'ANDROID_SMS',
      sender: 'HDFCBK',
      text: 'Rs 1.00 credited UTR 434890123456 YPIMERCH9MXMA32WO477C099E5747',
      receivedAt: '2026-12-13T20:11:10Z',
    });
    if (!parsed.accepted) throw new Error('Expected parsed');

    const firstIngest = await ingestAndMatchTransactionObservation(db.client, {
      hostelId: HOSTEL_A,
      ownerId: OWNER_A,
      source: 'ANDROID_SMS',
      externalEventId: 'sms_evt_1',
      parsed: parsed.parsed,
      expectedReceivingVpa: '9257266461@ybl',
    });
    expect(firstIngest.duplicate).toBe(false);
    expect(firstIngest.match.verificationStatus).toBe('AWAITING_AUTHORITATIVE_VERIFICATION');

    const dupIngest = await ingestAndMatchTransactionObservation(db.client, {
      hostelId: HOSTEL_A,
      ownerId: OWNER_A,
      source: 'ANDROID_SMS',
      externalEventId: 'sms_evt_1',
      parsed: parsed.parsed,
      expectedReceivingVpa: '9257266461@ybl',
    });
    expect(dupIngest.duplicate).toBe(true);

    // Cross-minute-boundary deduplication: same UTR + amount + source at next minute must also dedupe
    const nextMinuteParsed = parseTransactionNotification({
      source: 'ANDROID_SMS',
      sender: 'HDFCBK',
      text: 'Rs 1.00 credited UTR 434890123456 YPIMERCH9MXMA32WO477C099E5747',
      receivedAt: '2026-12-13T20:12:02Z',
    });
    if (!nextMinuteParsed.accepted) throw new Error('Expected parsed');
    const crossMinuteDup = await ingestAndMatchTransactionObservation(db.client, {
      hostelId: HOSTEL_A,
      ownerId: OWNER_A,
      source: 'ANDROID_SMS',
      externalEventId: 'sms_evt_2_inbox_scan',
      parsed: nextMinuteParsed.parsed,
      expectedReceivingVpa: '9257266461@ybl',
    });
    expect(crossMinuteDup.duplicate).toBe(true);

    expect(db.observations.length).toBe(1);
    expect(db.studentFeesTouched.length).toBe(0); // NEVER marks student_fees paid!
    expect(db.electricityTouched.length).toBe(0); // NEVER touches student_electricity_charges!

    // Local Gmail OAuth full connect + encrypted token + expired token handling + revocation
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'google_client_id_test';
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'google_client_secret_test';
    process.env.GOOGLE_OAUTH_REDIRECT_URI = 'https://staykosh-phi.vercel.app/api/owner/payments/observers/gmail/callback';

    // Without Gmail consent, OAuth start fails closed
    await expect(
      startLocalGmailOAuth(db.client, { hostelId: HOSTEL_A, ownerId: OWNER_A })
    ).rejects.toThrow(/consent/i);

    // Grant Gmail consent -> start OAuth -> complete callback with mock Google token endpoint
    db.connections.push({
      hostel_id: HOSTEL_A,
      owner_id: OWNER_A,
      observer_type: 'GMAIL',
      consent_granted: true,
      status: 'DISCONNECTED',
    });
    const started = await startLocalGmailOAuth(db.client, {
      hostelId: HOSTEL_A,
      ownerId: OWNER_A,
      returnUrl: 'https://staykosh-phi.vercel.app/owner/payments',
    });
    const stateParam = new URL(started.authorizationUrl).searchParams.get('state');
    expect(stateParam).toBeTruthy();

    const callbackFetch = vi.fn(async (url: RequestInfo | URL) => {
      const s = String(url);
      if (s.includes('oauth2.googleapis.com/token')) {
        return new Response(
          JSON.stringify({
            access_token: 'goog_acc_123',
            refresh_token: '1//goog_refresh_secret_value_abc',
            scope: 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/userinfo.email',
            expires_in: 3600,
          }),
          { status: 200 }
        );
      }
      if (s.includes('userinfo')) {
        return new Response(JSON.stringify({ email: 'shubham.owner@gmail.com' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const cbRes = await handleLocalGmailOAuthCallback(db.client, {
      code: 'auth_code_123',
      state: stateParam,
      fetchImpl: callbackFetch as unknown as typeof fetch,
    });
    expect(cbRes.connected).toBe(true);
    expect(cbRes.connectedEmail).toBe('shubham.owner@gmail.com');

    const gmailConnRow = db.connections.find((c) => c.observer_type === 'GMAIL')!;
    expect(String(gmailConnRow.encrypted_refresh_token)).toMatch(/^enc:v1:/);
    expect(String(gmailConnRow.encrypted_refresh_token)).not.toContain('goog_refresh_secret_value_abc');

    // Secrets NEVER appear in owner GET response
    const ownerGet = await handleOwnerYoupiObserversGet(
      new NextRequest(`https://staykosh-phi.vercel.app/api/owner/payments/youpi-observers?hostelId=${HOSTEL_A}`),
      { getAuthUser: async () => ({ id: OWNER_A }), getServiceClient: () => db.client }
    );
    const ownerGetText = await ownerGet.text();
    expect(ownerGetText).not.toContain('goog_refresh_secret_value_abc');
    expect(ownerGetText).not.toContain('enc:v1:');

    // Simulate expired/revoked refresh token during poll -> transitions cleanly to TOKEN_EXPIRED
    const expiredPoll = await pollLocalGmailTransactions(db.client, {
      hostelId: HOSTEL_A,
      ownerId: OWNER_A,
      expectedReceivingVpa: '9257266461@ybl',
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })) as unknown as typeof fetch,
    });
    expect(expiredPoll.polled).toBe(false);
    expect(expiredPoll.status).toBe('TOKEN_EXPIRED');

    // Revoke consent -> clears encrypted token, revokes device, records CONSENT_REVOKED audit
    await revokeObserverConsentAndPurge(db.client, {
      hostelId: HOSTEL_A,
      ownerId: OWNER_A,
      observerType: 'GMAIL',
      purgeUnmatchedObservations: true,
    });
    const afterRevokeGmailRow = db.connections.find((c) => c.observer_type === 'GMAIL')!;
    expect(afterRevokeGmailRow.encrypted_refresh_token).toBeNull();
    expect(afterRevokeGmailRow.consent_granted).toBe(false);
  });

  it('16. Renders OwnerPaymentVerificationSection cleanly with statuses, observation counters, table, and consent disclosure flow', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u.includes('/api/owner/payments/youpi-observers')) {
          return new Response(
            JSON.stringify({
              hostelId: HOSTEL_A,
              gmail: {
                oauthConfigured: false,
                connection: { oauthStatus: 'DISCONNECTED', connectedEmail: null },
              },
              android: { devices: [] },
              overview: {
                observerSchemaReady: true,
                smsObserverStatus: 'PERMISSION_REQUIRED',
                gmailObserverStatus: 'TOKEN_EXPIRED',
                lastSuccessfulObservationAt: '2026-12-13T20:11:10Z',
                lastSmsScanAt: null,
                lastGmailSyncAt: '2026-12-13T20:12:00Z',
                metrics: {
                  detectedCount: 2,
                  matchedCount: 1,
                  unmatchedCount: 1,
                  duplicateCount: 1,
                  mismatchCount: 0,
                },
                consents: {
                  sms: { granted: true, grantedAt: '2026-12-13T20:00:00Z', revokedAt: null, version: '2026-12-v1' },
                  gmail: { granted: false, grantedAt: null, revokedAt: null, version: null },
                },
                disclosures: {
                  sms: SMS_OBSERVER_CONSENT_DISCLOSURE,
                  gmail: GMAIL_OBSERVER_CONSENT_DISCLOSURE,
                },
                observations: [
                  {
                    id: 'obs_1',
                    source: 'ANDROID_SMS',
                    externalEventId: 'sms_1',
                    fingerprint: 'fp_1',
                    amountPaise: '100',
                    amountRupees: '1.00',
                    direction: 'CREDIT',
                    utr: '434890123456',
                    upiTrRef: 'YPIMERCH9MXMA32WO477C099E5747',
                    senderOrBank: 'HDFCBK',
                    receivingVpa: '9257266461@ybl',
                    observedAt: '2026-12-13T20:11:10Z',
                    ingestedAt: '2026-12-13T20:18:00Z',
                    paymentReference: 'SK_7CEE9921_MXMA323X_797094',
                    matchedPaymentId: PAY_1,
                    matchedFeeId: FEE_1,
                    verificationStatus: 'AWAITING_AUTHORITATIVE_VERIFICATION',
                    verificationStatusLabel: VERIFICATION_STATUS_LABELS.AWAITING_AUTHORITATIVE_VERIFICATION,
                    matchReason: 'EXACT_TR_AND_AMOUNT_PROVISIONAL',
                    isDuplicate: false,
                    provisionalOnly: true,
                  },
                ],
                authoritativeMatchesCount: 0,
                awaitingAuthoritativeCount: 1,
              },
            }),
            { status: 200 }
          );
        }
        return new Response('{}', { status: 404 });
      })
    );

    render(<OwnerPaymentVerificationSection hostels={[{ id: HOSTEL_A, name: 'Blue Sky' }]} />);

    await waitFor(() => {
      expect(screen.getByTestId('sms-observer-status-badge')).toHaveTextContent('Permission Required');
      expect(screen.getByTestId('gmail-observer-status-badge')).toHaveTextContent('Expired');
    });

    expect(screen.getByText('SK_7CEE9921_MXMA323X_797094')).toBeInTheDocument();
    expect(screen.getByText('₹1.00')).toBeInTheDocument();
    expect(screen.getByText('434890123456')).toBeInTheDocument();
    expect(screen.getByText('SMS')).toBeInTheDocument();
    expect(screen.getByText(/Ingested:/i)).toBeInTheDocument();
    expect(screen.getByText('Awaiting Authoritative Verification')).toBeInTheDocument();

    // Opening Gmail consent modal displays exact scope & exclusion disclosures
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Review Gmail Setup & Consent/i }));
    });
    expect(screen.getByText(/Gmail Payment Email Observation Consent/i)).toBeInTheDocument();
    expect(screen.getByText(/OTP emails, verification codes, passwords/i)).toBeInTheDocument();
  });

  it('17. Additive SQL migration enables strict RLS, service_role-only grants, and zero electricity table mutations', () => {
    const sqlPath = path.join(
      process.cwd(),
      'supabase',
      'migrations',
      '20261214000000_payment_observers_and_matching.sql'
    );
    const sql = fs.readFileSync(sqlPath, 'utf8');
    expect(sql).toContain('ENABLE ROW LEVEL SECURITY');
    expect(sql).toContain('REVOKE ALL PRIVILEGES ON TABLE public.payment_observer_connections FROM PUBLIC, anon, authenticated');
    expect(sql).toContain('GRANT ALL PRIVILEGES ON TABLE public.payment_transaction_observations TO service_role');
    expect(sql).toContain('SET search_path = \'\'');
    expect(sql).not.toMatch(/\b(INSERT INTO|UPDATE|DELETE FROM|ALTER TABLE)\s+(?:public\.)?student_electricity_charges\b/i);
  });

  it('18. Cross-verifies student-entered UTR against bank SMS in both event orders, rejects missing/mismatched UTRs & out-of-window signals without settling fees', async () => {
    expect(validateStudentUtrInput(' 6123-4567 8901 ')).toEqual({
      valid: true,
      normalized: '612345678901',
    });
    expect(validateStudentUtrInput('1234').valid).toBe(false);
    expect(validateStudentUtrInput('PAIDTODAY').valid).toBe(false);
    expect(isObservationWithinPaymentWindow('2026-12-15T10:00:00Z', '2026-12-17T10:00:00Z')).toBe(false);

    const orderCreatedAt = '2026-12-17T17:30:00.000Z';
    const obsTime = '2026-12-17T17:31:15.000Z';

    const db = buildInMemoryObserverDb({
      initialOrders: [
        {
          id: PAY_1,
          student_fees_id: FEE_1,
          fee_id: FEE_1,
          hostel_id: HOSTEL_A,
          student_id: 'stu_gotiya',
          payment_mode: 'gateway',
          gateway_provider: 'youpi',
          reference_number: 'SK_PILOT2_001',
          gateway_order_id: 'ord_pilot2_001',
          gateway_status: 'PROCESSING',
          gateway_settlement_state: 'NOT_RECONCILED',
          status: 'pending_verification',
          amount: 1,
          amount_paise: 100,
          created_at: orderCreatedAt,
        },
        {
          id: PAY_2,
          student_fees_id: 'fee_pilot_other',
          fee_id: 'fee_pilot_other',
          hostel_id: HOSTEL_A,
          student_id: 'stu_other',
          payment_mode: 'gateway',
          gateway_provider: 'youpi',
          reference_number: 'SK_PILOT2_002',
          gateway_order_id: 'ord_pilot2_002',
          gateway_status: 'PROCESSING',
          gateway_settlement_state: 'NOT_RECONCILED',
          status: 'pending_verification',
          amount: 1,
          amount_paise: 100,
          created_at: orderCreatedAt,
        },
      ],
    });

    // A) Bank SMS arrives FIRST before student submits UTR (₹1 credit + UTR 635199887766)
    const parsedSms = parseTransactionNotification({
      source: 'ANDROID_SMS',
      sender: 'JD-SBIUPI',
      text: 'Dear UPI user A/C X1234 credited by Rs.1.00 on 17Dec26 Ref:635199887766. AvlBal:Rs.500.00',
      receivedAt: obsTime,
    });
    expect(parsedSms.accepted).toBe(true);
    if (!parsedSms.accepted) return;
    expect(parsedSms.parsed.utrNormalized).toBe('635199887766');

    const firstIngest = await ingestAndMatchTransactionObservation(db.client, {
      hostelId: HOSTEL_A,
      ownerId: OWNER_A,
      source: 'ANDROID_SMS',
      externalEventId: 'sms_pilot2_1',
      parsed: parsedSms.parsed,
      expectedReceivingVpa: '9257266461@ybl',
    });
    expect(firstIngest.duplicate).toBe(false);

    // Clear initial match when multiple orders existed so unmatched row still holds exact UTR, OR re-test direct reconciliation cleanly
    await db.client.from('payment_transaction_observations').update({
      matched_payment_id: null,
      matched_fee_id: null,
      verification_status: 'NOTIFICATION_DETECTED',
    }).eq('id', firstIngest.observation!.id);

    const matchedCross = await reconcileStudentUtrWithHostelObservations(db.client, {
      payment: {
        id: PAY_1,
        feeId: FEE_1,
        hostelId: HOSTEL_A,
        studentId: 'stu_gotiya',
        paymentReference: 'SK_PILOT2_001',
        gatewayOrderId: 'ord_pilot2_001',
        amountPaise: 100n,
        gatewayStatus: 'PROCESSING',
        gatewaySettlementState: 'NOT_RECONCILED',
        createdAt: orderCreatedAt,
      },
      studentSubmittedUtr: '635199887766',
      submittedAt: '2026-12-17T17:32:00.000Z',
      expectedReceivingVpa: '9257266461@ybl',
    });

    expect(matchedCross.status).toBe('SMS_MATCHED');
    expect(matchedCross.studentSubmittedUtr).toBe('635199887766');
    expect(matchedCross.maskedTransactionRef).toBe('63******7766');
    expect(matchedCross.provisionalOnly).toBe(true);
    expect(db.studentFeesTouched.length).toBe(0);
    expect(db.electricityTouched.length).toBe(0);

    // B) Forward flow: PAY_2 submits UTR FIRST -> later SMS arrives WITHOUT UTR -> must NOT claim SMS_MATCHED!
    db.gatewayAuditLogs.push({
      payment_id: PAY_2,
      action: 'STUDENT_UTR_SUBMITTED',
      details: { studentSubmittedUtr: '635199000111', submittedAt: '2026-12-17T17:33:00.000Z' },
      created_at: '2026-12-17T17:33:00.000Z',
    });
    const waitingMap = await loadStudentUtrCrossCheckForPayments(db.client, [
      { paymentId: PAY_2, hostelId: HOSTEL_A, amountPaise: 100n, gatewayStatus: 'PROCESSING' },
    ]);
    expect(waitingMap.get(PAY_2)?.status).toBe('WAITING_FOR_SMS');

    await db.client.from('payment_transaction_observations').insert({
      hostel_id: HOSTEL_A,
      owner_id: OWNER_A,
      source: 'ANDROID_SMS',
      external_event_id: 'sms_no_utr_2',
      fingerprint: 'fp_no_utr_2',
      amount_paise: '100',
      currency: 'INR',
      direction: 'CREDIT',
      utr_normalized: null,
      observed_at: '2026-12-17T17:33:20.000Z',
      matched_payment_id: PAY_2,
      matched_fee_id: 'fee_pilot_other',
      verification_status: 'POSSIBLE_PAYMENT_MATCH',
      is_duplicate: false,
      provisional_only: true,
    });
    const missingUtrMap = await loadStudentUtrCrossCheckForPayments(db.client, [
      { paymentId: PAY_2, hostelId: HOSTEL_A, amountPaise: 100n, gatewayStatus: 'PROCESSING' },
    ]);
    expect(missingUtrMap.get(PAY_2)?.status).toBe('SMS_MISSING_UTR');

    // C) Mismatched UTR detected -> rejected as UTR_MISMATCH
    const mismatchRes = await reconcileStudentUtrWithHostelObservations(db.client, {
      payment: {
        id: PAY_1,
        feeId: FEE_1,
        hostelId: HOSTEL_A,
        studentId: 'stu_gotiya',
        paymentReference: 'SK_PILOT2_001',
        gatewayOrderId: 'ord_pilot2_001',
        amountPaise: 100n,
        gatewayStatus: 'PROCESSING',
        gatewaySettlementState: 'NOT_RECONCILED',
        createdAt: orderCreatedAt,
      },
      studentSubmittedUtr: '999888777666',
      submittedAt: '2026-12-17T17:34:00.000Z',
    });
    expect(mismatchRes.status).toBe('UTR_MISMATCH');
    expect(db.studentFeesTouched.length).toBe(0);
  });

  it('18. Extracts exact 12-digit ICICI & bank-suffixed UTRs without inventing missing VPA or account tail', () => {
    const iciciRaw =
      'Dear Customer, Acct XX571 is credited with Rs 1.00 on 17-Dec-26 from Raghav Sharma. UPI:635180018301-ICICI Bank.';
    const parsedIcici = parseTransactionNotification({
      source: 'ANDROID_SMS',
      sender: 'AX-ICICIT-S',
      text: iciciRaw,
      receivedAt: '2026-12-17T18:11:48.506Z',
    });
    expect(parsedIcici.accepted).toBe(true);
    if (!parsedIcici.accepted) return;
    expect(parsedIcici.parsed.amountPaise).toBe(100n);
    expect(parsedIcici.parsed.direction).toBe('CREDIT');
    expect(parsedIcici.parsed.utrNormalized).toBe('635180018301');
    expect(parsedIcici.parsed.senderOrBank).toBe('ICICI');
    expect(parsedIcici.parsed.receivingVpa).toBeNull();
    expect(parsedIcici.parsed.receivingAccountLast4).toBeNull();
    expect(parsedIcici.parsed.observedAt).toBe('2026-12-17T18:11:48.506Z');

    // Other bank-suffix formats strip cleanly too without harming alphanumeric UTRs
    const variants = [
      { sender: 'HDFCBK', text: 'Rs 1.00 credited to a/c **1234. UPI:612345678901-HDFC Bank', utr: '612345678901', last4: '1234' },
      { sender: 'SBIINB', text: 'INR 5000.00 credited via UPI:609988776655-SBI on 17-12-26', utr: '609988776655', last4: null },
      { sender: 'AXISBK', text: 'INR 1.00 credited Ref No 601122334455-AXIS', utr: '601122334455', last4: null },
    ];
    for (const v of variants) {
      const p = parseTransactionNotification({ source: 'ANDROID_SMS', sender: v.sender, text: v.text });
      expect(p.accepted).toBe(true);
      if (p.accepted) {
        expect(p.parsed.utrNormalized).toBe(v.utr);
        expect(p.parsed.receivingVpa).toBeNull();
        expect(p.parsed.receivingAccountLast4).toBe(v.last4);
      }
    }
  });

  it('19. Authenticates swiped-away Android background uploads via encrypted device HMAC while preserving consent, revocation, and hostel isolation', async () => {
    process.env.MERCHANT_CREDENTIALS_ENCRYPTION_KEY =
      process.env.MERCHANT_CREDENTIALS_ENCRYPTION_KEY || 'a'.repeat(64);
    const db = buildInMemoryObserverDb();

    // Register Android device via owner session -> receives raw deviceIngestSecret once, stored encrypted
    const regRes = await handleOwnerYoupiObserversPost(
      new NextRequest('https://staykosh-phi.vercel.app/api/owner/payments/youpi-observers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hostelId: HOSTEL_A,
          action: 'android_register_device',
          consentAccepted: true,
          deviceKey: 'poco_f1_hmac_01',
          deviceName: 'Xiaomi POCO F1',
          captureMode: 'SMS_OBSERVER',
          permissionStatus: 'CONNECTED',
        }),
      }),
      { getAuthUser: async () => ({ id: OWNER_A }), getServiceClient: () => db.client }
    );
    expect(regRes.status).toBe(200);
    const regJson = (await regRes.json()) as { device: { id: string }; deviceIngestSecret?: string };
    expect(regJson.device.id).toBeTruthy();
    expect(regJson.deviceIngestSecret).toMatch(/^sk_devsec_/);
    expect(String(db.devices[0]?.device_secret_encrypted)).toMatch(/^enc:v1:/);
    expect(String(db.devices[0]?.device_secret_encrypted)).not.toContain(regJson.deviceIngestSecret!);

    // Owner GET endpoint NEVER leaks deviceIngestSecret or encrypted secret
    const ownerGet = await handleOwnerYoupiObserversGet(
      new NextRequest(`https://staykosh-phi.vercel.app/api/owner/payments/youpi-observers?hostelId=${HOSTEL_A}`),
      { getAuthUser: async () => ({ id: OWNER_A }), getServiceClient: () => db.client }
    );
    const ownerGetText = await ownerGet.text();
    expect(ownerGetText).not.toContain(regJson.deviceIngestSecret!);
    expect(ownerGetText).not.toContain('device_secret_encrypted');
    expect(ownerGetText).not.toContain('enc:v1:');

    const signReq = (bodyObj: Record<string, unknown>, tsOffsetMs = 0) => {
      const rawBody = JSON.stringify(bodyObj);
      const ts = String(Date.now() + tsOffsetMs);
      const canonical = `${ts}.POST./api/owner/payments/youpi-observers.${rawBody}`;
      const sig = createHmac('sha256', regJson.deviceIngestSecret!).update(canonical, 'utf8').digest('hex');
      return new NextRequest('https://staykosh-phi.vercel.app/api/owner/payments/youpi-observers', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-staykosh-device-id': regJson.device.id,
          'x-staykosh-timestamp': ts,
          'x-staykosh-signature': sig,
        },
        body: rawBody,
      });
    };

    // Background SMS upload WITHOUT user session succeeds with valid HMAC & dedupes safely
    const smsPayload = {
      hostelId: HOSTEL_A,
      action: 'android_ingest_event',
      signalKind: 'SMS',
      externalEventId: 'native_bg_icici_1',
      sender: 'AX-ICICIT-S',
      receivedAt: '2026-12-17T18:11:48.506Z',
      text: 'Dear Customer, Acct XX571 is credited with Rs 1.00 on 17-Dec-26 from Raghav Sharma. UPI:635180018301-ICICI Bank.',
    };
    const bgRes = await handleOwnerYoupiObserversPost(signReq(smsPayload), {
      getAuthUser: async () => null,
      getServiceClient: () => db.client,
    });
    expect(bgRes.status).toBe(200);
    const bgJson = (await bgRes.json()) as { accepted: boolean; duplicate: boolean };
    expect(bgJson.accepted).toBe(true);
    expect(bgJson.duplicate).toBe(false);

    // Retry of same queued native SMS after network recovery deduplicates idempotently
    const retryRes = await handleOwnerYoupiObserversPost(
      signReq({ ...smsPayload, externalEventId: 'native_bg_icici_retry_1' }),
      { getAuthUser: async () => null, getServiceClient: () => db.client }
    );
    expect(retryRes.status).toBe(200);
    expect(((await retryRes.json()) as { duplicate: boolean }).duplicate).toBe(true);
    expect(db.observations.length).toBe(1);

    // Cross-hostel upload via stolen HOSTEL_B ID is rejected 403
    const crossHostelRes = await handleOwnerYoupiObserversPost(
      signReq({ ...smsPayload, hostelId: HOSTEL_B, externalEventId: 'native_cross_hostel' }),
      { getAuthUser: async () => null, getServiceClient: () => db.client }
    );
    expect(crossHostelRes.status).toBe(403);
    expect(((await crossHostelRes.json()) as { code: string }).code).toBe('DEVICE_HOSTEL_MISMATCH');

    // Privileged action via device HMAC is rejected 403
    const privRes = await handleOwnerYoupiObserversPost(
      signReq({ hostelId: HOSTEL_A, action: 'revoke_consent', observerType: 'ANDROID_SMS' }),
      { getAuthUser: async () => null, getServiceClient: () => db.client }
    );
    expect(privRes.status).toBe(403);
    expect(((await privRes.json()) as { code: string }).code).toBe('DEVICE_ACTION_FORBIDDEN');

    // Stale timestamp (> 5m old) rejected 401
    const staleRes = await handleOwnerYoupiObserversPost(signReq(smsPayload, -10 * 60_000), {
      getAuthUser: async () => null,
      getServiceClient: () => db.client,
    });
    expect(staleRes.status).toBe(401);

    // Revoking owner SMS consent immediately blocks subsequent device HMAC uploads with 403
    await revokeObserverConsentAndPurge(db.client, {
      hostelId: HOSTEL_A,
      ownerId: OWNER_A,
      observerType: 'ANDROID_SMS',
    });
    const afterRevokeRes = await handleOwnerYoupiObserversPost(
      signReq({ ...smsPayload, externalEventId: 'native_after_revoke' }),
      { getAuthUser: async () => null, getServiceClient: () => db.client }
    );
    expect(afterRevokeRes.status).toBe(403);
    expect(db.studentFeesTouched.length).toBe(0);
    expect(db.electricityTouched.length).toBe(0);
  });

  it('20. Recovers post-expiry pre-cutoff SMS provisionally with separate observedAt vs ingestedAt while keeping multiple concurrent orders ambiguous', async () => {
    const expiredOrderCreated = '2026-12-17T18:10:19.000Z';
    const expiredOrderExpires = '2026-12-17T18:15:19.815Z';
    const smsObservedPreExpiry = '2026-12-17T18:11:48.506Z';
    const delayedUploadAt = '2026-12-17T18:30:00.000Z';

    const db = buildInMemoryObserverDb({
      initialOrders: [
        {
          id: PAY_1,
          student_fees_id: FEE_1,
          fee_id: FEE_1,
          hostel_id: HOSTEL_A,
          payment_mode: 'gateway',
          gateway_provider: 'youpi',
          reference_number: 'SK_7CEE_EXP_1',
          gateway_order_id: 'ord_25f2d55b86a54fcfac099af79044c872',
          gateway_status: 'EXPIRED',
          gateway_settlement_state: 'NOT_RECONCILED',
          status: 'expired',
          amount: 1,
          amount_paid: 0,
          amount_paise: 100,
          gateway_upi_tr_ref: 'YPIMERCH_EXP_001',
          gateway_expires_at: expiredOrderExpires,
          created_at: expiredOrderCreated,
        },
      ],
    });

    const parsedSms = parseTransactionNotification({
      source: 'ANDROID_SMS',
      sender: 'AX-ICICIT-S',
      text: 'Dear Customer, Acct XX571 is credited with Rs 1.00 on 17-Dec-26 from Raghav Sharma. UPI:635180018301-ICICI Bank.',
      receivedAt: smsObservedPreExpiry,
    });
    expect(parsedSms.accepted).toBe(true);
    if (!parsedSms.accepted) return;

    // A) Late ingest on single EXPIRED order paid before expiry -> candidate only (POSSIBLE_PAYMENT_MATCH), preserves observedAt != ingestedAt
    const lateIngest = await ingestAndMatchTransactionObservation(db.client, {
      hostelId: HOSTEL_A,
      ownerId: OWNER_A,
      source: 'ANDROID_SMS',
      externalEventId: 'sms_icici_post_expiry_recover',
      parsed: parsedSms.parsed,
      expectedReceivingVpa: '9257266461@ybl',
      ingestedAt: delayedUploadAt,
    });
    expect(lateIngest.duplicate).toBe(false);
    expect(lateIngest.match.verificationStatus).toBe('POSSIBLE_PAYMENT_MATCH');
    expect(lateIngest.match.matchReason).toBe('POST_EXPIRY_CANDIDATE_AMOUNT_WINDOW_UNCONFIRMED_IDENTITY');
    expect(lateIngest.observation?.observedAt).toBe(smsObservedPreExpiry);
    expect(lateIngest.observation?.ingestedAt).toBe(delayedUploadAt);
    expect(lateIngest.observation?.receivingVpa).toBeNull();
    expect(db.orders[0]?.gateway_status).toBe('EXPIRED'); // NEVER reactivates expired QR
    expect(db.studentFeesTouched.length).toBe(0);

    // B) Student late UTR cross-check succeeds cleanly against the recovered pre-expiry SMS
    const cross = await reconcileStudentUtrWithHostelObservations(db.client, {
      payment: {
        id: PAY_1,
        feeId: FEE_1,
        hostelId: HOSTEL_A,
        studentId: 'stu_gotiya',
        paymentReference: 'SK_7CEE_EXP_1',
        gatewayOrderId: 'ord_25f2d55b86a54fcfac099af79044c872',
        amountPaise: 100n,
        gatewayStatus: 'EXPIRED',
        gatewaySettlementState: 'NOT_RECONCILED',
        createdAt: expiredOrderCreated,
        expiresAt: expiredOrderExpires,
      },
      studentSubmittedUtr: '635180018301',
      submittedAt: delayedUploadAt,
      expectedReceivingVpa: '9257266461@ybl',
    });
    expect(cross.status).toBe('SMS_MATCHED');
    expect(cross.provisionalOnly).toBe(true);
    expect(db.observations[0]?.match_reason).toBe('POST_EXPIRY_STUDENT_UTR_AND_BANK_SMS_MATCHED_PROVISIONAL');
    expect(db.studentFeesTouched.length).toBe(0);
    expect(db.electricityTouched.length).toBe(0);

    // C) Payment occurring AFTER order expiry (outside expiry window) MUST NOT match EXPIRED order
    const outOfWindowParsed = parseTransactionNotification({
      source: 'ANDROID_SMS',
      sender: 'AX-ICICIT-S',
      text: 'Dear Customer, Acct XX571 is credited with Rs 1.00 on 17-Dec-26. UPI:635180099999-ICICI Bank.',
      receivedAt: '2026-12-17T18:22:00.000Z', // 7 minutes after 18:15:19 expiry
    });
    expect(outOfWindowParsed.accepted).toBe(true);
    if (outOfWindowParsed.accepted) {
      const outRes = evaluateObservationMatch({
        parsed: outOfWindowParsed.parsed,
        expectedReceivingVpa: '9257266461@ybl',
        hostelOrders: [
          {
            paymentId: PAY_1,
            feeId: FEE_1,
            hostelId: HOSTEL_A,
            paymentReference: 'SK_7CEE_EXP_1',
            gatewayOrderId: 'ord_25f2d55b86a54fcfac099af79044c872',
            gatewayAttemptId: null,
            gatewayStatus: 'EXPIRED',
            gatewaySettlementState: 'NOT_RECONCILED',
            localStatus: 'expired',
            amountPaise: 100n,
            upiTrRef: null,
            utr: null,
            studentSubmittedUtr: '635180099999',
            createdAt: expiredOrderCreated,
            expiresAt: expiredOrderExpires,
          },
        ],
      });
      expect(outRes.verificationStatus).toBe('REJECTED_DUPLICATE_MISMATCH');
      expect(outRes.matchReason).toBe('POST_EXPIRY_TRANSACTION_OUTSIDE_ORDER_WINDOW');
    }

    // D) Multiple concurrent / overlapping orders of same amount MUST remain ambiguous without UTR/TR
    const parsedNoUtrOrder = parseTransactionNotification({
      source: 'ANDROID_SMS',
      sender: 'AX-ICICIT-S',
      text: 'Dear Customer, Acct XX571 is credited with Rs 1.00 on 17-Dec-26. UPI:635180088888-ICICI Bank.',
      receivedAt: smsObservedPreExpiry,
    });
    if (parsedNoUtrOrder.accepted) {
      const ambRes = evaluateObservationMatch({
        parsed: parsedNoUtrOrder.parsed,
        expectedReceivingVpa: '9257266461@ybl',
        hostelOrders: [
          {
            paymentId: PAY_1,
            feeId: FEE_1,
            hostelId: HOSTEL_A,
            paymentReference: 'SK_A',
            gatewayOrderId: 'ord_A',
            gatewayAttemptId: null,
            gatewayStatus: 'EXPIRED',
            gatewaySettlementState: 'NOT_RECONCILED',
            localStatus: 'expired',
            amountPaise: 100n,
            upiTrRef: null,
            utr: null,
            createdAt: expiredOrderCreated,
            expiresAt: expiredOrderExpires,
          },
          {
            paymentId: PAY_2,
            feeId: 'fee_2',
            hostelId: HOSTEL_A,
            paymentReference: 'SK_B',
            gatewayOrderId: 'ord_B',
            gatewayAttemptId: null,
            gatewayStatus: 'PENDING',
            gatewaySettlementState: 'NOT_RECONCILED',
            localStatus: 'pending',
            amountPaise: 100n,
            upiTrRef: null,
            utr: null,
            createdAt: '2026-12-17T18:10:50.000Z',
            expiresAt: '2026-12-17T18:20:50.000Z',
          },
        ],
      });
      expect(ambRes.verificationStatus).toBe('REJECTED_DUPLICATE_MISMATCH');
      expect(ambRes.matchReason).toContain('AMBIGUOUS_MULTIPLE_CONCURRENT_ORDERS (2)');
      expect(ambRes.matchedOrder).toBeNull();
    }
  });

  it('21. Validates externalEventId strictly, eliminates .or() interpolation, and accepts legitimate event IDs', async () => {
    const { validateExternalEventId } = await import('@/lib/payments/observer-matching');
    const baseSms = 'Rs. 1.00 credited to a/c **1234 via UPI Ref no 434890123999';
    const parsed = parseTransactionNotification({
      source: 'ANDROID_SMS',
      sender: 'HDFCBK',
      text: baseSms,
      receivedAt: '2026-12-18T10:00:00Z',
    });
    expect(parsed.accepted).toBe(true);
    if (!parsed.accepted) return;

    const badIds = [
      'evt,fingerprint.eq.injected',
      'evt)and(hostel_id.eq.other',
      "evt'quote",
      'evt"double',
      'evt with space',
      ' evt_leading',
      'evt_trailing ',
      'evt\nnewline',
      'a'.repeat(129),
    ];
    for (const bad of badIds) {
      expect(validateExternalEventId(bad).valid).toBe(false);
    }
    expect(validateExternalEventId('').valid).toBe(false);
    expect(validateExternalEventId(12345 as unknown as string).valid).toBe(false);

    const goodIds = [
      'and_0123456789abcdef0123456789abcdef',
      'gmail:193a8f7b0c123456',
      'mob_deadbeef12345678',
      'stmt-2026.12_01:row2',
    ];
    for (const good of goodIds) {
      expect(validateExternalEventId(good)).toEqual({ valid: true, value: good });
    }

    const db = buildInMemoryObserverDb({
      initialConnections: [
        {
          hostel_id: HOSTEL_A,
          owner_id: OWNER_A,
          observer_type: 'ANDROID_SMS',
          consent_granted: true,
          status: 'CONNECTED',
        },
      ],
    });
    const orCalls: string[] = [];
    const spyingClient = {
      from: (tableName: string) => {
        const inner = (db.client as unknown as { from: (t: string) => Record<string, unknown> }).from(tableName);
        const origOr = inner.or as (expr: string) => unknown;
        inner.or = (expr: string) => {
          orCalls.push(`${tableName}:${expr}`);
          return origOr(expr);
        };
        return inner;
      },
    } as unknown as SupabaseClient;

    // API rejects malformed externalEventId with 400 before DB insert
    for (const bad of badIds) {
      const res = await handleOwnerYoupiObserversPost(
        new NextRequest('http://localhost:3000/api/owner/payments/youpi-observers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            hostelId: HOSTEL_A,
            action: 'android_ingest_event',
            signalKind: 'SMS',
            externalEventId: bad,
            sender: 'HDFCBK',
            text: baseSms,
            observedAt: '2026-12-18T10:00:00Z',
          }),
        }),
        { getAuthUser: async () => ({ id: OWNER_A }), getServiceClient: () => spyingClient }
      );
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.code).toBe('INVALID_EXTERNAL_EVENT_ID');
    }

    // Direct call to ingestAndMatchTransactionObservation fails closed with zero DB writes and zero .or() calls
    const directBad = await ingestAndMatchTransactionObservation(spyingClient, {
      hostelId: HOSTEL_A,
      ownerId: OWNER_A,
      source: 'ANDROID_SMS',
      externalEventId: 'bad,id)inject',
      parsed: parsed.parsed,
      expectedReceivingVpa: '9257266461@ybl',
    });
    expect(directBad.observation).toBeNull();
    expect(directBad.match.matchReason).toBe('INVALID_EXTERNAL_EVENT_ID');
    expect(db.observations.length).toBe(0);

    // Legitimate IDs ingest and deduplicate cleanly using parameterized .eq() queries only
    const first = await ingestAndMatchTransactionObservation(spyingClient, {
      hostelId: HOSTEL_A,
      ownerId: OWNER_A,
      source: 'ANDROID_SMS',
      externalEventId: 'and_0123456789abcdef0123456789abcdef',
      parsed: parsed.parsed,
      expectedReceivingVpa: '9257266461@ybl',
    });
    expect(first.duplicate).toBe(false);
    expect(first.observation?.externalEventId).toBe('and_0123456789abcdef0123456789abcdef');
    expect(orCalls.length).toBe(0);

    const replay = await ingestAndMatchTransactionObservation(spyingClient, {
      hostelId: HOSTEL_A,
      ownerId: OWNER_A,
      source: 'ANDROID_SMS',
      externalEventId: 'and_0123456789abcdef0123456789abcdef',
      parsed: parsed.parsed,
      expectedReceivingVpa: '9257266461@ybl',
    });
    expect(replay.duplicate).toBe(true);
    expect(db.studentFeesTouched.length).toBe(0);
    expect(db.electricityTouched.length).toBe(0);
  });

  it('22. Protects UTR replay beyond latest-50 observations/orders, handles 23505 races, enforces cross-hostel isolation, and checks proposed unique index SQL', async () => {
    const oldObsTime = '2026-12-01T10:00:00.000Z';
    const initialOrders: Array<Record<string, unknown>> = [
      {
        id: 'pay_old_hostel_a',
        student_fees_id: 'fee_old_a',
        fee_id: 'fee_old_a',
        hostel_id: HOSTEL_A,
        payment_mode: 'gateway',
        gateway_provider: 'youpi',
        reference_number: 'SK_OLD_A',
        gateway_order_id: 'ord_old_a',
        gateway_status: 'RECONCILED',
        gateway_settlement_state: 'RECONCILED',
        status: 'completed',
        amount: 100,
        amount_paid: 100,
        amount_paise: 10000,
        gateway_utr: '434800000001',
        created_at: oldObsTime,
      },
      {
        id: 'pay_hostel_b',
        student_fees_id: 'fee_b',
        fee_id: 'fee_b',
        hostel_id: HOSTEL_B,
        payment_mode: 'gateway',
        gateway_provider: 'youpi',
        reference_number: 'SK_B',
        gateway_order_id: 'ord_b',
        gateway_status: 'PENDING_VERIFICATION',
        gateway_settlement_state: 'NOT_RECONCILED',
        status: 'pending_verification',
        amount: 100,
        amount_paid: 0,
        amount_paise: 10000,
        gateway_utr: '434800000099',
        created_at: '2026-12-18T09:00:00.000Z',
      },
      {
        id: 'pay_new_a_1',
        student_fees_id: 'fee_new_a_1',
        fee_id: 'fee_new_a_1',
        hostel_id: HOSTEL_A,
        payment_mode: 'gateway',
        gateway_provider: 'youpi',
        reference_number: 'SK_NEW_A_1',
        gateway_order_id: 'ord_new_a_1',
        gateway_status: 'PENDING',
        gateway_settlement_state: 'NOT_RECONCILED',
        status: 'pending',
        amount: 100,
        amount_paid: 0,
        amount_paise: 10000,
        gateway_utr: null,
        created_at: '2026-12-18T10:00:00.000Z',
      },
      {
        id: 'pay_new_a_2',
        student_fees_id: 'fee_new_a_2',
        fee_id: 'fee_new_a_2',
        hostel_id: HOSTEL_A,
        payment_mode: 'gateway',
        gateway_provider: 'youpi',
        reference_number: 'SK_NEW_A_2',
        gateway_order_id: 'ord_new_a_2',
        gateway_status: 'PENDING',
        gateway_settlement_state: 'NOT_RECONCILED',
        status: 'pending',
        amount: 200,
        amount_paid: 0,
        amount_paise: 20000,
        gateway_utr: null,
        created_at: '2026-12-18T10:05:00.000Z',
      },
    ];
    // Push 60 newer unrelated orders so pay_old_hostel_a falls outside latest-50!
    for (let i = 0; i < 60; i++) {
      initialOrders.push({
        id: `pay_filler_${i}`,
        student_fees_id: `fee_filler_${i}`,
        fee_id: `fee_filler_${i}`,
        hostel_id: HOSTEL_A,
        payment_mode: 'gateway',
        gateway_provider: 'youpi',
        reference_number: `SK_FILL_${i}`,
        gateway_order_id: `ord_fill_${i}`,
        gateway_status: 'PENDING',
        gateway_settlement_state: 'NOT_RECONCILED',
        status: 'pending',
        amount: 900 + i,
        amount_paid: 0,
        amount_paise: (900 + i) * 100,
        gateway_utr: null,
        created_at: `2026-12-18T11:${String(i % 60).padStart(2, '0')}:00.000Z`,
      });
    }

    const initialObservations: Array<Record<string, unknown>> = [
      {
        id: 'obs_old_bound_a',
        hostel_id: HOSTEL_A,
        owner_id: OWNER_A,
        source: 'ANDROID_SMS',
        external_event_id: 'and_old_bound_a',
        fingerprint: 'fp_old_bound_a',
        amount_paise: '10000',
        direction: 'CREDIT',
        utr_normalized: '434800000001',
        observed_at: oldObsTime,
        matched_payment_id: 'pay_old_hostel_a',
        verification_status: 'PAYMENT_RECONCILED',
        is_duplicate: false,
        provisional_only: false,
      },
      {
        id: 'obs_bound_hostel_b',
        hostel_id: HOSTEL_B,
        owner_id: OWNER_B,
        source: 'ANDROID_SMS',
        external_event_id: 'and_bound_b',
        fingerprint: 'fp_bound_b',
        amount_paise: '10000',
        direction: 'CREDIT',
        utr_normalized: '434800000099',
        observed_at: '2026-12-18T09:01:00.000Z',
        matched_payment_id: 'pay_hostel_b',
        verification_status: 'AWAITING_AUTHORITATIVE_VERIFICATION',
        is_duplicate: false,
        provisional_only: true,
      },
    ];
    for (let i = 0; i < 60; i++) {
      initialObservations.push({
        id: `obs_filler_${i}`,
        hostel_id: HOSTEL_A,
        owner_id: OWNER_A,
        source: 'ANDROID_SMS',
        external_event_id: `and_filler_${i}`,
        fingerprint: `fp_filler_${i}`,
        amount_paise: String((900 + i) * 100),
        direction: 'CREDIT',
        utr_normalized: `43490000${String(i).padStart(4, '0')}`,
        observed_at: `2026-12-18T12:${String(i % 60).padStart(2, '0')}:00.000Z`,
        matched_payment_id: null,
        verification_status: 'NOTIFICATION_DETECTED',
        is_duplicate: false,
        provisional_only: true,
      });
    }

    const db = buildInMemoryObserverDb({ initialOrders, initialObservations });

    // A) Old duplicate UTR (>50 rows behind) caught by reconcileStudentUtrWithHostelObservations
    const oldReplayCheck = await reconcileStudentUtrWithHostelObservations(db.client, {
      payment: {
        id: 'pay_new_a_1',
        feeId: 'fee_new_a_1',
        hostelId: HOSTEL_A,
        studentId: 'stu_a',
        paymentReference: 'SK_NEW_A_1',
        gatewayOrderId: 'ord_new_a_1',
        amountPaise: 10000n,
        gatewayStatus: 'PENDING',
        gatewaySettlementState: 'NOT_RECONCILED',
        createdAt: '2026-12-18T10:00:00.000Z',
      },
      studentSubmittedUtr: '434800000001',
      submittedAt: '2026-12-18T13:00:00.000Z',
      expectedReceivingVpa: '9257266461@ybl',
    });
    expect(oldReplayCheck.status).toBe('UTR_MISMATCH');
    expect(oldReplayCheck.message).toContain('already linked to another payment order');

    // B) Cross-hostel replay from HOSTEL_B rejected in HOSTEL_A without leaking HOSTEL_B data
    const crossHostelSms = parseTransactionNotification({
      source: 'GMAIL',
      sender: 'alerts@hdfcbank.net',
      text: 'Rs 100.00 credited via UPI Ref 434800000099',
      receivedAt: '2026-12-18T13:05:00.000Z',
    });
    expect(crossHostelSms.accepted).toBe(true);
    if (!crossHostelSms.accepted) return;
    const crossIngest = await ingestAndMatchTransactionObservation(db.client, {
      hostelId: HOSTEL_A,
      ownerId: OWNER_A,
      source: 'GMAIL',
      externalEventId: 'gmail:cross_hostel_99',
      parsed: crossHostelSms.parsed,
      expectedReceivingVpa: '9257266461@ybl',
    });
    expect(crossIngest.match.verificationStatus).toBe('REJECTED_DUPLICATE_MISMATCH');
    expect(crossIngest.match.matchReason).toBe('REPLAY_UTR_ALREADY_USED');
    expect(crossIngest.match.matchedOrder).toBeNull();
    expect(JSON.stringify(crossIngest)).not.toContain('pay_hostel_b');

    // C) Old UTR (>50 rows behind) arriving via a DIFFERENT channel (GMAIL) flags replay against old order
    const oldSmsViaGmail = parseTransactionNotification({
      source: 'GMAIL',
      sender: 'alerts@hdfcbank.net',
      text: 'Rs 100.00 credited via UPI Ref 434800000001',
      receivedAt: '2026-12-18T13:06:00.000Z',
    });
    expect(oldSmsViaGmail.accepted).toBe(true);
    if (oldSmsViaGmail.accepted) {
      const oldReplayIngest = await ingestAndMatchTransactionObservation(db.client, {
        hostelId: HOSTEL_A,
        ownerId: OWNER_A,
        source: 'GMAIL',
        externalEventId: 'gmail:old_replay_1',
        parsed: oldSmsViaGmail.parsed,
        expectedReceivingVpa: '9257266461@ybl',
      });
      expect(oldReplayIngest.match.verificationStatus).toBe('REJECTED_DUPLICATE_MISMATCH');
    }

    // D) Legitimate distinct UTRs ingest cleanly without settling rent
    const distinctSms = parseTransactionNotification({
      source: 'ANDROID_SMS',
      sender: 'HDFCBK',
      text: 'Rs 200.00 credited to a/c **1234 via UPI Ref 434877776666',
      receivedAt: '2026-12-18T10:06:00.000Z',
    });
    expect(distinctSms.accepted).toBe(true);
    if (!distinctSms.accepted) return;
    const distinctRes = await ingestAndMatchTransactionObservation(db.client, {
      hostelId: HOSTEL_A,
      ownerId: OWNER_A,
      source: 'ANDROID_SMS',
      externalEventId: 'and_distinct_200',
      parsed: distinctSms.parsed,
      expectedReceivingVpa: '9257266461@ybl',
    });
    expect(distinctRes.duplicate).toBe(false);
    expect(distinctRes.match.verificationStatus).toBe('POSSIBLE_PAYMENT_MATCH');
    expect(distinctRes.match.provisionalOnly).toBe(true);

    // E) Conflicting UTR for same candidate order rejected cleanly
    const conflictSms = parseTransactionNotification({
      source: 'ANDROID_SMS',
      sender: 'HDFCBK',
      text: 'Rs 200.00 credited to a/c **1234 via UPI Ref 434899998888',
      receivedAt: '2026-12-18T10:07:00.000Z',
    });
    expect(conflictSms.accepted).toBe(true);
    if (conflictSms.accepted) {
      const conflictRes = await ingestAndMatchTransactionObservation(db.client, {
        hostelId: HOSTEL_A,
        ownerId: OWNER_A,
        source: 'ANDROID_SMS',
        externalEventId: 'and_conflict_200',
        parsed: conflictSms.parsed,
        expectedReceivingVpa: '9257266461@ybl',
      });
      expect(conflictRes.match.verificationStatus).toBe('REJECTED_DUPLICATE_MISMATCH');
      expect(conflictRes.match.matchReason).toBe('CONFLICTING_UTR_OBSERVATIONS_DETECTED');
    }

    // F) Concurrent duplicate insert race (Postgres 23505) ONLY swallows expected constraints!
    const {
      classifyObservationDuplicateError,
      isPaymentTerminalForUtrReuse,
      isPaymentTerminalForSubmittedUtrClaim,
    } = await import('@/lib/payments/observer-matching');
    expect(
      classifyObservationDuplicateError({ code: '23505', constraint: 'uq_payment_obs_hostel_fingerprint' })
    ).toBe('ext_or_fp');
    expect(
      classifyObservationDuplicateError({
        code: '23505',
        message: 'duplicate key violates unique constraint "uq_payment_obs_active_hostel_source_utr"',
      })
    ).toBe('active_utr');
    expect(
      classifyObservationDuplicateError({ code: '23505', constraint: 'uq_unrelated_other_constraint' })
    ).toBeNull();

    // Terminal status check inspects status, payment_status, AND gateway_status (never short-circuits!)
    expect(isPaymentTerminalForUtrReuse({ status: 'completed', gateway_status: 'REFUNDED' })).toBe(true);
    expect(isPaymentTerminalForUtrReuse({ status: 'pending', payment_status: 'cancelled' })).toBe(true);
    expect(isPaymentTerminalForUtrReuse({ status: 'completed', gateway_status: 'EXPIRED' })).toBe(true);
    expect(isPaymentTerminalForSubmittedUtrClaim({ status: 'expired', gateway_status: 'EXPIRED' })).toBe(false);
    expect(isPaymentTerminalForSubmittedUtrClaim({ status: 'completed', gateway_status: 'REFUNDED' })).toBe(true);

    // Casing & whitespace/hyphen normalization catches ' 4348 0000-0001 ' against '434800000001'
    const spacedReplay = await reconcileStudentUtrWithHostelObservations(db.client, {
      payment: {
        id: 'pay_new_a_1',
        feeId: 'fee_new_a_1',
        hostelId: HOSTEL_A,
        studentId: 'stu_a',
        paymentReference: 'SK_NEW_A_1',
        gatewayOrderId: 'ord_new_a_1',
        amountPaise: 10000n,
        gatewayStatus: 'PENDING',
        gatewaySettlementState: 'NOT_RECONCILED',
        createdAt: '2026-12-18T10:00:00.000Z',
      },
      studentSubmittedUtr: ' 4348 0000-0001 ',
      submittedAt: '2026-12-18T13:02:00.000Z',
      expectedReceivingVpa: '9257266461@ybl',
    });
    expect(spacedReplay.status).toBe('UTR_MISMATCH');

    const raceSms = parseTransactionNotification({
      source: 'ANDROID_SMS',
      sender: 'HDFCBK',
      text: 'Rs 350.00 credited to a/c **1234 via UPI Ref 434812345678',
      receivedAt: '2026-12-18T13:10:00.000Z',
    });
    expect(raceSms.accepted).toBe(true);
    if (raceSms.accepted) {
      const makeRaceClient = (errObj: Record<string, unknown>) =>
        ({
          from: (tableName: string) => {
            const inner = (db.client as unknown as { from: (t: string) => Record<string, unknown> }).from(tableName);
            if (tableName === 'payment_transaction_observations') {
              inner.insert = () => ({
                select: () => ({
                  single: async () => ({ data: null, error: errObj }),
                }),
              });
            }
            return inner;
          },
        }) as unknown as SupabaseClient;

      // F1: Expected fingerprint constraint -> duplicate
      const raceRes = await ingestAndMatchTransactionObservation(
        makeRaceClient({
          code: '23505',
          constraint: 'uq_payment_obs_hostel_fingerprint',
          message: 'duplicate key value violates unique constraint "uq_payment_obs_hostel_fingerprint"',
        }),
        {
          hostelId: HOSTEL_A,
          ownerId: OWNER_A,
          source: 'ANDROID_SMS',
          externalEventId: 'and_race_23505',
          parsed: raceSms.parsed,
          expectedReceivingVpa: '9257266461@ybl',
        }
      );
      expect(raceRes.duplicate).toBe(true);
      expect(raceRes.observation).toBeNull();
      expect(raceRes.match.matchReason).toBe('DUPLICATE_CONCURRENT_OBSERVATION');

      // F2: Active UTR constraint with missing/conflicting amount -> fail-closed conflict (never false duplicate!)
      const raceConflict = await ingestAndMatchTransactionObservation(
        makeRaceClient({
          code: '23505',
          constraint: 'uq_payment_obs_active_hostel_source_utr',
          message: 'duplicate key value violates unique constraint "uq_payment_obs_active_hostel_source_utr"',
        }),
        {
          hostelId: HOSTEL_A,
          ownerId: OWNER_A,
          source: 'ANDROID_SMS',
          externalEventId: 'and_race_utr_conflict',
          parsed: raceSms.parsed,
          expectedReceivingVpa: '9257266461@ybl',
        }
      );
      expect(raceConflict.duplicate).toBe(false);
      expect(raceConflict.match.verificationStatus).toBe('REJECTED_DUPLICATE_MISMATCH');
      expect(raceConflict.match.matchReason).toBe('CONCURRENT_CONFLICTING_AMOUNT_FOR_UTR');

      // F3: Unrelated 23505 constraint MUST throw (never swallowed!)
      await expect(
        ingestAndMatchTransactionObservation(
          makeRaceClient({
            code: '23505',
            constraint: 'uq_unrelated_other_constraint',
            message: 'duplicate key value violates unique constraint "uq_unrelated_other_constraint"',
          }),
          {
            hostelId: HOSTEL_A,
            ownerId: OWNER_A,
            source: 'ANDROID_SMS',
            externalEventId: 'and_race_unrelated',
            parsed: raceSms.parsed,
            expectedReceivingVpa: '9257266461@ybl',
          }
        )
      ).rejects.toThrow('uq_unrelated_other_constraint');
    }

    // G) Proposed unapplied SQL artifact exists with hardened partial unique indexes & exact audit predicates
    const sqlPath = path.join(
      process.cwd(),
      'supabase',
      'migrations',
      '20261220000000_utr_replay_partial_unique_indexes.sql'
    );
    const sql = fs.readFileSync(sqlPath, 'utf8');
    expect(sql).toContain('UNAPPLIED LOCAL MIGRATION ARTIFACT');
    expect(sql).toContain('uq_payments_active_gateway_utr');
    expect(sql).toContain('uq_payment_obs_active_hostel_source_utr');
    expect(sql).not.toContain('uq_payment_obs_active_hostel_source_utr_amount');
    expect(sql).toContain("COALESCE(payment_status, '') NOT IN ('failed', 'expired', 'cancelled', 'rejected', 'refunded')");
    expect(sql).toContain("AND direction = 'CREDIT'");
    expect(sql).toContain("regexp_replace(utr_normalized, '[[:space:]-]+', '', 'g')");
    expect(sql).toContain("verification_status <> 'REJECTED_DUPLICATE_MISMATCH'");
    expect(sql).toContain('CONCURRENTLY');
    expect(db.studentFeesTouched.length).toBe(0);
    expect(db.electricityTouched.length).toBe(0);
  });
});
