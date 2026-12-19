import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { decryptMerchantSecret, encryptMerchantSecret } from './credentials-crypto';
import {
  GMAIL_OBSERVER_CONSENT_DISCLOSURE,
  OBSERVER_CONSENT_VERSION,
  parseTransactionNotification,
  SMS_OBSERVER_CONSENT_DISCLOSURE,
  VERIFICATION_STATUS_LABELS,
  type ObservationVerificationStatus,
} from './observer-parser';
import {
  grantObserverConsent,
  ingestAndMatchTransactionObservation,
  isMissingObserverSchemaError,
  mapObservationRow,
  recordObserverConsentAudit,
  revokeObserverConsentAndPurge,
  validateExternalEventId,
  type ObserverType,
  type StoredObservationSummary,
} from './observer-matching';
import {
  disconnectLocalGmailObserver,
  pollLocalGmailTransactions,
  resolveLocalGmailOAuthConfig,
  startLocalGmailOAuth,
} from './gmail-observer';
import { paiseBigIntToFixedRupeesString, rupeesToPaiseBigInt } from './youpi-states';

export const PLAY_SAFE_UPI_PACKAGES = new Set([
  'com.phonepe.app',
  'com.phonepe.app.business',
  'com.google.android.apps.nbu.paisa.user',
  'com.google.android.apps.nbu.paisa.merchant',
  'net.one97.paytm',
  'com.paytm.business',
  'in.org.npci.upiapp',
  'com.whatsapp',
  'com.snapwork.hdfc',
  'com.hdfcbank.payzapp',
  'com.csam.icici.bank.imobile',
  'com.sbi.lotusintouch',
  'com.sbi.upi',
  'com.axis.mobile',
  'com.msf.kbank.mobile',
  'com.YesBank',
  'com.dreamplug.androidapp',
  'in.amazon.mShop.android.shopping',
]);

export interface SanitizedObserverOverview {
  observerSchemaReady: boolean;
  smsObserverStatus: 'CONNECTED' | 'PERMISSION_REQUIRED' | 'DISCONNECTED' | 'REVOKED' | 'ERROR';
  gmailObserverStatus: 'CONNECTED' | 'DISCONNECTED' | 'TOKEN_EXPIRED' | 'REVOKED' | 'ERROR';
  lastSuccessfulObservationAt: string | null;
  lastSmsScanAt: string | null;
  lastGmailSyncAt: string | null;
  metrics: {
    detectedCount: number;
    matchedCount: number;
    unmatchedCount: number;
    duplicateCount: number;
    mismatchCount: number;
  };
  consents: {
    sms: {
      granted: boolean;
      grantedAt: string | null;
      revokedAt: string | null;
      version: string | null;
    };
    gmail: {
      granted: boolean;
      grantedAt: string | null;
      revokedAt: string | null;
      version: string | null;
    };
  };
  disclosures: {
    sms: typeof SMS_OBSERVER_CONSENT_DISCLOSURE;
    gmail: typeof GMAIL_OBSERVER_CONSENT_DISCLOSURE;
  };
  observations: StoredObservationSummary[];
  authoritativeMatchesCount: number;
  awaitingAuthoritativeCount: number;
}

