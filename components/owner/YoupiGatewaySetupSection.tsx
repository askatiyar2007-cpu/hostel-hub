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

      {/* Explicit Observer & Reconciliation Capabilities Card (Honest Limitations & Security Disclosure) */}
      <div className="bg-card rounded-2xl border border-border p-6 shadow-sm space-y-4">
        <div className="flex items-start justify-between gap-3 border-b border-border pb-3">
          <div>
            <h3 className="text-sm font-bold text-foreground flex items-center gap-2">
              <MailWarning size={16} className="text-amber-600" />
              Bank Verification & Automated Observer Roadmap (Consent & Limitations)
            </h3>
            <p className="text-xs text-muted-foreground mt-1">
              Authoritative settlement requires confirmed bank verification. StayKosh never asks for or stores Gmail passwords or banking credentials.
            </p>
          </div>
          <span className="text-[10px] font-bold px-2.5 py-1 rounded-full bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 shrink-0">
            Explicit Disclosure
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
          <div className="p-3.5 rounded-xl border border-emerald-200/80 bg-emerald-50/40 dark:border-emerald-900/50 dark:bg-emerald-950/20 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-emerald-900 dark:text-emerald-200 flex items-center gap-1.5">
                <FileSpreadsheet size={14} /> CSV Bank Statement Sync
              </span>
              <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800">
                Available
              </span>
            </div>
            <p className="text-[11px] text-emerald-800/90 dark:text-emerald-300/90">
              Upload bank statement CSVs in <strong>Owner Payments</strong> to match UTRs to exact integer paise amounts and mark rent invoices <code>paid</code>.
            </p>
          </div>

          <div className="p-3.5 rounded-xl border border-amber-200/80 bg-amber-50/40 dark:border-amber-900/50 dark:bg-amber-950/20 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-amber-900 dark:text-amber-200 flex items-center gap-1.5">
                <MailWarning size={14} /> Central Gmail OAuth Observer
              </span>
              <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-amber-100 text-amber-900">
                Not In V2 Yet
              </span>
            </div>
            <p className="text-[11px] text-amber-900/90 dark:text-amber-300/90">
              Future opt-in will use central Google OAuth with explicit revocable consent (read-only bank alerts, zero passwords). Gmail signals produce provisional <code>OBSERVED_SUCCESS</code> holds only.
            </p>
          </div>

          <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/60 dark:border-slate-800 dark:bg-slate-900/40 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-slate-900 dark:text-slate-200 flex items-center gap-1.5">
                <Smartphone size={14} /> Android SMS Companion
              </span>
              <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-slate-200 text-slate-700">
                Mobile Only / Pending
              </span>
            </div>
            <p className="text-[11px] text-slate-600 dark:text-slate-400">
              Web browsers cannot access SMS alerts. Dedicated Android SMS forwarding requires separate user permission and a scoped observer service token.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
