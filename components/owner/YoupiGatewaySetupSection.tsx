'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  ShieldCheck,
  AlertCircle,
  CheckCircle2,
  RefreshCw,
  Power,
  Building2,
  Info,
  MailWarning,
  Smartphone,
  FileSpreadsheet,
  ExternalLink,
  Trash2,
  QrCode,
  Loader2,
} from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '@/lib/auth/context';
import { supabase } from '@/lib/supabase/client';

const UPI_VPA_RE = /^[a-z0-9._-]{2,256}@[a-z0-9.-]{2,64}$/i;

async function getOwnerAuthHeaders(extra: Record<string, string> = {}): Promise<Record<string, string>> {
  const headers: Record<string, string> = { ...extra };
  try {
    const res = await supabase?.auth?.getSession?.();
    const token = res?.data?.session?.access_token;
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
  } catch {
    // Fallback cleanly to cookie credentials in browser/test environments
  }
  return headers;
}

interface YoupiVerificationResult {
  verified: boolean;
  checkedAt: string;
  hostelReady: boolean;
  gatewayEnabled: boolean;
  summary: string;
  checks?: {
    mappingPresent?: boolean;
    upstreamReachable?: boolean;
    merchantActive?: boolean;
    receivingAccountActive?: boolean;
    vpaMatches?: boolean;
    webhookConfigured?: boolean;
  };
  receivingAccount?: {
    vpa: string | null;
    payeeName: string | null;
    isActive: boolean;
    paymentMode: string;
    providerEnvironment: string;
  } | null;
  warnings?: string[];
  error?: string;
}

interface RedactedYoupiVerificationSummary {
  verified: boolean;
  checkedAt: string | null;
  status: string | null;
  summary?: string | null;
  checks?: YoupiVerificationResult['checks'];
}

interface HostelOption {
  id: string;
  name: string;
}

interface UpiPaymentMethodOption {
  id: string;
  hostel_id: string;
  payment_type: string;
  upi_id?: string | null;
  account_holder_name?: string | null;
  is_active: boolean;
}

interface OwnerSafeHostelYoupiStatus {
  hostelId: string;
  hostelName?: string | null;
  configured: boolean;
  merchantConnected: boolean;
  receivingAccountConnected: boolean;
  paymentNotificationsConnected: boolean;
  paymentMethodId: string | null;
  payeeVpa: string | null;
  payeeName: string | null;
  credentialEnvironment: 'LIVE' | 'TEST' | 'SANDBOX' | null;
  isActive: boolean;
  updatedAt: string | null;
  lastVerification?: RedactedYoupiVerificationSummary | null;
}

interface YoupiGatewayConfigStatus {
  enabled: boolean;
  provider: string;
  mode: 'disabled' | 'sandbox' | 'live';
  youpiConfigured: boolean;
  encryptionConfigured: boolean;
  statementImportConfigured: boolean;
  hostelConfigured: boolean | null;
  schemaReady: boolean;
}

interface YoupiGatewaySetupSectionProps {
  hostels: HostelOption[];
  selectedHostelId: string;
  onSelectHostelId?: (hostelId: string) => void;
  paymentMethods: UpiPaymentMethodOption[];
}

