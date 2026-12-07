'use client';

import React, { useState, useEffect, useCallback } from 'react';
import {
  ShieldCheck,
  AlertCircle,
  CheckCircle2,
  KeyRound,
  RefreshCw,
  Power,
  Building2,
  Lock,
  Info,
  MailWarning,
  Smartphone,
  FileSpreadsheet,
  ExternalLink,
  Trash2,
  QrCode,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { useAuth } from '@/lib/auth/context';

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

interface RedactedHostelYoupiMapping {
  hostelId: string;
  hostelName?: string | null;
  configured: boolean;
  hostelAccountId: string | null;
  externalMerchantId: string | null;
  externalReceivingAccountId: string | null;
  paymentMethodId: string | null;
  payeeVpa: string | null;
  payeeName: string | null;
  credentialKeyId: string | null;
  credentialEnvironment: 'LIVE' | 'TEST' | 'SANDBOX' | null;
  hasApiKey: boolean;
  hasWebhookSecret: boolean;
  hasPreviousWebhookSecret: boolean;
  isActive: boolean;
  updatedAt: string | null;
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
  const [mapping, setMapping] = useState<RedactedHostelYoupiMapping | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [togglingActive, setTogglingActive] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Form fields (secrets NEVER prefilled from backend; blank means unchanged on update)
  const [externalMerchantId, setExternalMerchantId] = useState('');
  const [externalReceivingAccountId, setExternalReceivingAccountId] = useState('');
  const [credentialEnvironment, setCredentialEnvironment] = useState<'TEST' | 'SANDBOX' | 'LIVE'>('TEST');
  const [linkedPaymentMethodId, setLinkedPaymentMethodId] = useState('');
  const [payeeVpa, setPayeeVpa] = useState('');
  const [payeeName, setPayeeName] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [isActive, setIsActive] = useState(true);

  // Payment Aggregator & Observer V2 state (hosted securely in YouPI-PG V2)
  const [paymentMode, setPaymentMode] = useState<'DIRECT_UPI' | 'CASHFREE_PG'>('DIRECT_UPI');
  const [providerEnv, setProviderEnv] = useState<'SANDBOX' | 'LIVE'>('SANDBOX');
  const [splitVendorId, setSplitVendorId] = useState('');
  const [splitPercentage, setSplitPercentage] = useState('100');
  const [cashfreeClientId, setCashfreeClientId] = useState('');
  const [cashfreeClientSecret, setCashfreeClientSecret] = useState('');
  const [cashfreeWebhookSecret, setCashfreeWebhookSecret] = useState('');
  const [hasProviderCredentials, setHasProviderCredentials] = useState(false);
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

  const hostelUpiMethods = paymentMethods.filter(
    (m) =>
      m.hostel_id === selectedHostelId &&
      String(m.payment_type || '').toLowerCase() === 'upi'
  );

  const loadGatewayState = useCallback(async () => {
    if (!user?.id || !selectedHostelId) {
      setMapping(null);
      return;
    }

    setLoading(true);
    setLoadError(null);
    try {
      const [cfgRes, mapRes] = await Promise.all([
        fetch(`/api/payments/youpi/config?hostelId=${encodeURIComponent(selectedHostelId)}`, {
          credentials: 'same-origin',
        }),
        fetch(`/api/owner/payments/youpi-mapping?hostelId=${encodeURIComponent(selectedHostelId)}`, {
          credentials: 'same-origin',
        }),
      ]);

      if (cfgRes && cfgRes.ok && typeof cfgRes.json === 'function') {
        const cfgData = (await cfgRes.json().catch(() => null)) as YoupiGatewayConfigStatus | null;
        if (cfgData) setConfig(cfgData);
      }

      if (!mapRes || typeof mapRes.json !== 'function') {
        return;
      }
      const mapJson = (await mapRes.json().catch(() => ({}))) as {
        mapping?: RedactedHostelYoupiMapping;
        error?: string;
      };
      if (!mapRes.ok) {
        throw new Error(mapJson.error || 'Failed to inspect hostel YouPI mapping');
      }

      const nextMap = mapJson.mapping ?? null;
      setMapping(nextMap);

      setExternalMerchantId(nextMap?.externalMerchantId || '');
      setExternalReceivingAccountId(nextMap?.externalReceivingAccountId || '');
      setCredentialEnvironment(nextMap?.credentialEnvironment || 'TEST');
      setLinkedPaymentMethodId(nextMap?.paymentMethodId || '');
      setPayeeVpa(nextMap?.payeeVpa || '');
      setPayeeName(nextMap?.payeeName || '');
      setIsActive(nextMap?.hostelAccountId ? nextMap.isActive : true);
      setApiKey('');
      setWebhookSecret('');

      if (nextMap?.configured) {
        const obsRes = await fetch(
          `/api/owner/payments/youpi-observers?hostelId=${encodeURIComponent(selectedHostelId)}`,
          { credentials: 'same-origin' }
        ).catch(() => null);
        if (obsRes && obsRes.ok) {
          const obsJson = (await obsRes.json().catch(() => null)) as {
            upstreamReachable?: boolean;
            receivingAccount?: {
              paymentMode?: 'DIRECT_UPI' | 'CASHFREE_PG';
              providerEnvironment?: 'SANDBOX' | 'LIVE';
              providerConfig?: { splitVendorId?: string; splitPercentage?: number };
              hasProviderCredentials?: boolean;
            } | null;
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
            if (obsJson.receivingAccount) {
              setPaymentMode(obsJson.receivingAccount.paymentMode === 'CASHFREE_PG' ? 'CASHFREE_PG' : 'DIRECT_UPI');
              setProviderEnv(obsJson.receivingAccount.providerEnvironment === 'LIVE' ? 'LIVE' : 'SANDBOX');
              setSplitVendorId(obsJson.receivingAccount.providerConfig?.splitVendorId || '');
              setSplitPercentage(
                obsJson.receivingAccount.providerConfig?.splitPercentage !== undefined
                  ? String(obsJson.receivingAccount.providerConfig.splitPercentage)
                  : '100'
              );
              setHasProviderCredentials(Boolean(obsJson.receivingAccount.hasProviderCredentials));
            }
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
    loadGatewayState();
  }, [loadGatewayState]);

  const handleSaveMapping = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedHostelId) {
      toast.error('Please select a hostel first.');
      return;
    }

    const cleanMerchId = externalMerchantId.trim();
    const cleanRaId = externalReceivingAccountId.trim();
    const cleanApiKey = apiKey.trim();
    const cleanWhSecret = webhookSecret.trim();

    if (!cleanMerchId || !cleanRaId) {
      toast.error('Merchant ID and Receiving Account ID are required.');
      return;
    }

    if (!mapping?.hasApiKey && !cleanApiKey) {
      toast.error('Merchant API Key (yp_...) is required for initial merchant setup.');
      return;
    }
    if (!mapping?.hasWebhookSecret && !cleanWhSecret) {
      toast.error('Webhook Signing Secret is required for initial merchant setup.');
      return;
    }
    if (cleanApiKey && cleanWhSecret && cleanApiKey === cleanWhSecret) {
      toast.error('Merchant API Key and Webhook Signing Secret must be distinct.');
      return;
    }

    const payload: Record<string, unknown> = {
      hostelId: selectedHostelId,
      externalMerchantId: cleanMerchId,
      externalReceivingAccountId: cleanRaId,
      credentialEnvironment,
      isActive,
    };

    if (linkedPaymentMethodId) {
      payload.paymentMethodId = linkedPaymentMethodId;
    } else {
      payload.paymentMethodId = null;
    }
    if (payeeVpa.trim()) payload.payeeVpa = payeeVpa.trim();
    if (payeeName.trim()) payload.payeeName = payeeName.trim();
    // Only send credentials when owner explicitly enters new/rotated secrets
    if (cleanApiKey) payload.apiKey = cleanApiKey;
    if (cleanWhSecret) payload.webhookSecret = cleanWhSecret;

    setSaving(true);
    try {
      const res = await fetch('/api/owner/payments/youpi-mapping', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => ({}))) as {
        mapping?: RedactedHostelYoupiMapping;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error || 'Failed to save YouPI gateway mapping');
      }

      if (json.mapping) {
        setMapping(json.mapping);
      }
      setApiKey('');
      setWebhookSecret('');
      toast.success('YouPI-PG gateway mapping encrypted and saved cleanly.');
      await loadGatewayState();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'Failed to save mapping');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async () => {
    if (!mapping?.hostelAccountId || !mapping.externalMerchantId || !mapping.externalReceivingAccountId) {
      return;
    }
    const nextState = !mapping.isActive;
    setTogglingActive(true);
    try {
      const res = await fetch('/api/owner/payments/youpi-mapping', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          hostelId: selectedHostelId,
          externalMerchantId: mapping.externalMerchantId,
          externalReceivingAccountId: mapping.externalReceivingAccountId,
          paymentMethodId: mapping.paymentMethodId,
          payeeVpa: mapping.payeeVpa,
          payeeName: mapping.payeeName,
          credentialEnvironment: mapping.credentialEnvironment || 'TEST',
          isActive: nextState,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        mapping?: RedactedHostelYoupiMapping;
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

  const runObserverAction = async (action: string, extra: Record<string, unknown> = {}) => {
    if (!selectedHostelId) return null;
    setObserverBusy(action);
    try {
      const res = await fetch('/api/owner/payments/youpi-observers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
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

  const handleSaveProviderConfig = async () => {
    const pctNum = Number(splitPercentage);
    const json = await runObserverAction('update_provider', {
      paymentMode,
      providerEnvironment: providerEnv,
      splitVendorId,
      splitPercentage: Number.isFinite(pctNum) && pctNum > 0 && pctNum <= 100 ? pctNum : 100,
      ...(cashfreeClientId.trim() ? { cashfreeClientId: cashfreeClientId.trim() } : {}),
      ...(cashfreeClientSecret.trim() ? { cashfreeClientSecret: cashfreeClientSecret.trim() } : {}),
      ...(cashfreeWebhookSecret.trim() ? { cashfreeWebhookSecret: cashfreeWebhookSecret.trim() } : {}),
    });
    if (json) {
      setCashfreeClientId('');
      setCashfreeClientSecret('');
      setCashfreeWebhookSecret('');
      toast.success(`Payment mode saved (${paymentMode}).`);
      await loadGatewayState();
    }
  };

  const handleStartGmailOAuth = async () => {
    const json = await runObserverAction('gmail_oauth_start', {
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
      toast.success('Gmail observer disconnected and OAuth token revoked.');
      await loadGatewayState();
    }
  };

  const handleCreateAndroidPairToken = async () => {
    const json = await runObserverAction('android_pair_token', {
      allowedCaptureMode: androidCaptureMode,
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
              YouPI-PG V2 Online UPI Gateway
            </h2>
            <p className="text-xs text-muted-foreground">
              Connect each hostel to its verified YouPI-PG merchant & receiving account. API keys and webhook secrets are encrypted server-side with AES-256-GCM and never returned to browsers.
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
                  ? `Gateway Enabled (${String(config.mode || 'sandbox').toUpperCase()})`
                  : 'Pre-Activation (Gateway Off)'}
              </span>
            )}
            {mapping?.hostelAccountId && (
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
                Server environment variable <code>PAYMENT_CREDENTIALS_ENCRYPTION_KEY</code> (64-hex AES-256-GCM key) must be set before saving YouPI credentials.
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
              onClick={loadGatewayState}
              className="px-2.5 py-1 rounded border border-rose-300 bg-white font-semibold hover:bg-rose-50"
            >
              Retry
            </button>
          </div>
        )}

        {/* Current Redacted Status Banner */}
        {selectedHostelId && mapping && (
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
            <div className="p-3 rounded-xl border border-border bg-zinc-50/70 dark:bg-zinc-900/40">
              <p className="text-[10px] font-bold uppercase text-muted-foreground">Hostel Status</p>
              <p className="mt-1 font-bold flex items-center gap-1.5">
                {mapping.configured ? (
                  <>
                    <CheckCircle2 size={14} className="text-emerald-600" />
                    <span className="text-emerald-700 dark:text-emerald-300">Active & Ready</span>
                  </>
                ) : mapping.hostelAccountId && !mapping.isActive ? (
                  <>
                    <Power size={14} className="text-amber-600" />
                    <span className="text-amber-700 dark:text-amber-300">Deactivated</span>
                  </>
                ) : (
                  <span className="text-slate-600 dark:text-slate-400">Not Configured</span>
                )}
              </p>
            </div>

            <div className="p-3 rounded-xl border border-border bg-zinc-50/70 dark:bg-zinc-900/40">
              <p className="text-[10px] font-bold uppercase text-muted-foreground">Merchant Key</p>
              <p className="mt-1 font-mono font-semibold truncate">
                {mapping.hasApiKey ? mapping.credentialKeyId || 'Encrypted (Saved)' : 'Not Set'}
              </p>
            </div>

            <div className="p-3 rounded-xl border border-border bg-zinc-50/70 dark:bg-zinc-900/40">
              <p className="text-[10px] font-bold uppercase text-muted-foreground">Webhook Secret</p>
              <p className="mt-1 font-semibold flex items-center gap-1">
                {mapping.hasWebhookSecret ? (
                  <>
                    <Lock size={12} className="text-emerald-600" />
                    <span>Encrypted{mapping.hasPreviousWebhookSecret ? ' (+Rotation)' : ''}</span>
                  </>
                ) : (
                  <span className="text-muted-foreground">Not Set</span>
                )}
              </p>
            </div>

            <div className="p-3 rounded-xl border border-border bg-zinc-50/70 dark:bg-zinc-900/40">
              <p className="text-[10px] font-bold uppercase text-muted-foreground">Last Updated</p>
              <p className="mt-1 font-semibold">
                {mapping.updatedAt ? new Date(mapping.updatedAt).toLocaleDateString() : 'Never'}
              </p>
            </div>
          </div>
        )}

        {/* Mapping Form */}
        {!selectedHostelId ? (
          <p className="text-xs text-muted-foreground">Select a hostel above to configure its YouPI-PG merchant mapping.</p>
        ) : (
          <form onSubmit={handleSaveMapping} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                  External Merchant ID <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  value={externalMerchantId}
                  onChange={(e) => setExternalMerchantId(e.target.value)}
                  placeholder="merch_hostel_..."
                  required
                  className="w-full h-9 px-3 border border-border rounded-lg text-xs bg-card font-mono"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                  Receiving Account ID <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  value={externalReceivingAccountId}
                  onChange={(e) => setExternalReceivingAccountId(e.target.value)}
                  placeholder="ra_hostel_..."
                  required
                  className="w-full h-9 px-3 border border-border rounded-lg text-xs bg-card font-mono"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="space-y-1">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                  Environment
                </label>
                <select
                  value={credentialEnvironment}
                  onChange={(e) => setCredentialEnvironment(e.target.value as 'TEST' | 'SANDBOX' | 'LIVE')}
                  className="w-full h-9 px-3 border border-border rounded-lg text-xs bg-card"
                >
                  <option value="TEST">TEST</option>
                  <option value="SANDBOX">SANDBOX</option>
                  <option value="LIVE">LIVE</option>
                </select>
              </div>

              <div className="space-y-1 sm:col-span-2">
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
                  <option value="">None (use manual VPA / YouPI receiving account default)</option>
                  {hostelUpiMethods.map((m) => (
                    <option key={m.id} value={m.id}>
                      UPI: {m.upi_id || m.id.slice(0, 8)} {m.is_active ? '' : '(Inactive)'}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                  Payee UPI VPA (Display Override)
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

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1">
                  <KeyRound size={11} />
                  YouPI API Key {mapping?.hasApiKey ? '(Leave blank to keep saved)' : <span className="text-red-500">*</span>}
                </label>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={mapping?.hasApiKey ? 'Encrypted secret on file (enter to rotate)' : 'yp_test_... or yp_live_...'}
                  className="w-full h-9 px-3 border border-border rounded-lg text-xs bg-card font-mono"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1">
                  <Lock size={11} />
                  Webhook Signing Secret {mapping?.hasWebhookSecret ? '(Leave blank to keep saved)' : <span className="text-red-500">*</span>}
                </label>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={webhookSecret}
                  onChange={(e) => setWebhookSecret(e.target.value)}
                  placeholder={
                    mapping?.hasWebhookSecret
                      ? 'Encrypted secret on file (enter to rotate)'
                      : 'Min 24 chars, distinct from API key'
                  }
                  className="w-full h-9 px-3 border border-border rounded-lg text-xs bg-card font-mono"
                />
              </div>
            </div>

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

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={loadGatewayState}
                  disabled={loading || saving}
                  className="h-9 px-3 rounded-lg border border-border text-xs font-semibold hover:bg-zinc-100 dark:hover:bg-zinc-800 flex items-center gap-1.5"
                >
                  <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> Refresh
                </button>
                <button
                  type="submit"
                  disabled={saving || loading}
                  className="h-9 px-4 rounded-lg bg-primary text-primary-foreground text-xs font-bold hover:opacity-90 disabled:opacity-50"
                >
                  {saving ? 'Encrypting & Saving...' : 'Save YouPI Hostel Mapping'}
                </button>
              </div>
            </div>
          </form>
        )}
      </div>

      {/* Payment Aggregator (Cashfree PG) + Automated Observer V2 Controls */}
      <div className="bg-card rounded-2xl border border-border p-6 shadow-sm space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 border-b border-border pb-3">
          <div>
            <h3 className="text-sm font-bold text-foreground flex items-center gap-2">
              <FileSpreadsheet size={16} className="text-emerald-600" />
              Payment Aggregator Mode & Automated Observers (V2)
            </h3>
            <p className="text-xs text-muted-foreground mt-1">
              Switch between Direct UPI (bank CSV + provisional observers) or RBI-authorized Cashfree PG (webhook + S2S verified auto-settlement). Observers alone NEVER mark rent invoices paid.
            </p>
          </div>
          <span
            className={`text-[10px] font-bold px-2.5 py-1 rounded-full border shrink-0 ${
              observerUpstreamOk
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300'
                : 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300'
            }`}
          >
            {observerUpstreamOk ? 'YouPI-PG V2 Synced' : 'Configure Merchant First / Offline'}
          </span>
        </div>

        {/* 1. Payment Mode & Cashfree PG / Easy Split */}
        {mapping?.configured && (
          <div className="p-4 rounded-xl border border-border bg-zinc-50/60 dark:bg-zinc-900/30 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h4 className="text-xs font-bold text-foreground">Settlement Rail Mode (Per Receiving Account)</h4>
                <p className="text-[11px] text-muted-foreground">
                  {paymentMode === 'CASHFREE_PG'
                    ? 'Cashfree PG 2025-01-01 issues UPI app links & auto-settles after webhook HMAC + S2S API verification.'
                    : 'Direct UPI generates zero-fee intent QR links and settles via Bank Statement CSV import.'}
                </p>
              </div>
              <select
                value={paymentMode}
                onChange={(e) => setPaymentMode(e.target.value === 'CASHFREE_PG' ? 'CASHFREE_PG' : 'DIRECT_UPI')}
                aria-label="Settlement Rail Mode"
                className="h-8 px-2.5 rounded-lg border border-border bg-card text-xs font-semibold"
              >
                <option value="DIRECT_UPI">DIRECT_UPI (Zero-Fee + Bank CSV)</option>
                <option value="CASHFREE_PG">CASHFREE_PG (RBI PA + Easy Split)</option>
              </select>
            </div>

            {paymentMode === 'CASHFREE_PG' && (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-border text-xs">
                <div>
                  <label className="block text-[10px] font-bold uppercase text-muted-foreground mb-1">PA Environment</label>
                  <select
                    value={providerEnv}
                    onChange={(e) => setProviderEnv(e.target.value === 'LIVE' ? 'LIVE' : 'SANDBOX')}
                    className="w-full h-8 px-2 border border-border rounded-lg bg-card text-xs"
                  >
                    <option value="SANDBOX">SANDBOX</option>
                    <option value="LIVE">LIVE (Real INR)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[10px] font-bold uppercase text-muted-foreground mb-1">Easy Split Vendor ID</label>
                  <input
                    type="text"
                    value={splitVendorId}
                    onChange={(e) => setSplitVendorId(e.target.value)}
                    placeholder="hostel_vendor_01 (optional)"
                    className="w-full h-8 px-2.5 border border-border rounded-lg bg-card font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold uppercase text-muted-foreground mb-1">Vendor Split %</label>
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={splitPercentage}
                    onChange={(e) => setSplitPercentage(e.target.value)}
                    className="w-full h-8 px-2.5 border border-border rounded-lg bg-card font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold uppercase text-muted-foreground mb-1">
                    Cashfree Client ID {hasProviderCredentials ? '(On File)' : '(Optional Override)'}
                  </label>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={cashfreeClientId}
                    onChange={(e) => setCashfreeClientId(e.target.value)}
                    placeholder={hasProviderCredentials ? 'Encrypted on YouPI server' : 'Uses platform env if blank'}
                    className="w-full h-8 px-2.5 border border-border rounded-lg bg-card font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold uppercase text-muted-foreground mb-1">Cashfree Client Secret</label>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={cashfreeClientSecret}
                    onChange={(e) => setCashfreeClientSecret(e.target.value)}
                    placeholder={hasProviderCredentials ? 'Encrypted on file' : 'Enter to override'}
                    className="w-full h-8 px-2.5 border border-border rounded-lg bg-card font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold uppercase text-muted-foreground mb-1">Cashfree Webhook Secret</label>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={cashfreeWebhookSecret}
                    onChange={(e) => setCashfreeWebhookSecret(e.target.value)}
                    placeholder="Defaults to client secret"
                    className="w-full h-8 px-2.5 border border-border rounded-lg bg-card font-mono text-xs"
                  />
                </div>
              </div>
            )}

            <div className="flex justify-end">
              <button
                type="button"
                onClick={handleSaveProviderConfig}
                disabled={observerBusy !== null || !observerUpstreamOk}
                className="h-8 px-3.5 rounded-lg bg-emerald-600 text-white text-xs font-bold hover:bg-emerald-700 disabled:opacity-50"
              >
                {observerBusy === 'update_provider' ? 'Saving Mode...' : 'Save Settlement Mode'}
              </button>
            </div>
          </div>
        )}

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
                  <button
                    type="button"
                    onClick={handleStartGmailOAuth}
                    disabled={observerBusy !== null || !observerUpstreamOk || !gmailState?.oauthConfigured}
                    className="h-7 px-2.5 rounded bg-primary text-primary-foreground text-[11px] font-semibold inline-flex items-center gap-1 disabled:opacity-50"
                  >
                    <ExternalLink size={11} />{' '}
                    {gmailState?.oauthConfigured ? 'Connect Gmail' : 'OAuth Env Not Set'}
                  </button>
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
                    disabled={observerBusy !== null || !observerUpstreamOk}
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