export async function loadStaykoshObserverOverview(
  serviceClient: SupabaseClient,
  params: {
    hostelIds: string[];
    ownerId: string;
    upstreamGmail?: Record<string, unknown> | null;
    upstreamAndroid?: Record<string, unknown> | null;
  }
): Promise<{
  overview: SanitizedObserverOverview;
  localDevices: Array<Record<string, unknown>>;
  localGmailConn: Record<string, unknown> | null;
}> {
  let schemaReady = true;
  let connRows: Array<Record<string, unknown>> = [];
  let devRows: Array<Record<string, unknown>> = [];
  let obsRows: Array<Record<string, unknown>> = [];
  let paymentRows: Array<Record<string, unknown>> = [];

  if (params.hostelIds.length > 0) {
    const [connRes, devRes, obsRes, payRes] = await Promise.all([
      serviceClient
        .from('payment_observer_connections')
        .select(
          'hostel_id, observer_type, receiving_vpa, status, consent_granted, consent_version, consent_granted_at, consent_revoked_at, connected_email, oauth_scopes, token_expires_at, last_synced_at, last_observation_at, last_error, detected_count, matched_count, unmatched_count, duplicate_count, updated_at'
        )
        .in('hostel_id', params.hostelIds)
        .eq('owner_id', params.ownerId),
      serviceClient
        .from('payment_observer_devices')
        .select(
          'id, device_key, device_name, device_model, app_version, capture_mode, app_flavor, permission_status, consent_granted, consent_granted_at, is_active, revoked_at, revoked_reason, last_heartbeat_at, last_scan_at, last_observation_at, last_error, detected_count'
        )
        .in('hostel_id', params.hostelIds)
        .eq('owner_id', params.ownerId)
        .order('updated_at', { ascending: false }),
      serviceClient
        .from('payment_transaction_observations')
        .select('*')
        .in('hostel_id', params.hostelIds)
        .eq('owner_id', params.ownerId)
        .order('observed_at', { ascending: false })
        .limit(50),
      serviceClient
        .from('payments')
        .select(
          'id, student_fees_id, fee_id, hostel_id, reference_number, gateway_order_id, gateway_status, gateway_settlement_state, gateway_utr, gateway_upi_tr_ref, gateway_observed_at, gateway_reconciled_at, amount, amount_paise, status, created_at'
        )
        .in('hostel_id', params.hostelIds)
        .eq('payment_mode', 'gateway')
        .eq('gateway_provider', 'youpi')
        .order('created_at', { ascending: false })
        .limit(25),
    ]);

    if (connRes.error || devRes.error || obsRes.error) {
      if (
        isMissingObserverSchemaError(connRes.error) ||
        isMissingObserverSchemaError(devRes.error) ||
        isMissingObserverSchemaError(obsRes.error)
      ) {
        schemaReady = false;
      } else {
        throw new Error(
          connRes.error?.message ||
            devRes.error?.message ||
            obsRes.error?.message ||
            'Failed loading payment observer overview'
        );
      }
    } else {
      connRows = (connRes.data || []) as Array<Record<string, unknown>>;
      devRows = (devRes.data || []) as Array<Record<string, unknown>>;
      obsRows = (obsRes.data || []) as Array<Record<string, unknown>>;
    }

    if (!payRes.error && Array.isArray(payRes.data)) {
      paymentRows = payRes.data as Array<Record<string, unknown>>;
    }
  }

  const localGmail = connRows.find((r) => r.observer_type === 'GMAIL') ?? null;
  const localSms = connRows.find((r) => r.observer_type === 'ANDROID_SMS') ?? null;

  const observations: StoredObservationSummary[] = obsRows.map((r) => {
    const mapped = mapObservationRow(r);
    // Elevate display status ONLY if the linked StayKosh payment order has authoritatively reconciled
    if (mapped.matchedPaymentId) {
      const linked = paymentRows.find((p) => String(p.id) === mapped.matchedPaymentId);
      if (linked) {
        if (linked.gateway_status === 'RECONCILED' && linked.gateway_settlement_state === 'RECONCILED') {
          mapped.verificationStatus = 'PAYMENT_RECONCILED';
          mapped.verificationStatusLabel = VERIFICATION_STATUS_LABELS.PAYMENT_RECONCILED;
          mapped.provisionalOnly = false;
        }
      }
    }
    return mapped;
  });

  // Also project recent authoritative YouPI-PG / Bank Statement payments that don't yet have an SMS/Gmail row
  for (const p of paymentRows) {
    const gs = String(p.gateway_status || '').toUpperCase();
    const ss = String(p.gateway_settlement_state || '').toUpperCase();
    if (gs !== 'RECONCILED' && gs !== 'MANUAL_REVIEW' && gs !== 'PENDING_VERIFICATION' && gs !== 'PROCESSING') {
      continue;
    }
    const payId = String(p.id);
    const alreadyInObs = observations.some((o) => o.matchedPaymentId === payId);
    if (alreadyInObs) continue;

    let amountPaiseStr = p.amount_paise ? String(p.amount_paise) : '0';
    if (amountPaiseStr === '0' && p.amount !== null && p.amount !== undefined) {
      try {
        amountPaiseStr = rupeesToPaiseBigInt(p.amount as number | string).toString();
      } catch {
        amountPaiseStr = '0';
      }
    }
    let amountRupees = '0.00';
    try {
      amountRupees = paiseBigIntToFixedRupeesString(BigInt(amountPaiseStr));
    } catch {
      amountRupees = '0.00';
    }

    let vStatus: ObservationVerificationStatus = 'AWAITING_AUTHORITATIVE_VERIFICATION';
    if (gs === 'RECONCILED' && ss === 'RECONCILED') {
      vStatus = 'PAYMENT_RECONCILED';
    } else if (gs === 'MANUAL_REVIEW') {
      vStatus = 'REJECTED_DUPLICATE_MISMATCH';
    }

    observations.push({
      id: `gw_${payId}`,
      source: gs === 'RECONCILED' ? 'BANK_STATEMENT' : 'YOUPI_PG',
      externalEventId: String(p.gateway_order_id || payId),
      fingerprint: String(p.gateway_order_id || payId),
      amountPaise: amountPaiseStr,
      amountRupees,
      direction: 'CREDIT',
      utr: (p.gateway_utr as string | null) || null,
      upiTrRef: (p.gateway_upi_tr_ref as string | null) || null,
      senderOrBank: 'YouPI-PG Ledger',
      receivingVpa: null,
      observedAt: String(p.gateway_reconciled_at || p.gateway_observed_at || p.created_at || ''),
      paymentReference: (p.reference_number as string | null) || null,
      matchedPaymentId: payId,
      matchedFeeId: (p.student_fees_id as string | null) || (p.fee_id as string | null) || null,
      verificationStatus: vStatus,
      verificationStatusLabel: VERIFICATION_STATUS_LABELS[vStatus],
      matchReason:
        gs === 'RECONCILED'
          ? 'Authoritative bank credit matched & rent ledger settled'
          : 'Student payment confirmation submitted; awaiting bank credit notification or CSV statement',
      isDuplicate: false,
      provisionalOnly: gs !== 'RECONCILED',
    });
  }

  // Derive normalized statuses combining local + upstream YouPI-PG states cleanly
  const upstreamGmailConn =
    (params.upstreamGmail?.connection as Record<string, unknown> | null | undefined) ?? null;
  const upstreamGmailStatus = String(upstreamGmailConn?.oauthStatus || '').toUpperCase();
  const localGmailStatus = String(localGmail?.status || '').toUpperCase();

  let gmailObserverStatus: SanitizedObserverOverview['gmailObserverStatus'] = 'DISCONNECTED';
  if (localGmailStatus === 'CONNECTED' || upstreamGmailStatus === 'CONNECTED') {
    gmailObserverStatus = 'CONNECTED';
  } else if (localGmailStatus === 'TOKEN_EXPIRED' || upstreamGmailStatus === 'TOKEN_EXPIRED') {
    gmailObserverStatus = 'TOKEN_EXPIRED';
  } else if (localGmailStatus === 'REVOKED' || upstreamGmailStatus === 'REVOKED') {
    gmailObserverStatus = 'REVOKED';
  } else if (localGmailStatus === 'ERROR' || upstreamGmailStatus === 'ERROR') {
    gmailObserverStatus = 'ERROR';
  }

  const activeLocalDevices = devRows.filter((d) => Boolean(d.is_active));
  const upstreamDevices = Array.isArray(params.upstreamAndroid?.devices)
    ? (params.upstreamAndroid?.devices as Array<Record<string, unknown>>)
    : [];
  const activeUpstreamDevices = upstreamDevices.filter((d) => Boolean(d.isActive));

  let smsObserverStatus: SanitizedObserverOverview['smsObserverStatus'] = 'DISCONNECTED';
  if (localSms?.consent_granted === false && localSms?.status === 'REVOKED') {
    smsObserverStatus = 'REVOKED';
  } else if (activeLocalDevices.some((d) => d.permission_status === 'CONNECTED')) {
    smsObserverStatus = 'CONNECTED';
  } else if (activeUpstreamDevices.length > 0) {
    smsObserverStatus = 'CONNECTED';
  } else if (
    localSms?.status === 'PERMISSION_REQUIRED' ||
    activeLocalDevices.some((d) => d.permission_status === 'PERMISSION_REQUIRED')
  ) {
    smsObserverStatus = 'PERMISSION_REQUIRED';
  } else if (localSms?.status === 'ERROR' || activeLocalDevices.some((d) => d.permission_status === 'ERROR')) {
    smsObserverStatus = 'ERROR';
  } else if (localSms?.consent_granted) {
    smsObserverStatus = 'PERMISSION_REQUIRED';
  }

  // Compute observation counters strictly from observer channels (`payment_transaction_observations`)
  const obsOnly = observations.filter((o) =>
    ['ANDROID_SMS', 'ANDROID_NOTIFICATION', 'GMAIL'].includes(o.source)
  );
  const detectedCount = obsOnly.filter((o) => !o.isDuplicate).length;
  const matchedCount = obsOnly.filter(
    (o) =>
      o.verificationStatus === 'POSSIBLE_PAYMENT_MATCH' ||
      o.verificationStatus === 'AWAITING_AUTHORITATIVE_VERIFICATION' ||
      o.verificationStatus === 'BANK_STATEMENT_MATCHED' ||
      o.verificationStatus === 'PAYMENT_RECONCILED'
  ).length;
  const unmatchedCount = obsOnly.filter((o) => o.verificationStatus === 'NOTIFICATION_DETECTED').length;
  const mismatchCount = obsOnly.filter((o) => o.verificationStatus === 'REJECTED_DUPLICATE_MISMATCH').length;
  const duplicateCount =
    Number(localGmail?.duplicate_count || 0) +
    Number(localSms?.duplicate_count || 0) +
    obsOnly.filter((o) => o.isDuplicate).length;

  const candidateTimestamps = [
    ...obsOnly.map((o) => o.observedAt),
    localGmail?.last_observation_at as string | undefined,
    localSms?.last_observation_at as string | undefined,
    ...activeLocalDevices.map((d) => d.last_observation_at as string | undefined),
    upstreamGmailConn?.lastObservationAt as string | undefined,
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0 && Number.isFinite(Date.parse(v)))
    .sort((a, b) => Date.parse(b) - Date.parse(a));

  const lastScanCandidates = [
    localSms?.last_synced_at as string | undefined,
    ...activeLocalDevices.map((d) => (d.last_scan_at || d.last_heartbeat_at) as string | undefined),
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0 && Number.isFinite(Date.parse(v)))
    .sort((a, b) => Date.parse(b) - Date.parse(a));

  const lastGmailCandidates = [
    localGmail?.last_synced_at as string | undefined,
    upstreamGmailConn?.lastPolledAt as string | undefined,
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0 && Number.isFinite(Date.parse(v)))
    .sort((a, b) => Date.parse(b) - Date.parse(a));

  const sanitizedDevices = devRows.map((d) => ({
    id: String(d.id),
    deviceName: String(d.device_name || 'Android Device'),
    deviceModel: (d.device_model as string | null) || null,
    appVersion: (d.app_version as string | null) || null,
    captureMode: String(d.capture_mode || 'SIDELOAD_SMS'),
    appFlavor: String(d.app_flavor || 'sideload-sms'),
    permissionStatus: String(d.permission_status || 'PERMISSION_REQUIRED'),
    isActive: Boolean(d.is_active),
    consentGrantedAt: (d.consent_granted_at as string | null) || null,
    revokedAt: (d.revoked_at as string | null) || null,
    revokedReason: (d.revoked_reason as string | null) || null,
    lastHeartbeatAt: (d.last_heartbeat_at as string | null) || null,
    lastScanAt: (d.last_scan_at as string | null) || null,
    lastObservationAt: (d.last_observation_at as string | null) || null,
    lastError: (d.last_error as string | null) || null,
    messagesObservedCount: Number(d.detected_count ?? 0),
  }));

  const localGmailMapped = localGmail
    ? {
        oauthStatus: String(localGmail.status || 'DISCONNECTED'),
        hasRefreshToken: Boolean(localGmail.status === 'CONNECTED' || localGmail.connected_email),
        isEnabled: localGmail.status === 'CONNECTED',
        connectedEmail: (localGmail.connected_email as string | null) || null,
        scopes: Array.isArray(localGmail.oauth_scopes) ? localGmail.oauth_scopes : [],
        tokenExpiresAt: (localGmail.token_expires_at as string | null) || null,
        consentGrantedAt: (localGmail.consent_granted_at as string | null) || null,
        consentRevokedAt: (localGmail.consent_revoked_at as string | null) || null,
        lastPolledAt: (localGmail.last_synced_at as string | null) || null,
        lastObservationAt: (localGmail.last_observation_at as string | null) || null,
        lastError: (localGmail.last_error as string | null) || null,
        emailsObservedCount: Number(localGmail.detected_count ?? 0),
      }
    : null;

  return {
    overview: {
      observerSchemaReady: schemaReady,
      smsObserverStatus,
      gmailObserverStatus,
      lastSuccessfulObservationAt: candidateTimestamps[0] || null,
      lastSmsScanAt: lastScanCandidates[0] || null,
      lastGmailSyncAt: lastGmailCandidates[0] || null,
      metrics: {
        detectedCount,
        matchedCount,
        unmatchedCount,
        duplicateCount,
        mismatchCount,
      },
      consents: {
        sms: {
          granted: Boolean(localSms?.consent_granted),
          grantedAt: (localSms?.consent_granted_at as string | null) || null,
          revokedAt: (localSms?.consent_revoked_at as string | null) || null,
          version: (localSms?.consent_version as string | null) || null,
        },
        gmail: {
          granted: Boolean(localGmail?.consent_granted),
          grantedAt: (localGmail?.consent_granted_at as string | null) || null,
          revokedAt: (localGmail?.consent_revoked_at as string | null) || null,
          version: (localGmail?.consent_version as string | null) || null,
        },
      },
      disclosures: {
        sms: SMS_OBSERVER_CONSENT_DISCLOSURE,
        gmail: GMAIL_OBSERVER_CONSENT_DISCLOSURE,
      },
      observations: observations.slice(0, 30),
      authoritativeMatchesCount: observations.filter(
        (o) => o.verificationStatus === 'PAYMENT_RECONCILED' || o.verificationStatus === 'BANK_STATEMENT_MATCHED'
      ).length,
      awaitingAuthoritativeCount: observations.filter(
        (o) =>
          o.verificationStatus === 'AWAITING_AUTHORITATIVE_VERIFICATION' ||
          o.verificationStatus === 'POSSIBLE_PAYMENT_MATCH'
      ).length,
    },
    localDevices: sanitizedDevices,
    localGmailConn: localGmailMapped,
  };
}