export function YoupiGatewaySetupSection({
  hostels,
  selectedHostelId,
  onSelectHostelId,
  paymentMethods,
}: YoupiGatewaySetupSectionProps) {
  const { user } = useAuth();
  const [config, setConfig] = useState<YoupiGatewayConfigStatus | null>(null);
  const [mapping, setMapping] = useState<OwnerSafeHostelYoupiStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [togglingActive, setTogglingActive] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyingSync, setVerifyingSync] = useState(false);
  const [verification, setVerification] = useState<YoupiVerificationResult | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const verifyInFlightRef = useRef(false);

  // Owner-editable UPI display & status fields (merchant IDs, RA IDs, API keys, and webhook secrets are platform-admin only)
  const [linkedPaymentMethodId, setLinkedPaymentMethodId] = useState('');
  const [payeeVpa, setPayeeVpa] = useState('');
  const [payeeName, setPayeeName] = useState('');
  const [isActive, setIsActive] = useState(true);

  // Provisional observer V2 state (Direct UPI only)
  const [observerUpstreamOk, setObserverUpstreamOk] = useState(false);
  const [gmailState, setGmailState] = useState<{
    oauthConfigured?: boolean;
    connection?: {
      oauthStatus?: string;
      connectedEmail?: string | null;
      lastPolledAt?: string | null;
      emailsObservedCount?: number;
      lastError?: string | null;
    } | null;
    disclosures?: { complianceNote?: string };
  } | null>(null);
  const [androidDevices, setAndroidDevices] = useState<
    Array<{
      id: string;
      deviceName: string;
      captureMode: string;
      appFlavor: string;
      isActive: boolean;
      lastHeartbeatAt?: string | null;
      messagesObservedCount?: number;
    }>
  >([]);
  const [androidCaptureMode, setAndroidCaptureMode] = useState<'NOTIFICATION_LISTENER' | 'SIDELOAD_SMS'>('NOTIFICATION_LISTENER');
  const [pairingInfo, setPairingInfo] = useState<{
    pairToken?: string;
    allowedCaptureMode?: string;
    consentText?: string;
    expiresAt?: string;
    baseUrl?: string | null;
  } | null>(null);
  const [observerBusy, setObserverBusy] = useState<string | null>(null);
  const [gmailConsentAccepted, setGmailConsentAccepted] = useState(false);
  const [androidConsentAccepted, setAndroidConsentAccepted] = useState(false);

  const hostelUpiMethods = paymentMethods.filter(
    (m) =>
      m.hostel_id === selectedHostelId &&
      String(m.payment_type || '').toLowerCase() === 'upi'
  );

  const loadGatewayState = useCallback(async (options?: { preserveVerification?: boolean }) => {
    const preserveVerification = Boolean(options?.preserveVerification);
    if (!user?.id || !selectedHostelId) {
      setMapping(null);
      if (!preserveVerification) {
        setVerification(null);
      }
      return;
    }

    setLoading(true);
    setLoadError(null);
    if (!preserveVerification) {
      setVerification(null);
    }
    try {
      const authHeaders = await getOwnerAuthHeaders();
      const getInit: RequestInit = {
        credentials: 'same-origin',
        cache: 'no-store',
        ...(authHeaders.Authorization ? { headers: authHeaders } : {}),
      };
      const [cfgRes, mapRes] = await Promise.all([
        fetch(`/api/payments/youpi/config?hostelId=${encodeURIComponent(selectedHostelId)}`, getInit),
        fetch(`/api/owner/payments/youpi-mapping?hostelId=${encodeURIComponent(selectedHostelId)}`, getInit),
      ]);

      let loadedConfig: YoupiGatewayConfigStatus | null = null;
      if (cfgRes && cfgRes.ok && typeof cfgRes.json === 'function') {
        loadedConfig = (await cfgRes.json().catch(() => null)) as YoupiGatewayConfigStatus | null;
        if (loadedConfig) setConfig(loadedConfig);
      }

      if (!mapRes || typeof mapRes.json !== 'function') {
        return;
      }
      const mapJson = (await mapRes.json().catch(() => ({}))) as {
        mapping?: OwnerSafeHostelYoupiStatus;
        error?: string;
      };
      if (!mapRes.ok) {
        throw new Error(mapJson.error || 'Failed to inspect hostel YouPI status');
      }

      const nextMap = mapJson.mapping ?? null;
      setMapping(nextMap);

      if (!preserveVerification && nextMap?.lastVerification) {
        setVerification({
          verified: Boolean(nextMap.lastVerification.verified),
          checkedAt:
            nextMap.lastVerification.checkedAt ||
            nextMap.updatedAt ||
            new Date().toISOString(),
          hostelReady: Boolean(nextMap.configured),
          gatewayEnabled: Boolean(loadedConfig?.enabled),
          summary:
            nextMap.lastVerification.summary ||
            (nextMap.lastVerification.verified
              ? 'Merchant verification successful.'
              : 'Previous configuration verification incomplete.'),
          checks: nextMap.lastVerification.checks,
          receivingAccount: nextMap.payeeVpa
            ? {
                vpa: nextMap.payeeVpa,
                payeeName: nextMap.payeeName ?? null,
                isActive: nextMap.isActive,
                paymentMode: 'DIRECT_UPI',
                providerEnvironment: nextMap.credentialEnvironment === 'LIVE' ? 'LIVE' : 'SANDBOX',
              }
            : null,
        });
      }

      setLinkedPaymentMethodId(nextMap?.paymentMethodId || '');
      setPayeeVpa(nextMap?.payeeVpa || '');
      setPayeeName(nextMap?.payeeName || '');
      setIsActive(nextMap?.receivingAccountConnected ? nextMap.isActive : true);

      if (nextMap?.configured) {
        const obsRes = await fetch(
          `/api/owner/payments/youpi-observers?hostelId=${encodeURIComponent(selectedHostelId)}`,
          getInit
        ).catch(() => null);
        if (obsRes && obsRes.ok) {
          const obsJson = (await obsRes.json().catch(() => null)) as {
            upstreamReachable?: boolean;
            gmail?: {
              oauthConfigured?: boolean;
              connection?: {
                oauthStatus?: string;
                connectedEmail?: string | null;
                lastPolledAt?: string | null;
                emailsObservedCount?: number;
                lastError?: string | null;
              } | null;
              disclosures?: { complianceNote?: string };
            } | null;
            android?: {
              devices?: Array<{
                id: string;
                deviceName: string;
                captureMode: string;
                appFlavor: string;
                isActive: boolean;
                lastHeartbeatAt?: string | null;
                messagesObservedCount?: number;
              }>;
            } | null;
          } | null;
          if (obsJson) {
            setObserverUpstreamOk(Boolean(obsJson.upstreamReachable));
            setGmailState(obsJson.gmail ?? null);
            setAndroidDevices(Array.isArray(obsJson.android?.devices) ? obsJson.android.devices : []);
          }
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to load YouPI gateway settings';
      setLoadError(msg);
    } finally {
      setLoading(false);
    }
  }, [selectedHostelId, user?.id]);

  useEffect(() => {
    void loadGatewayState();
  }, [loadGatewayState]);

  const handleSaveMapping = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedHostelId) {
      toast.error('Please select a hostel first.');
      return;
    }
    if (!mapping?.receivingAccountConnected) {
      toast.error('Online UPI gateway must be provisioned by platform support before saving settings.');
      return;
    }

    const cleanVpa = payeeVpa.trim();
    if (cleanVpa && (!UPI_VPA_RE.test(cleanVpa) || cleanVpa.includes('..'))) {
      toast.error('Invalid Receiving UPI ID format (e.g. hostel@okicici).');
      return;
    }

    const payload: Record<string, unknown> = {
      hostelId: selectedHostelId,
      isActive,
      paymentMethodId: linkedPaymentMethodId || null,
    };
    if (cleanVpa) payload.payeeVpa = cleanVpa;
    if (payeeName.trim()) payload.payeeName = payeeName.trim();

    setSaving(true);
    try {
      const postHeaders = await getOwnerAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/owner/payments/youpi-mapping', {
        method: 'POST',
        headers: postHeaders,
        credentials: 'same-origin',
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => ({}))) as {
        mapping?: OwnerSafeHostelYoupiStatus;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error || 'Failed to save UPI gateway settings');
      }

      if (json.mapping) {
        setMapping(json.mapping);
      }
      toast.success('Hostel UPI gateway settings saved cleanly.');
      await loadGatewayState();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'Failed to save UPI settings');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async () => {
    if (!mapping?.receivingAccountConnected) {
      return;
    }
    const nextState = !mapping.isActive;
    setTogglingActive(true);
    try {
      const postHeaders = await getOwnerAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/owner/payments/youpi-mapping', {
        method: 'POST',
        headers: postHeaders,
        credentials: 'same-origin',
        body: JSON.stringify({
          hostelId: selectedHostelId,
          paymentMethodId: mapping.paymentMethodId,
          payeeVpa: mapping.payeeVpa,
          payeeName: mapping.payeeName,
          isActive: nextState,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        mapping?: OwnerSafeHostelYoupiStatus;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error || 'Failed to update gateway activation state');
      }
      if (json.mapping) setMapping(json.mapping);
      setIsActive(nextState);
      toast.success(
        nextState
          ? 'Hostel YouPI gateway activated for new student rent payments.'
          : 'Hostel YouPI gateway deactivated. New student orders blocked; in-flight orders stay protected.'
      );
      await loadGatewayState();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'Unable to toggle status');
    } finally {
      setTogglingActive(false);
    }
  };

  const handleVerifyConfiguration = async (syncVpa = false) => {
    if (verifyInFlightRef.current) {
      return;
    }
    if (!selectedHostelId) {
      toast.error('Please select a hostel first.');
      return;
    }
    const cleanVpa = payeeVpa.trim();
    if (syncVpa && cleanVpa && (!UPI_VPA_RE.test(cleanVpa) || cleanVpa.includes('..'))) {
      toast.error('Enter a valid Receiving UPI ID before syncing.');
      return;
    }

    verifyInFlightRef.current = true;
    setVerifying(true);
    setVerifyingSync(syncVpa);

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let didTimeout = false;
    const timeoutId = controller
      ? setTimeout(() => {
          didTimeout = true;
          controller.abort();
        }, 25_000)
      : null;

    try {
      const postHeaders = await getOwnerAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/owner/payments/youpi-verify', {
        method: 'POST',
        headers: postHeaders,
        credentials: 'same-origin',
        ...(controller ? { signal: controller.signal } : {}),
        body: JSON.stringify({
          hostelId: selectedHostelId,
          syncVpa,
          ...(cleanVpa ? { payeeVpa: cleanVpa } : {}),
          ...(payeeName.trim() ? { payeeName: payeeName.trim() } : {}),
        }),
      });

      let json: Partial<YoupiVerificationResult> = {};
      if (typeof res.json === 'function') {
        json = ((await res.json().catch(() => null)) || {}) as Partial<YoupiVerificationResult>;
      } else if (typeof res.text === 'function') {
        const raw = await res.text().catch(() => '');
        try {
          json = (raw ? JSON.parse(raw) : {}) as Partial<YoupiVerificationResult>;
        } catch {
          json = {};
        }
      }

      const safeMsg =
        (typeof json.summary === 'string' && json.summary.trim()) ||
        (typeof json.error === 'string' && json.error.trim()) ||
        '';

      if (!res.ok && !json.checks) {
        throw new Error(safeMsg || `Verification failed (HTTP ${res.status})`);
      }

      const normalizedResult: YoupiVerificationResult = {
        verified: Boolean(json.verified),
        checkedAt:
          typeof json.checkedAt === 'string' && json.checkedAt.trim()
            ? json.checkedAt
            : new Date().toISOString(),
        hostelReady: Boolean(json.hostelReady),
        gatewayEnabled: Boolean(json.gatewayEnabled ?? config?.enabled),
        summary:
          safeMsg ||
          (json.verified
            ? 'Hostel YouPI-PG configuration verified.'
            : 'Configuration verification incomplete.'),
        ...(typeof json.error === 'string' && json.error.trim() ? { error: json.error.trim() } : {}),
        ...(json.checks ? { checks: json.checks } : {}),
        ...(json.receivingAccount !== undefined ? { receivingAccount: json.receivingAccount } : {}),
        ...(Array.isArray(json.warnings) ? { warnings: json.warnings } : {}),
      };

      setVerification(normalizedResult);
      if (normalizedResult.verified) {
        toast.success(normalizedResult.summary);
        try {
          await loadGatewayState({ preserveVerification: true });
        } catch {
          // Non-fatal: keep verified result panel visible even if secondary state refresh blips
        }
      } else {
        toast.error(normalizedResult.summary || normalizedResult.error || 'Configuration verification incomplete.');
      }
    } catch (err: unknown) {
      const errName =
        typeof err === 'object' && err !== null && 'name' in err
          ? String((err as { name?: unknown }).name || '')
          : '';
      const errMessage =
        typeof err === 'object' && err !== null && 'message' in err
          ? String((err as { message?: unknown }).message || '')
          : err instanceof Error
            ? err.message
            : '';
      const isTimeout =
        didTimeout || errName === 'TimeoutError' || errName === 'AbortError';
      const isNetworkError =
        !isTimeout &&
        (err instanceof TypeError || errName === 'TypeError') &&
        /fetch|network/i.test(errMessage);
      const msg = isTimeout
        ? 'Verification request timed out while contacting YouPI-PG. Please try again.'
        : isNetworkError
          ? 'Network error contacting StayKosh verification API. Check your connection and retry.'
          : errMessage
            ? errMessage
            : 'Unable to verify YouPI configuration.';

      toast.error(msg);
      setVerification({
        verified: false,
        checkedAt: new Date().toISOString(),
        hostelReady: false,
        gatewayEnabled: Boolean(config?.enabled),
        summary: msg,
        error: msg,
      });
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      verifyInFlightRef.current = false;
      setVerifying(false);
      setVerifyingSync(false);
    }
  };

  const runObserverAction = async (action: string, extra: Record<string, unknown> = {}) => {
    if (!selectedHostelId) return null;
    setObserverBusy(action);
    try {
      const postHeaders = await getOwnerAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/owner/payments/youpi-observers', {
        method: 'POST',
        headers: postHeaders,
        credentials: 'same-origin',
        body: JSON.stringify({ hostelId: selectedHostelId, action, ...extra }),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        throw new Error((typeof json.error === 'string' && json.error) || `Action ${action} failed`);
      }
      return json;
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'Observer operation failed');
      return null;
    } finally {
      setObserverBusy(null);
    }
  };

  const handleStartGmailOAuth = async () => {
    if (!gmailConsentAccepted) {
      toast.error('Please review the Gmail privacy notice and check explicit consent first.');
      return;
    }
    const json = await runObserverAction('gmail_oauth_start', {
      consentAccepted: true,
      returnUrl: typeof window !== 'undefined' ? window.location.href.split('?')[0] : undefined,
    });
    const authUrl = typeof json?.authorizationUrl === 'string' ? json.authorizationUrl : '';
    if (authUrl && typeof window !== 'undefined') {
      window.location.assign(authUrl);
    }
  };

  const handlePollGmail = async () => {
    const json = await runObserverAction('gmail_poll');
    if (json) {
      toast.success(`Gmail polled: ${Number(json.observedCount ?? 0)} provisional payment signals recorded.`);
      await loadGatewayState();
    }
  };

  const handleDisconnectGmail = async () => {
    const json = await runObserverAction('gmail_disconnect');
    if (json) {
      setGmailConsentAccepted(false);
      toast.success('Gmail observer disconnected and OAuth token revoked.');
      await loadGatewayState();
    }
  };

  const handleCreateAndroidPairToken = async () => {
    if (!androidConsentAccepted) {
      toast.error('Please check explicit Android payment notification consent before generating a pair token.');
      return;
    }
    const json = await runObserverAction('android_pair_token', {
      allowedCaptureMode: androidCaptureMode,
      consentAccepted: true,
    });
    if (json && typeof json.pairToken === 'string') {
      setPairingInfo({
        pairToken: json.pairToken,
        allowedCaptureMode: String(json.allowedCaptureMode || androidCaptureMode),
        consentText: typeof json.consentText === 'string' ? json.consentText : undefined,
        expiresAt: typeof json.expiresAt === 'string' ? json.expiresAt : undefined,
        baseUrl: typeof json.baseUrl === 'string' ? json.baseUrl : null,
      });
      toast.success('Single-use Android companion pairing token generated (valid 10 minutes).');
    }
  };

  const handleRevokeAndroidDevice = async (deviceId: string) => {
    const json = await runObserverAction('android_revoke_device', { deviceId });
    if (json) {
      toast.success('Android companion device revoked immediately.');
      await loadGatewayState();
    }
  };

  return (
    <div className="space-y-6">
      <div className="bg-card rounded-2xl border border-border p-6 shadow-sm space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 border-b border-border pb-4">
          <div className="space-y-1">
            <h2 className="text-lg font-bold text-foreground flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-emerald-600" />
              Online UPI Gateway – YouPI-PG
            </h2>
            <p className="text-xs text-muted-foreground">
              Manage Direct UPI settings and verify online checkout readiness for your hostel. Gateway credentials and platform provisioning are managed securely on the server.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {config && (
              <span
                className={`text-[10px] font-bold uppercase tracking-wider px-2.5 py-1 rounded-full border ${
                  config.enabled
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900'
                    : 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900'
                }`}
              >
                {config.enabled
                  ? `Gateway Active (${String(config.mode || 'sandbox').toUpperCase()})`
                  : 'Gateway Inactive (Pre-Activation)'}
              </span>
            )}
            {mapping?.receivingAccountConnected && (
              <button
                type="button"
                onClick={handleToggleActive}
                disabled={togglingActive || loading}
                className={`text-xs font-semibold px-3 py-1.5 rounded-lg border flex items-center gap-1.5 transition ${
                  mapping.isActive
                    ? 'border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100'
                    : 'border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                } disabled:opacity-50`}
              >
                <Power size={13} />
                {togglingActive ? 'Updating...' : mapping.isActive ? 'Deactivate Hostel Gateway' : 'Activate Hostel Gateway'}
              </button>
            )}
          </div>
        </div>

        {/* Multi-hostel selector sync */}
        {hostels.length > 0 && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-900/50 border border-border">
            <div className="flex items-center gap-2.5 text-xs">
              <Building2 size={16} className="text-primary shrink-0" />
              <div>
                <span className="font-semibold text-foreground">Selected Hostel Scope:</span>{' '}
                <span className="text-muted-foreground">
                  {hostels.find((h) => h.id === selectedHostelId)?.name || 'None'}
                </span>
              </div>
            </div>
            {hostels.length > 1 && onSelectHostelId && (
              <select
                value={selectedHostelId}
                onChange={(e) => onSelectHostelId(e.target.value)}
                aria-label="Select hostel for YouPI setup"
                className="h-8 px-2.5 rounded-lg border border-border bg-card text-xs font-medium"
              >
                {hostels.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.name}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}

        {/* Prerequisite / environment notices */}
        {config && !config.encryptionConfigured && (
          <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900/60 text-xs text-rose-800 dark:text-rose-200 flex items-start gap-2.5">
            <AlertCircle size={16} className="shrink-0 mt-0.5 text-rose-600" />
            <div>
              <p className="font-bold">Server credential encryption key not configured</p>
              <p className="mt-0.5">
                The platform server&apos;s AES-256-GCM credential encryption key must be configured by an administrator before saving YouPI credentials.
              </p>
            </div>
          </div>
        )}

        {config && !config.schemaReady && (
          <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/60 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2.5">
            <Info size={16} className="shrink-0 mt-0.5 text-amber-600" />
            <div>
              <p className="font-bold">Database migration pending</p>
              <p className="mt-0.5">
                Stage 3.1 database tables are not yet applied in the active Supabase project. YouPI configuration will activate once the migration is deployed.
              </p>
            </div>
          </div>
        )}

        {loadError && (
          <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700 flex items-center justify-between gap-2">
            <span>{loadError}</span>
            <button
              type="button"
              onClick={() => void loadGatewayState()}
              className="px-2.5 py-1 rounded border border-rose-300 bg-white font-semibold hover:bg-rose-50"
            >
              Retry
            </button>
          </div>
        )}

        {/* Current Redacted Status Banner */}
        {selectedHostelId && mapping && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 text-xs">
            <div className="p-3 rounded-xl border border-border bg-zinc-50/70 dark:bg-zinc-900/40">
              <p className="text-[10px] font-bold uppercase text-muted-foreground">Gateway Setup Status</p>
              <p className="mt-1 font-bold flex items-center gap-1.5">
                {config?.enabled && mapping.isActive ? (
                  <>
                    <CheckCircle2 size={14} className="text-emerald-600" />
                    <span className="text-emerald-700 dark:text-emerald-300">
                      Gateway active ({String(config.mode || 'sandbox').toUpperCase()})
                    </span>
                  </>
                ) : (
                  <span className="text-amber-700 dark:text-amber-300">
                    {mapping.isActive ? 'Gateway inactive (Pre-Activation)' : 'Gateway inactive'}
                  </span>
                )}
              </p>
              <p className="text-[10px] text-muted-foreground mt-0.5">
                Direct UPI checkout mode
              </p>
            </div>

            <div className="p-3 rounded-xl border border-border bg-zinc-50/70 dark:bg-zinc-900/40">
              <p className="text-[10px] font-bold uppercase text-muted-foreground">Hostel Receiving-Account Status</p>
              <p className="mt-1 font-bold flex items-center gap-1.5">
                {mapping.receivingAccountConnected && mapping.isActive ? (
                  <>
                    <CheckCircle2 size={14} className="text-emerald-600" />
                    <span className="text-emerald-700 dark:text-emerald-300">Receiving account connected</span>
                  </>
                ) : mapping.receivingAccountConnected && !mapping.isActive ? (
                  <>
                    <Power size={14} className="text-amber-600" />
                    <span className="text-amber-700 dark:text-amber-300">Gateway inactive</span>
                  </>
                ) : (
                  <span className="text-slate-600 dark:text-slate-400">Not Configured</span>
                )}
              </p>
              <p className="text-[10px] text-muted-foreground mt-0.5 truncate">
                {mapping.receivingAccountConnected ? 'Direct UPI account linked on server' : 'Awaiting platform setup'}
              </p>
            </div>

            <div className="p-3 rounded-xl border border-border bg-zinc-50/70 dark:bg-zinc-900/40">
              <p className="text-[10px] font-bold uppercase text-muted-foreground">Receiving UPI ID</p>
              <p className="mt-1 font-mono font-semibold truncate text-foreground">
                {mapping.payeeVpa || 'Not Set'}
              </p>
              <p className="text-[10px] text-muted-foreground mt-0.5 truncate">
                {mapping.payeeName || 'Manual UPI proof is separate'}
              </p>
            </div>

            <div className="p-3 rounded-xl border border-border bg-zinc-50/70 dark:bg-zinc-900/40">
              <p className="text-[10px] font-bold uppercase text-muted-foreground">Merchant Connection</p>
              <p className="mt-1 font-semibold truncate">
                {verification?.verified
                  ? 'Merchant verification successful'
                  : mapping.merchantConnected
                    ? 'Connected & managed on server'
                    : 'Not Connected'}
              </p>
              <p className="text-[10px] text-muted-foreground mt-0.5 truncate">
                {mapping.paymentNotificationsConnected
                  ? 'Payment notifications connected'
                  : 'Payment notifications disconnected'}
              </p>
            </div>

            <div className="p-3 rounded-xl border border-border bg-zinc-50/70 dark:bg-zinc-900/40">
              <p className="text-[10px] font-bold uppercase text-muted-foreground">Last Verification</p>
              <p className="mt-1 font-semibold flex items-center gap-1">
                {verification ? (
                  verification.verified ? (
                    <span className="text-emerald-700 dark:text-emerald-300">Verified</span>
                  ) : (
                    <span className="text-rose-700 dark:text-rose-300">Incomplete</span>
                  )
                ) : (
                  <span className="text-muted-foreground">Not Verified Yet</span>
                )}
              </p>
              <p className="text-[10px] text-muted-foreground mt-0.5 truncate">
                {verification?.checkedAt
                  ? new Date(verification.checkedAt).toLocaleString()
                  : mapping.updatedAt
                  ? `Saved ${new Date(mapping.updatedAt).toLocaleDateString()}`
                  : 'Run Verify below'}
              </p>
            </div>
          </div>
        )}

        {/* Clear Owner Onboarding & Security Instructions */}
        <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-900/40 border border-border text-xs space-y-1.5">
          <p className="font-bold text-foreground flex items-center gap-1.5">
            <Info size={14} className="text-teal-600" /> How YouPI-PG Setup Works (Separate from Manual Payment Proof UPI)
          </p>
          <ol className="list-decimal pl-4 text-[11px] text-muted-foreground space-y-1">
            <li>
              <strong>Platform Provisioning:</strong> Your hostel&apos;s gateway merchant connection and security keys are provisioned and encrypted server-side by StayKosh administration.
            </li>
            <li>
              <strong>Review Owner UPI Account:</strong> Confirm your hostel&apos;s Receiving UPI ID (VPA) and Payee Display Name below, then click <strong>Save UPI Settings</strong> if updated.
            </li>
            <li>
              <strong>Verify Readiness:</strong> Click <strong>Verify Configuration</strong> to confirm merchant status, receiving-account ownership, UPI VPA match, and payment notification readiness.
            </li>
          </ol>
        </div>

        {/* Owner UPI Settings Form */}
        {!selectedHostelId ? (
          <p className="text-xs text-muted-foreground">Select a hostel above to view and verify its YouPI-PG Direct UPI settings.</p>
        ) : !mapping?.receivingAccountConnected ? (
          <div className="p-4 rounded-xl border border-amber-200 bg-amber-50/70 dark:border-amber-900/60 dark:bg-amber-950/30 text-xs text-amber-900 dark:text-amber-200 flex items-start justify-between gap-3">
            <div>
              <p className="font-bold">Online UPI receiving account is not connected yet</p>
              <p className="mt-1 text-[11px]">
                An authorized StayKosh platform administrator must provision this hostel&apos;s Direct UPI receiving account before online checkout can be verified or activated.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void loadGatewayState()}
              disabled={loading}
              className="h-8 px-3 rounded-lg border border-amber-300 bg-white dark:bg-black/20 text-xs font-semibold shrink-0 inline-flex items-center gap-1.5"
            >
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> Refresh
            </button>
          </div>
        ) : (
          <form onSubmit={handleSaveMapping} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="space-y-1">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                  Linked Hostel UPI Payment Method (Optional)
                </label>
                <select
                  value={linkedPaymentMethodId}
                  onChange={(e) => {
                    const id = e.target.value;
                    setLinkedPaymentMethodId(id);
                    const pm = hostelUpiMethods.find((m) => m.id === id);
                    if (pm?.upi_id && !payeeVpa.trim()) setPayeeVpa(pm.upi_id);
                    if (pm?.account_holder_name && !payeeName.trim()) setPayeeName(pm.account_holder_name);
                  }}
                  className="w-full h-9 px-3 border border-border rounded-lg text-xs bg-card"
                >
                  <option value="">None (use receiving UPI ID below)</option>
                  {hostelUpiMethods.map((m) => (
                    <option key={m.id} value={m.id}>
                      UPI: {m.upi_id || m.id.slice(0, 8)} {m.is_active ? '' : '(Inactive)'}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                  Receiving UPI ID (Payee VPA)
                </label>
                <input
                  type="text"
                  value={payeeVpa}
                  onChange={(e) => setPayeeVpa(e.target.value)}
                  placeholder="hostel@okicici"
                  className="w-full h-9 px-3 border border-border rounded-lg text-xs bg-card font-mono"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                  Payee Display Name
                </label>
                <input
                  type="text"
                  value={payeeName}
                  onChange={(e) => setPayeeName(e.target.value)}
                  placeholder="e.g. Alpha Residency"
                  className="w-full h-9 px-3 border border-border rounded-lg text-xs bg-card"
                />
              </div>
            </div>

            {/* Live Verification Feedback Directly Above Action Buttons */}
            {verifying && (
              <div
                data-testid="youpi-verification-loading"
                role="status"
                aria-live="polite"
                className="p-3.5 rounded-xl border border-teal-200 bg-teal-50/70 dark:border-teal-900/60 dark:bg-teal-950/30 text-xs text-teal-900 dark:text-teal-200 flex items-center gap-2.5"
              >
                <Loader2 className="h-4 w-4 animate-spin shrink-0 text-teal-600" />
                <span>
                  {verifyingSync
                    ? 'Syncing receiving UPI ID and verifying YouPI-PG merchant status, receiving-account ownership, VPA match, and webhook readiness...'
                    : 'Verifying YouPI-PG merchant status, receiving-account ownership, UPI VPA match, and webhook readiness...'}
                </span>
              </div>
            )}

            {!verifying && verification && (
              <div
                data-testid="youpi-verification-result"
                role="status"
                aria-live="polite"
                className={`p-3.5 rounded-xl border text-xs space-y-2 ${
                  verification.verified
                    ? 'bg-emerald-50/70 border-emerald-200 text-emerald-900 dark:bg-emerald-950/30 dark:border-emerald-900/60 dark:text-emerald-200'
                    : verification.error && !verification.checks
                      ? 'bg-rose-50/80 border-rose-200 text-rose-900 dark:bg-rose-950/30 dark:border-rose-900/60 dark:text-rose-200'
                      : 'bg-amber-50/80 border-amber-200 text-amber-900 dark:bg-amber-950/30 dark:border-amber-900/60 dark:text-amber-200'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold flex items-center gap-1.5">
                    {verification.verified ? (
                      <CheckCircle2 size={14} className="text-emerald-600 shrink-0" />
                    ) : (
                      <AlertCircle
                        size={14}
                        className={
                          verification.error && !verification.checks
                            ? 'text-rose-600 shrink-0'
                            : 'text-amber-600 shrink-0'
                        }
                      />
                    )}
                    <span>{verification.summary || verification.error || 'Configuration verification checked.'}</span>
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {verification.receivingAccount?.vpa && (
                      <span className="font-mono text-[11px] bg-white/80 dark:bg-black/20 px-2 py-0.5 rounded border border-current/15">
                        YouPI VPA: {verification.receivingAccount.vpa}
                      </span>
                    )}
                    {verification.receivingAccount?.providerEnvironment && (
                      <span className="text-[10px] font-bold uppercase bg-white/80 dark:bg-black/20 px-2 py-0.5 rounded border border-current/15">
                        {verification.receivingAccount.providerEnvironment} · {verification.receivingAccount.paymentMode}
                      </span>
                    )}
                  </div>
                </div>
                {verification.error && verification.error !== verification.summary && (
                  <p className="text-[11px] font-medium text-rose-700 dark:text-rose-300">
                    {verification.error}
                  </p>
                )}
                {verification.checks && (
                  <div className="flex flex-wrap gap-1.5 text-[10px] font-semibold">
                    {[
                      ['Merchant Active', verification.checks.merchantActive],
                      ['Receiving Account Active', verification.checks.receivingAccountActive],
                      ['UPI VPA Match', verification.checks.vpaMatches],
                      ['Webhook Configured', verification.checks.webhookConfigured],
                    ].map(([label, ok]) => (
                      <span
                        key={String(label)}
                        className={`px-2 py-0.5 rounded-full border ${
                          ok
                            ? 'bg-emerald-100/80 border-emerald-300 text-emerald-900'
                            : 'bg-rose-100/80 border-rose-300 text-rose-900'
                        }`}
                      >
                        {ok ? '✓' : '✗'} {label}
                      </span>
                    ))}
                  </div>
                )}
                {verification.warnings && verification.warnings.length > 0 && (
                  <ul className="list-disc pl-4 text-[11px] space-y-0.5">
                    {verification.warnings.map((w, idx) => (
                      <li key={idx}>{w}</li>
                    ))}
                  </ul>
                )}
                {verification.checkedAt && (
                  <p className="text-[10px] opacity-80">
                    Checked {new Date(verification.checkedAt).toLocaleString()}
                  </p>
                )}
              </div>
            )}

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-border">
              <label className="inline-flex items-center gap-2 text-xs font-medium cursor-pointer">
                <input
                  type="checkbox"
                  checked={isActive}
                  onChange={(e) => setIsActive(e.target.checked)}
                  className="rounded border-border text-primary"
                />
                <span>Allow new online YouPI rent payments for this hostel</span>
              </label>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void loadGatewayState()}
                  disabled={loading || saving || verifying}
                  className="h-9 px-3 rounded-lg border border-border text-xs font-semibold hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center gap-1.5 disabled:opacity-50"
                >
                  <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> Refresh
                </button>
                <button
                  type="button"
                  onClick={() => void handleVerifyConfiguration(false)}
                  disabled={!mapping?.receivingAccountConnected || !mapping?.merchantConnected || verifying || loading || saving}
                  aria-busy={verifying && !verifyingSync}
                  className="h-9 px-3 rounded-lg border border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 text-xs font-semibold hover:bg-emerald-500/20 disabled:opacity-50 inline-flex items-center gap-1.5"
                >
                  {verifying && !verifyingSync && <Loader2 size={13} className="animate-spin" />}
                  {verifying && !verifyingSync ? 'Verifying...' : 'Verify Configuration'}
                </button>
                <button
                  type="button"
                  onClick={() => void handleVerifyConfiguration(true)}
                  disabled={!mapping?.receivingAccountConnected || !mapping?.merchantConnected || !payeeVpa.trim() || verifying || loading || saving}
                  aria-busy={verifying && verifyingSync}
                  className="h-9 px-3 rounded-lg border border-primary/40 bg-primary/10 text-primary text-xs font-semibold hover:bg-primary/20 disabled:opacity-50 inline-flex items-center gap-1.5"
                >
                  {verifying && verifyingSync && <Loader2 size={13} className="animate-spin" />}
                  {verifying && verifyingSync ? 'Syncing & Verifying...' : 'Verify & Sync UPI'}
                </button>
                <button
                  type="submit"
                  disabled={saving || loading || verifying}
                  className="h-9 px-4 rounded-lg bg-primary text-primary-foreground text-xs font-bold hover:opacity-90 disabled:opacity-50"
                >
                  {saving ? 'Saving...' : 'Save UPI Settings'}
                </button>
              </div>
            </div>
          </form>
        )}
      </div>

      {/* Direct UPI Payment Confirmation Observers (Provisional Only) */}
      <div className="bg-card rounded-2xl border border-border p-6 shadow-sm space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 border-b border-border pb-3">
          <div>
            <h3 className="text-sm font-bold text-foreground flex items-center gap-2">
              <FileSpreadsheet size={16} className="text-emerald-600" />
              Direct UPI Payment Notifications &amp; Statement Sync
            </h3>
            <p className="text-xs text-muted-foreground mt-1">
              Direct UPI settles student rent directly to your hostel UPI account using bank statement CSV evidence. Gmail and Android observers record provisional notifications only and never mark rent invoices paid alone.
            </p>
          </div>
          <span
            className={`text-[10px] font-bold px-2.5 py-1 rounded-full border shrink-0 ${
              observerUpstreamOk
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300'
                : 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300'
            }`}
          >
            {observerUpstreamOk ? 'Payment Notifications Connected' : 'Payment Notifications Disconnected'}
          </span>
        </div>

        {/* 2. Observers Grid: CSV / Central Gmail OAuth / Android Companion */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
          <div className="p-4 rounded-xl border border-emerald-200/80 bg-emerald-50/40 dark:border-emerald-900/50 dark:bg-emerald-950/20 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-emerald-900 dark:text-emerald-200 flex items-center gap-1.5">
                <FileSpreadsheet size={14} /> CSV Bank Statement Sync
              </span>
              <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800">
                Authoritative
              </span>
            </div>
            <p className="text-[11px] text-emerald-900/90 dark:text-emerald-300/90">
              Upload HDFC/SBI/ICICI/Axis CSV statements in <strong>YouPI Ledger & CSV Sync</strong> below to authoritatively match UTRs to exact paise and settle rent invoices.
            </p>
          </div>

          <div className="p-4 rounded-xl border border-border bg-zinc-50/60 dark:bg-zinc-900/30 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-foreground flex items-center gap-1.5">
                <MailWarning size={14} className="text-amber-600" /> Central Gmail OAuth V2
              </span>
              <span
                className={`text-[10px] font-bold uppercase px-1.5 py-0.5 rounded ${
                  gmailState?.connection?.oauthStatus === 'CONNECTED'
                    ? 'bg-emerald-100 text-emerald-800'
                    : 'bg-amber-100 text-amber-900'
                }`}
              >
                {gmailState?.connection?.oauthStatus || 'DISCONNECTED'}
              </span>
            </div>
            <p className="text-[11px] text-muted-foreground">
              Read-only bank credit email alerts (zero passwords).{' '}
              {gmailState?.connection?.connectedEmail
                ? `Connected: ${gmailState.connection.connectedEmail} (${gmailState.connection.emailsObservedCount || 0} alerts).`
                : 'Produces provisional OBSERVED_SUCCESS holds only.'}
            </p>
            <p className="text-[10px] text-amber-800 dark:text-amber-300">
              Google Verification Disclosure: `gmail.readonly` is a Restricted scope requiring Google OAuth Verification + CASA assessment for general public rollout.
            </p>
            {mapping?.configured && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {gmailState?.connection?.oauthStatus === 'CONNECTED' ? (
                  <>
                    <button
                      type="button"
                      onClick={handlePollGmail}
                      disabled={observerBusy !== null}
                      className="h-7 px-2.5 rounded border border-border bg-card text-[11px] font-semibold hover:bg-zinc-100"
                    >
                      Poll Now
                    </button>
                    <button
                      type="button"
                      onClick={handleDisconnectGmail}
                      disabled={observerBusy !== null}
                      className="h-7 px-2.5 rounded border border-rose-300 bg-rose-50 text-rose-800 text-[11px] font-semibold"
                    >
                      Revoke OAuth
                    </button>
                  </>
                ) : (
                  <div className="space-y-2 w-full">
                    <label className="flex items-start gap-2 text-[10px] text-muted-foreground cursor-pointer">
                      <input
                        type="checkbox"
                        checked={gmailConsentAccepted}
                        onChange={(e) => setGmailConsentAccepted(e.target.checked)}
                        className="mt-0.5"
                      />
                      <span>
                        I consent to read-only bank credit alert lookup (excludes OTPs, personal mail &amp; attachments; revocable anytime).
                      </span>
                    </label>
                    <button
                      type="button"
                      onClick={handleStartGmailOAuth}
                      disabled={
                        observerBusy !== null ||
                        !observerUpstreamOk ||
                        !gmailState?.oauthConfigured ||
                        !gmailConsentAccepted
                      }
                      className="h-7 px-2.5 rounded bg-primary text-primary-foreground text-[11px] font-semibold inline-flex items-center gap-1 disabled:opacity-50"
                    >
                      <ExternalLink size={11} />{' '}
                      {gmailState?.oauthConfigured ? 'Connect Gmail' : 'OAuth Env Not Set'}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="p-4 rounded-xl border border-border bg-zinc-50/60 dark:bg-zinc-900/30 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-foreground flex items-center gap-1.5">
                <Smartphone size={14} className="text-sky-600" /> Android Companion V2
              </span>
              <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-sky-100 text-sky-900">
                {androidDevices.filter((d) => d.isActive).length} Paired
              </span>
            </div>
            <p className="text-[11px] text-muted-foreground">
              Play-safe build uses <code>NotificationListenerService</code> on allowlisted UPI/bank packages (zero SMS permissions). SMS capture requires the separate sideload APK.
            </p>
            {mapping?.configured && (
              <div className="space-y-2">
                <label className="flex items-start gap-2 text-[10px] text-muted-foreground cursor-pointer">
                  <input
                    type="checkbox"
                    checked={androidConsentAccepted}
                    onChange={(e) => setAndroidConsentAccepted(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span>
                    I explicitly consent to capture bank/UPI credit alerts only (no OTPs/personal SMS) on this paired device.
                  </span>
                </label>
                <div className="flex items-center gap-1.5">
                  <select
                    value={androidCaptureMode}
                    onChange={(e) =>
                      setAndroidCaptureMode(e.target.value === 'SIDELOAD_SMS' ? 'SIDELOAD_SMS' : 'NOTIFICATION_LISTENER')
                    }
                    className="h-7 px-2 rounded border border-border bg-card text-[11px] flex-1"
                  >
                    <option value="NOTIFICATION_LISTENER">Play-Safe Notifications</option>
                    <option value="SIDELOAD_SMS">Sideload SMS APK</option>
                  </select>
                  <button
                    type="button"
                    onClick={handleCreateAndroidPairToken}
                    disabled={observerBusy !== null || !observerUpstreamOk || !androidConsentAccepted}
                    className="h-7 px-2.5 rounded bg-slate-900 text-white text-[11px] font-semibold inline-flex items-center gap-1 disabled:opacity-50"
                  >
                    <QrCode size={11} /> Pair Token
                  </button>
                </div>

                {pairingInfo?.pairToken && (
                  <div className="p-2 rounded border border-sky-200 bg-sky-50/70 text-[10px] space-y-1 font-mono break-all text-sky-950">
                    <div>
                      <strong>Single-Use Pair Token:</strong> {pairingInfo.pairToken}
                    </div>
                    <div>
                      <strong>Mode:</strong> {pairingInfo.allowedCaptureMode}
                    </div>
                  </div>
                )}

                {androidDevices.length > 0 && (
                  <div className="space-y-1 max-h-28 overflow-y-auto">
                    {androidDevices.map((dev) => (
                      <div
                        key={dev.id}
                        className="flex items-center justify-between gap-2 p-1.5 rounded border border-border bg-card text-[10px]"
                      >
                        <div className="truncate">
                          <span className="font-semibold">{dev.deviceName}</span>{' '}
                          <span className="text-muted-foreground">({dev.captureMode})</span>
                        </div>
                        {dev.isActive ? (
                          <button
                            type="button"
                            onClick={() => handleRevokeAndroidDevice(dev.id)}
                            disabled={observerBusy !== null}
                            className="text-rose-700 hover:underline inline-flex items-center gap-0.5 shrink-0"
                          >
                            <Trash2 size={10} /> Revoke
                          </button>
                        ) : (
                          <span className="text-muted-foreground shrink-0">Revoked</span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