export async function handleStaykoshLocalObserverAction(
  serviceClient: SupabaseClient,
  params: {
    action: string;
    hostelId: string;
    ownerId: string;
    expectedReceivingVpa: string | null;
    body: Record<string, unknown>;
    origin: string;
    fetchImpl?: typeof fetch;
    viaDeviceHmac?: boolean;
  }
): Promise<{ handled: boolean; status: number; payload: Record<string, unknown> }> {
  const { action, hostelId, ownerId, expectedReceivingVpa, body, origin } = params;

  if (action === 'grant_consent') {
    const observerType = body.observerType === 'GMAIL' ? 'GMAIL' : body.observerType === 'ANDROID_SMS' ? 'ANDROID_SMS' : null;
    if (!observerType || body.consentAccepted !== true) {
      return {
        handled: true,
        status: 400,
        payload: {
          error: 'Explicit consentAccepted=true and valid observerType (GMAIL | ANDROID_SMS) are required.',
          code: 'CONSENT_REQUIRED',
        },
      };
    }

    const disclosure =
      observerType === 'GMAIL' ? GMAIL_OBSERVER_CONSENT_DISCLOSURE : SMS_OBSERVER_CONSENT_DISCLOSURE;
    const res = await grantObserverConsent(serviceClient, {
      hostelId,
      ownerId,
      observerType,
      consentText: `${disclosure.title}: ${disclosure.whyNeeded}`,
      receivingVpa: expectedReceivingVpa,
    });
    return {
      handled: true,
      status: 200,
      payload: {
        ok: true,
        observerType,
        consentGranted: true,
        consentVersion: OBSERVER_CONSENT_VERSION,
        schemaReady: res.schemaReady,
        status: res.status,
      },
    };
  }

  if (action === 'revoke_consent') {
    const observerType: ObserverType | null =
      body.observerType === 'GMAIL' ? 'GMAIL' : body.observerType === 'ANDROID_SMS' ? 'ANDROID_SMS' : null;
    if (!observerType) {
      return {
        handled: true,
        status: 400,
        payload: { error: 'observerType (GMAIL | ANDROID_SMS) is required' },
      };
    }
    if (observerType === 'GMAIL') {
      await disconnectLocalGmailObserver(serviceClient, {
        hostelId,
        ownerId,
        reason: typeof body.reason === 'string' ? body.reason : 'OWNER_REVOKED_CONSENT',
        fetchImpl: params.fetchImpl,
      });
    }
    const revoked = await revokeObserverConsentAndPurge(serviceClient, {
      hostelId,
      ownerId,
      observerType,
      purgeUnmatchedObservations: Boolean(body.purgeUnmatchedObservations),
      reason: typeof body.reason === 'string' ? body.reason : 'OWNER_REVOKED_CONSENT',
    });
    return {
      handled: true,
      status: 200,
      payload: {
        ok: true,
        revoked: true,
        observerType,
        schemaReady: revoked.schemaReady,
        purgedCount: revoked.purgedCount,
      },
    };
  }

  if (action === 'android_register_device') {
    if (body.consentAccepted !== true) {
      // Check stored consent first
      const { data: conn } = await serviceClient
        .from('payment_observer_connections')
        .select('consent_granted')
        .eq('hostel_id', hostelId)
        .eq('observer_type', 'ANDROID_SMS')
        .maybeSingle();
      if (!(conn as { consent_granted?: boolean } | null)?.consent_granted) {
        return {
          handled: true,
          status: 403,
          payload: {
            error: 'Explicit owner SMS consent must be confirmed before registering an Android device.',
            code: 'SMS_CONSENT_REQUIRED',
          },
        };
      }
    } else {
      await grantObserverConsent(serviceClient, {
        hostelId,
        ownerId,
        observerType: 'ANDROID_SMS',
        consentText: `${SMS_OBSERVER_CONSENT_DISCLOSURE.title}: ${SMS_OBSERVER_CONSENT_DISCLOSURE.whyNeeded}`,
        receivingVpa: expectedReceivingVpa,
      });
    }

    const deviceKey =
      typeof body.deviceKey === 'string' && body.deviceKey.trim().length >= 8
        ? body.deviceKey.trim().slice(0, 128)
        : `sk_dev_${randomBytes(12).toString('hex')}`;
    const deviceName =
      typeof body.deviceName === 'string' && body.deviceName.trim()
        ? body.deviceName.trim().slice(0, 80)
        : 'StayKosh Owner Android';
    const captureMode = body.captureMode === 'NOTIFICATION_LISTENER' ? 'NOTIFICATION_LISTENER' : 'SIDELOAD_SMS';
    const appFlavor = body.appFlavor === 'play-safe' ? 'play-safe' : 'sideload-sms';
    const permStatus =
      body.permissionStatus === 'CONNECTED'
        ? 'CONNECTED'
        : body.permissionStatus === 'ERROR'
        ? 'ERROR'
        : 'PERMISSION_REQUIRED';

    const rawDeviceSecret = `sk_devsec_${randomBytes(24).toString('hex')}`;
    let encryptedSecret: string | null = null;
    try {
      encryptedSecret = encryptMerchantSecret(rawDeviceSecret);
    } catch {
      encryptedSecret = null;
    }

    const nowIso = new Date().toISOString();
    const { data: devRow, error: devErr } = await serviceClient
      .from('payment_observer_devices')
      .upsert(
        {
          hostel_id: hostelId,
          owner_id: ownerId,
          device_key: deviceKey,
          device_name: deviceName,
          device_model: typeof body.deviceModel === 'string' ? body.deviceModel.slice(0, 80) : null,
          app_version: typeof body.appVersion === 'string' ? body.appVersion.slice(0, 32) : null,
          capture_mode: captureMode,
          app_flavor: appFlavor,
          permission_status: permStatus,
          ...(encryptedSecret ? { device_secret_encrypted: encryptedSecret } : {}),
          consent_granted: true,
          consent_granted_at: nowIso,
          is_active: true,
          revoked_at: null,
          revoked_reason: null,
          last_heartbeat_at: nowIso,
          updated_at: nowIso,
        },
        { onConflict: 'hostel_id,device_key' }
      )
      .select('id, device_name, capture_mode, app_flavor, permission_status, is_active')
      .single();

    if (devErr) {
      if (isMissingObserverSchemaError(devErr)) {
        return {
          handled: true,
          status: 503,
          payload: {
            error: 'Observer database tables are not yet applied in Supabase.',
            code: 'OBSERVER_SCHEMA_NOT_READY',
          },
        };
      }
      throw new Error(devErr.message || 'Failed registering Android observer device');
    }

    await serviceClient.from('payment_observer_connections').upsert(
      {
        hostel_id: hostelId,
        owner_id: ownerId,
        observer_type: 'ANDROID_SMS',
        receiving_vpa: expectedReceivingVpa,
        status: permStatus,
        consent_granted: true,
        consent_version: OBSERVER_CONSENT_VERSION,
        consent_granted_at: nowIso,
        last_synced_at: nowIso,
        updated_at: nowIso,
      },
      { onConflict: 'hostel_id,observer_type' }
    );

    await recordObserverConsentAudit(serviceClient, {
      hostelId,
      ownerId,
      observerType: 'ANDROID_SMS',
      action: 'ANDROID_DEVICE_REGISTERED',
      details: { captureMode, appFlavor, permissionStatus: permStatus },
    });

    return {
      handled: true,
      status: 200,
      payload: {
        ok: true,
        device: {
          id: (devRow as { id: string }).id,
          deviceName: (devRow as { device_name: string }).device_name,
          captureMode,
          appFlavor,
          permissionStatus: permStatus,
          isActive: true,
        },
        ...(encryptedSecret ? { deviceIngestSecret: rawDeviceSecret } : {}),
        disclosures: SMS_OBSERVER_CONSENT_DISCLOSURE,
      },
    };
  }

  if (action === 'android_heartbeat') {
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
    const permissionStatus =
      body.permissionStatus === 'CONNECTED' ||
      body.permissionStatus === 'PERMISSION_REQUIRED' ||
      body.permissionStatus === 'DISCONNECTED' ||
      body.permissionStatus === 'REVOKED' ||
      body.permissionStatus === 'ERROR'
        ? body.permissionStatus
        : 'CONNECTED';

    if (!deviceId) {
      return { handled: true, status: 400, payload: { error: 'deviceId is required' } };
    }

    const { data: devRow, error: devErr } = await serviceClient
      .from('payment_observer_devices')
      .select('id, is_active, permission_status, consent_granted, device_secret_encrypted')
      .eq('id', deviceId)
      .eq('hostel_id', hostelId)
      .eq('owner_id', ownerId)
      .maybeSingle();

    if (devErr && isMissingObserverSchemaError(devErr)) {
      return {
        handled: true,
        status: 503,
        payload: { error: 'Observer schema not applied yet', code: 'OBSERVER_SCHEMA_NOT_READY' },
      };
    }

    if (!devRow) {
      return { handled: true, status: 404, payload: { error: 'Android observer device not found' } };
    }
    const typedDev = devRow as {
      id: string;
      is_active?: boolean;
      consent_granted?: boolean;
      device_secret_encrypted?: string | null;
    };
    if (!typedDev.is_active) {
      return {
        handled: true,
        status: 403,
        payload: { error: 'Android observer device has been revoked by owner.', code: 'DEVICE_REVOKED' },
      };
    }

    let issuedDeviceSecret: string | null = null;
    let encryptedUpdate: string | null = null;
    if (body.requestDeviceIngestSecret === true && typedDev.consent_granted && params.viaDeviceHmac !== true) {
      if (typedDev.device_secret_encrypted) {
        try {
          issuedDeviceSecret = decryptMerchantSecret(typedDev.device_secret_encrypted);
        } catch {
          issuedDeviceSecret = null;
        }
      }
      if (!issuedDeviceSecret) {
        const fresh = `sk_devsec_${randomBytes(24).toString('hex')}`;
        try {
          encryptedUpdate = encryptMerchantSecret(fresh);
          issuedDeviceSecret = fresh;
        } catch {
          encryptedUpdate = null;
          issuedDeviceSecret = null;
        }
      }
    }

    const nowIso = new Date().toISOString();
    const lastError = typeof body.lastError === 'string' ? body.lastError.slice(0, 200) : null;
    await serviceClient
      .from('payment_observer_devices')
      .update({
        permission_status: permissionStatus,
        last_heartbeat_at: nowIso,
        ...(body.scanCompleted ? { last_scan_at: nowIso } : {}),
        ...(encryptedUpdate ? { device_secret_encrypted: encryptedUpdate } : {}),
        last_error: lastError,
        updated_at: nowIso,
      })
      .eq('id', deviceId);

    await serviceClient
      .from('payment_observer_connections')
      .update({
        status: permissionStatus,
        last_synced_at: nowIso,
        last_error: lastError,
        updated_at: nowIso,
      })
      .eq('hostel_id', hostelId)
      .eq('observer_type', 'ANDROID_SMS');

    return {
      handled: true,
      status: 200,
      payload: {
        ok: true,
        permissionStatus,
        syncedAt: nowIso,
        ...(issuedDeviceSecret ? { deviceIngestSecret: issuedDeviceSecret } : {}),
      },
    };
  }

  if (action === 'android_ingest_event') {
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
    const signalKind = body.signalKind === 'NOTIFICATION' ? 'NOTIFICATION' : 'SMS';
    const rawText = typeof body.text === 'string' ? body.text : '';
    const sender = typeof body.sender === 'string' ? body.sender : '';
    const packageName = typeof body.packageName === 'string' ? body.packageName.trim() : '';

    if (deviceId) {
      const { data: devRow } = await serviceClient
        .from('payment_observer_devices')
        .select('id, is_active, permission_status, consent_granted, capture_mode, app_flavor')
        .eq('id', deviceId)
        .eq('hostel_id', hostelId)
        .eq('owner_id', ownerId)
        .maybeSingle();

      if (!devRow || !(devRow as { is_active?: boolean }).is_active) {
        return {
          handled: true,
          status: 403,
          payload: { error: 'Device not active or revoked.', code: 'DEVICE_REVOKED' },
        };
      }
      if (!(devRow as { consent_granted?: boolean }).consent_granted) {
        return {
          handled: true,
          status: 403,
          payload: { error: 'Owner SMS consent is not granted for this device.', code: 'SMS_CONSENT_REQUIRED' },
        };
      }
    } else {
      const { data: connRow } = await serviceClient
        .from('payment_observer_connections')
        .select('consent_granted, status')
        .eq('hostel_id', hostelId)
        .eq('observer_type', 'ANDROID_SMS')
        .maybeSingle();
      if (!(connRow as { consent_granted?: boolean } | null)?.consent_granted || (connRow as { status?: string } | null)?.status === 'REVOKED') {
        return {
          handled: true,
          status: 403,
          payload: { error: 'Owner SMS consent is required before ingesting SMS alerts.', code: 'SMS_CONSENT_REQUIRED' },
        };
      }
    }

    if (signalKind === 'NOTIFICATION' && (!packageName || !PLAY_SAFE_UPI_PACKAGES.has(packageName))) {
      return {
        handled: true,
        status: 403,
        payload: {
          error: 'Notification package is not on StayKosh allowlist of banking/UPI apps.',
          code: 'DISALLOWED_NOTIFICATION_PACKAGE',
        },
      };
    }

    const parsedOutcome = parseTransactionNotification({
      source: signalKind === 'SMS' ? 'ANDROID_SMS' : 'ANDROID_NOTIFICATION',
      text: rawText,
      sender: sender || packageName,
      receivedAt: (body.observedAt as string | number | undefined) || new Date().toISOString(),
      enforceBankDomain: false,
    });

    if (!parsedOutcome.accepted) {
      return {
        handled: true,
        status: 200,
        payload: {
          ok: true,
          accepted: false,
          observed: false,
          ignoredReason: parsedOutcome.reason,
        },
      };
    }

    let extId: string;
    const rawExtId = body.externalEventId;
    if (rawExtId === undefined || rawExtId === null || rawExtId === '') {
      extId = `mob_${parsedOutcome.parsed.fingerprint.slice(0, 32)}`;
    } else {
      const extIdCheck = validateExternalEventId(rawExtId);
      if (!extIdCheck.valid) {
        return {
          handled: true,
          status: 400,
          payload: {
            ok: false,
            error: 'Invalid externalEventId format. Only 1–128 characters from [a-zA-Z0-9._:-] are permitted.',
            code: 'INVALID_EXTERNAL_EVENT_ID',
          },
        };
      }
      extId = extIdCheck.value;
    }

    const ingested = await ingestAndMatchTransactionObservation(serviceClient, {
      hostelId,
      ownerId,
      deviceId: deviceId || null,
      source: signalKind === 'SMS' ? 'ANDROID_SMS' : 'ANDROID_NOTIFICATION',
      externalEventId: extId,
      parsed: parsedOutcome.parsed,
      expectedReceivingVpa,
      ingestedAt: new Date().toISOString(),
    });

    if (deviceId && !ingested.duplicate) {
      const nowIso = new Date().toISOString();
      const { data: d } = await serviceClient
        .from('payment_observer_devices')
        .select('detected_count')
        .eq('id', deviceId)
        .maybeSingle();
      await serviceClient
        .from('payment_observer_devices')
        .update({
          permission_status: 'CONNECTED',
          last_heartbeat_at: nowIso,
          last_observation_at: nowIso,
          detected_count: Number((d as { detected_count?: number } | null)?.detected_count || 0) + 1,
          updated_at: nowIso,
        })
        .eq('id', deviceId);
    }

    return {
      handled: true,
      status: 200,
      payload: {
        ok: true,
        accepted: true,
        observed: !ingested.duplicate,
        duplicate: ingested.duplicate,
        schemaReady: ingested.schemaReady,
        verificationStatus: ingested.match.verificationStatus,
        verificationStatusLabel: ingested.match.verificationStatusLabel,
        matchReason: ingested.match.matchReason,
        provisionalOnly: true,
        observation: ingested.observation,
      },
    };
  }

  if (action === 'gmail_oauth_start' && resolveLocalGmailOAuthConfig(origin).configured) {
    if (body.consentAccepted === true) {
      await grantObserverConsent(serviceClient, {
        hostelId,
        ownerId,
        observerType: 'GMAIL',
        consentText: `${GMAIL_OBSERVER_CONSENT_DISCLOSURE.title}: ${GMAIL_OBSERVER_CONSENT_DISCLOSURE.whyNeeded}`,
        receivingVpa: expectedReceivingVpa,
      });
    }
    const returnUrl =
      typeof body.returnUrl === 'string' && body.returnUrl.trim()
        ? body.returnUrl.trim()
        : `${origin}/owner/payments`;
    try {
      const started = await startLocalGmailOAuth(serviceClient, {
        hostelId,
        ownerId,
        returnUrl,
        fallbackOrigin: origin,
      });
      return {
        handled: true,
        status: 200,
        payload: { ok: true, mode: 'staykosh_local', ...started },
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to start Gmail OAuth';
      return {
        handled: true,
        status: msg.toLowerCase().includes('consent') ? 403 : 400,
        payload: { error: msg },
      };
    }
  }

  if (action === 'gmail_poll' && resolveLocalGmailOAuthConfig(origin).configured) {
    const res = await pollLocalGmailTransactions(serviceClient, {
      hostelId,
      ownerId,
      expectedReceivingVpa,
      fallbackOrigin: origin,
      fetchImpl: params.fetchImpl,
    });
    if (res.reason !== 'GMAIL_NOT_CONNECTED_OR_CONSENT_MISSING' && res.reason !== 'OBSERVER_SCHEMA_NOT_READY') {
      return {
        handled: true,
        status: res.polled ? 200 : 400,
        payload: {
          ok: res.polled,
          ...res,
          ...(res.polled ? {} : { error: `Gmail sync issue: ${res.reason}` }),
        },
      };
    }
  }

  if (action === 'gmail_disconnect') {
    await disconnectLocalGmailObserver(serviceClient, {
      hostelId,
      ownerId,
      reason: 'OWNER_DISCONNECTED_FROM_STAYKOSH',
      fetchImpl: params.fetchImpl,
    });
    // Allow upstream YouPI-PG disconnect to run as well in caller if adapter exists
    return { handled: false, status: 200, payload: { ok: true, localDisconnected: true } };
  }

  return { handled: false, status: 200, payload: {} };
}

const MAX_DEVICE_CLOCK_SKEW_MS = 300_000;

export async function authenticateAndroidDeviceHmacRequest(
  serviceClient: SupabaseClient,
  params: {
    deviceId: string;
    timestampHeader: string;
    signatureHeader: string;
    rawBody: string;
    method: string;
    path: string;
  }
): Promise<
  | { ok: true; deviceId: string; hostelId: string; ownerId: string }
  | { ok: false; status: number; code: string; error: string }
> {
  const deviceId = params.deviceId.trim();
  const tsRaw = params.timestampHeader.trim();
  const sigHex = params.signatureHeader.trim().toLowerCase();

  if (!deviceId || !tsRaw || !/^[0-9a-f]{64}$/.test(sigHex)) {
    return {
      ok: false,
      status: 401,
      code: 'INVALID_DEVICE_AUTH_HEADERS',
      error: 'Valid Android device ID, timestamp, and HMAC signature headers are required.',
    };
  }

  const tsNum = Number(tsRaw);
  if (!Number.isFinite(tsNum) || tsNum <= 0) {
    return {
      ok: false,
      status: 401,
      code: 'INVALID_DEVICE_TIMESTAMP',
      error: 'Invalid Android device request timestamp.',
    };
  }
  const tsMs = tsRaw.length <= 10 ? tsNum * 1000 : tsNum;
  if (Math.abs(Date.now() - tsMs) > MAX_DEVICE_CLOCK_SKEW_MS) {
    return {
      ok: false,
      status: 401,
      code: 'STALE_DEVICE_TIMESTAMP',
      error: 'Android device request timestamp is outside the permitted 5-minute window.',
    };
  }

  const { data: devRow, error: devErr } = await serviceClient
    .from('payment_observer_devices')
    .select('id, hostel_id, owner_id, is_active, consent_granted, device_secret_encrypted')
    .eq('id', deviceId)
    .maybeSingle();

  if (devErr) {
    if (isMissingObserverSchemaError(devErr)) {
      return {
        ok: false,
        status: 503,
        code: 'OBSERVER_SCHEMA_NOT_READY',
        error: 'Observer database schema is not ready.',
      };
    }
    return {
      ok: false,
      status: 500,
      code: 'DEVICE_LOOKUP_FAILED',
      error: devErr.message || 'Unable to verify Android observer device.',
    };
  }

  const typed = (devRow as {
    id?: string;
    hostel_id?: string;
    owner_id?: string;
    is_active?: boolean;
    consent_granted?: boolean;
    device_secret_encrypted?: string | null;
  } | null) || null;

  if (!typed || !typed.id || !typed.is_active) {
    return {
      ok: false,
      status: 403,
      code: 'DEVICE_REVOKED',
      error: 'Android observer device is inactive or revoked.',
    };
  }
  if (!typed.consent_granted) {
    return {
      ok: false,
      status: 403,
      code: 'SMS_CONSENT_REQUIRED',
      error: 'Owner SMS consent is not granted for this device.',
    };
  }
  if (!typed.device_secret_encrypted || !typed.hostel_id || !typed.owner_id) {
    return {
      ok: false,
      status: 401,
      code: 'DEVICE_CREDENTIAL_NOT_CONFIGURED',
      error: 'Device background upload credential is not provisioned.',
    };
  }

  const { data: connRow } = await serviceClient
    .from('payment_observer_connections')
    .select('consent_granted, status')
    .eq('hostel_id', typed.hostel_id)
    .eq('observer_type', 'ANDROID_SMS')
    .maybeSingle();

  const conn = (connRow as { consent_granted?: boolean; status?: string } | null) || null;
  if (!conn?.consent_granted || conn.status === 'REVOKED') {
    return {
      ok: false,
      status: 403,
      code: 'SMS_CONSENT_REQUIRED',
      error: 'Owner Android SMS observer consent is revoked or inactive.',
    };
  }

  let deviceSecret: string;
  try {
    deviceSecret = decryptMerchantSecret(typed.device_secret_encrypted);
  } catch {
    return {
      ok: false,
      status: 401,
      code: 'DEVICE_CREDENTIAL_UNREADABLE',
      error: 'Device background credential could not be decrypted.',
    };
  }

  const canonical = `${tsRaw}.${params.method.toUpperCase()}.${params.path}.${params.rawBody}`;
  const expectedHex = createHmac('sha256', deviceSecret).update(canonical, 'utf8').digest('hex');

  const sigBuf = Buffer.from(sigHex, 'hex');
  const expBuf = Buffer.from(expectedHex, 'hex');
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    return {
      ok: false,
      status: 401,
      code: 'INVALID_DEVICE_SIGNATURE',
      error: 'Android device HMAC signature verification failed.',
    };
  }

  return {
    ok: true,
    deviceId: typed.id,
    hostelId: typed.hostel_id,
    ownerId: typed.owner_id,
  };
}
