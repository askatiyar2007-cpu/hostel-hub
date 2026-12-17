'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Mail,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Trash2,
  XCircle,
} from 'lucide-react';
import { supabase } from '@/lib/supabase/client';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { SanitizedObserverOverview } from '@/lib/payments/observer-handlers';

interface OwnerHostelOption {
  id: string;
  name: string;
}

interface OwnerPaymentVerificationSectionProps {
  hostels: OwnerHostelOption[];
  selectedHostelId?: string;
  compact?: boolean;
  onSyncComplete?: () => void;
}

interface ObserverApiPayload {
  hostelId?: string;
  mapped?: boolean;
  youpiConfigured?: boolean;
  upstreamReachable?: boolean;
  receivingAccount?: {
    vpa?: string | null;
    payeeName?: string | null;
    isActive?: boolean;
  } | null;
  gmail?: {
    oauthConfigured?: boolean;
    connection?: {
      oauthStatus?: string;
      connectedEmail?: string | null;
      lastPolledAt?: string | null;
      lastError?: string | null;
    } | null;
  } | null;
  android?: {
    devices?: Array<{
      id: string;
      deviceName: string;
      captureMode: string;
      appFlavor?: string;
      permissionStatus?: string;
      isActive: boolean;
      lastScanAt?: string | null;
      lastObservationAt?: string | null;
      messagesObservedCount?: number;
    }>;
  } | null;
  overview?: SanitizedObserverOverview;
  error?: string;
}

function getSmsStatusDisplay(status: string | undefined): {
  label: string;
  badgeClass: string;
} {
  switch (status) {
    case 'CONNECTED':
      return {
        label: 'Connected',
        badgeClass: 'bg-emerald-100 text-emerald-800 border-emerald-200',
      };
    case 'PERMISSION_REQUIRED':
      return {
        label: 'Permission Required',
        badgeClass: 'bg-amber-100 text-amber-900 border-amber-200',
      };
    case 'ERROR':
      return {
        label: 'Error',
        badgeClass: 'bg-rose-100 text-rose-800 border-rose-200',
      };
    default:
      return {
        label: 'Disconnected',
        badgeClass: 'bg-slate-100 text-slate-700 border-slate-200',
      };
  }
}

function getGmailStatusDisplay(status: string | undefined): {
  label: string;
  badgeClass: string;
} {
  switch (status) {
    case 'CONNECTED':
      return {
        label: 'Connected',
        badgeClass: 'bg-emerald-100 text-emerald-800 border-emerald-200',
      };
    case 'TOKEN_EXPIRED':
      return {
        label: 'Expired',
        badgeClass: 'bg-amber-100 text-amber-900 border-amber-200',
      };
    case 'ERROR':
      return {
        label: 'Error',
        badgeClass: 'bg-rose-100 text-rose-800 border-rose-200',
      };
    default:
      return {
        label: 'Disconnected',
        badgeClass: 'bg-slate-100 text-slate-700 border-slate-200',
      };
  }
}

function formatEvidenceSourceLabel(source: string): string {
  switch (source) {
    case 'ANDROID_SMS':
      return 'SMS';
    case 'ANDROID_NOTIFICATION':
      return 'Android App Alert';
    case 'GMAIL':
      return 'Gmail';
    case 'BANK_STATEMENT':
      return 'Bank Statement';
    case 'YOUPI_PG':
      return 'YouPI-PG';
    default:
      return source;
  }
}

function getVerificationBadgeClass(status: string): string {
  switch (status) {
    case 'PAYMENT_RECONCILED':
    case 'BANK_STATEMENT_MATCHED':
      return 'bg-emerald-50 text-emerald-800 border-emerald-200';
    case 'AWAITING_AUTHORITATIVE_VERIFICATION':
    case 'POSSIBLE_PAYMENT_MATCH':
      return 'bg-sky-50 text-sky-800 border-sky-200';
    case 'REJECTED_DUPLICATE_MISMATCH':
      return 'bg-rose-50 text-rose-800 border-rose-200';
    default:
      return 'bg-amber-50 text-amber-800 border-amber-200';
  }
}

async function buildOwnerAuthHeaders(extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { ...extra };
  try {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    if (session?.access_token) {
      headers.Authorization = `Bearer ${session.access_token}`;
    }
  } catch {
    // Cookie session fallback in SSR/unit tests
  }
  return headers;
}

export function OwnerPaymentVerificationSection({
  hostels,
  selectedHostelId: parentHostelId,
  compact = false,
  onSyncComplete,
}: OwnerPaymentVerificationSectionProps) {
  const [activeHostelId, setActiveHostelId] = useState<string>(
    parentHostelId && parentHostelId !== 'all' ? parentHostelId : hostels[0]?.id || ''
  );
  const [data, setData] = useState<ObserverApiPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Explicit Consent Modal State
  const [consentModalType, setConsentModalType] = useState<'GMAIL' | 'ANDROID_SMS' | null>(null);
  const [consentChecked, setConsentChecked] = useState(false);

  useEffect(() => {
    if (parentHostelId && parentHostelId !== 'all') {
      setActiveHostelId(parentHostelId);
    } else if (!activeHostelId && hostels.length > 0) {
      setActiveHostelId(hostels[0].id);
    }
  }, [parentHostelId, hostels, activeHostelId]);

  const targetHostelId = activeHostelId || hostels[0]?.id || '';

  const loadObservers = useCallback(async () => {
    if (!targetHostelId) {
      setData(null);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const headers = await buildOwnerAuthHeaders();
      const res = await fetch(
        `/api/owner/payments/youpi-observers?hostelId=${encodeURIComponent(targetHostelId)}`,
        {
          headers,
          credentials: 'same-origin',
        }
      );
      if (!res || typeof res.json !== 'function') return;
      const json = (await res.json().catch(() => ({}))) as ObserverApiPayload;
      if (!res.ok) {
        throw new Error(json.error || 'Failed to load payment verification observers');
      }
      setData(json);
    } catch (err: unknown) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load payment verification observers');
    } finally {
      setLoading(false);
    }
  }, [targetHostelId]);

  useEffect(() => {
    void loadObservers();
  }, [loadObservers]);

  const runAction = async (action: string, extra: Record<string, unknown> = {}) => {
    if (!targetHostelId) return null;
    setBusyAction(action);
    try {
      const headers = await buildOwnerAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/owner/payments/youpi-observers', {
        method: 'POST',
        headers,
        credentials: 'same-origin',
        body: JSON.stringify({ hostelId: targetHostelId, action, ...extra }),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        throw new Error((typeof json.error === 'string' && json.error) || `Observer action ${action} failed`);
      }
      return json;
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'Observer action failed');
      return null;
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmConsentAndProceed = async () => {
    if (!consentModalType || !consentChecked) return;
    if (consentModalType === 'GMAIL') {
      const json = await runAction('gmail_oauth_start', {
        consentAccepted: true,
        returnUrl: typeof window !== 'undefined' ? window.location.href.split('?')[0] : undefined,
      });
      if (json && typeof json.authorizationUrl === 'string' && typeof window !== 'undefined') {
        setConsentModalType(null);
        setConsentChecked(false);
        window.location.assign(json.authorizationUrl);
      } else {
        setConsentModalType(null);
        setConsentChecked(false);
        await loadObservers();
      }
      return;
    }

    const res = await runAction('grant_consent', {
      observerType: 'ANDROID_SMS',
      consentAccepted: true,
    });
    if (res) {
      toast.success(
        'SMS consent recorded. Open StayKosh Android (Custom Dev Build) to grant runtime SMS permission and begin observation.'
      );
      setConsentModalType(null);
      setConsentChecked(false);
      await loadObservers();
    }
  };

  const handleSyncGmailNow = async () => {
    const json = await runAction('gmail_poll');
    if (json) {
      toast.success(
        `Gmail synced: ${Number(json.observedCount ?? 0)} provisional signal(s), ${Number(
          json.duplicateCount ?? 0
        )} duplicate(s) skipped.`
      );
      await loadObservers();
      onSyncComplete?.();
    }
  };

  const handleRevokeObserver = async (observerType: 'GMAIL' | 'ANDROID_SMS') => {
    const json = await runAction('revoke_consent', {
      observerType,
      purgeUnmatchedObservations: false,
      reason: 'OWNER_REVOKED_FROM_DASHBOARD',
    });
    if (json) {
      toast.success(
        observerType === 'GMAIL'
          ? 'Gmail consent revoked and encrypted OAuth tokens removed.'
          : 'Android SMS consent revoked and linked devices deactivated.'
      );
      await loadObservers();
      onSyncComplete?.();
    }
  };

  const overview = data?.overview;
  const smsDisplay = getSmsStatusDisplay(overview?.smsObserverStatus);
  const gmailDisplay = getGmailStatusDisplay(overview?.gmailObserverStatus || data?.gmail?.connection?.oauthStatus);
  const metrics = overview?.metrics || {
    detectedCount: 0,
    matchedCount: 0,
    unmatchedCount: 0,
    duplicateCount: 0,
    mismatchCount: 0,
  };
  const observations = overview?.observations || [];
  const devices = data?.android?.devices || [];
  const disclosureModal =
    consentModalType === 'GMAIL'
      ? overview?.disclosures?.gmail
      : consentModalType === 'ANDROID_SMS'
      ? overview?.disclosures?.sms
      : null;

  if (hostels.length === 0) return null;

  return (
    <section
      data-testid="owner-payment-verification-section"
      className="bg-white dark:bg-[#0e222e] rounded-2xl border border-slate-200/90 dark:border-[#1a3d52] p-5 md:p-6 shadow-xs space-y-5"
    >
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 dark:border-[#1a3d52] pb-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 flex-wrap">
            <ShieldCheck className="h-5 w-5 text-teal-600 shrink-0" />
            <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
              Payment Notification Observers &amp; Verification
            </h2>
            <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200">
              Provisional Signals Only
            </span>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            SMS and Gmail alerts confirm incoming bank activity provisionally and attach transaction references. Only authoritative bank statement credits or gateway settlement mark rent paid.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          {hostels.length > 1 && (
            <select
              value={targetHostelId}
              onChange={(e) => setActiveHostelId(e.target.value)}
              aria-label="Select hostel for payment verification"
              className="h-8 px-2.5 rounded-lg border border-slate-200 dark:border-[#1a3d52] bg-white dark:bg-[#122b3b] text-xs font-medium"
            >
              {hostels.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                </option>
              ))}
            </select>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void loadObservers()}
            disabled={loading}
            className="h-8 px-3 text-xs rounded-lg"
          >
            <RefreshCw size={12} className={`mr-1.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </Button>
          {compact && (
            <Link
              href="/owner/payments"
              className="h-8 px-3 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold inline-flex items-center"
            >
              Open Full Ledger
            </Link>
          )}
        </div>
      </div>

      {loadError && (
        <div className="p-3 rounded-xl border border-rose-200 bg-rose-50 text-xs text-rose-800 flex items-center gap-2">
          <AlertCircle size={14} className="shrink-0" />
          <span>{loadError}</span>
        </div>
      )}

      {/* Observer Channels Row */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* Android SMS Card */}
        <div className="p-4 rounded-xl border border-slate-200/90 dark:border-[#1a3d52] bg-slate-50/60 dark:bg-[#122b3b]/60 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
              <Smartphone size={14} className="text-sky-600" /> Android SMS Observer
            </span>
            <span
              data-testid="sms-observer-status-badge"
              className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${smsDisplay.badgeClass}`}
            >
              {smsDisplay.label}
            </span>
          </div>
          <p className="text-[11px] text-slate-600 dark:text-slate-300">
            Reads bank/UPI credit SMS only on a paired StayKosh Android custom dev build after explicit permission (excludes OTPs &amp; chats).
          </p>
          <div className="text-[11px] text-slate-500 flex flex-wrap gap-x-4 gap-y-1">
            <span>Paired Devices: <strong>{devices.filter((d) => d.isActive).length}</strong></span>
            <span>
              Last Observation:{' '}
              <strong>
                {overview?.lastSuccessfulObservationAt
                  ? new Date(overview.lastSuccessfulObservationAt).toLocaleString()
                  : 'None yet'}
              </strong>
            </span>
          </div>
          <div className="flex flex-wrap gap-2 pt-1">
            {!overview?.consents?.sms?.granted || overview?.smsObserverStatus === 'DISCONNECTED' || overview?.smsObserverStatus === 'REVOKED' ? (
              <button
                type="button"
                onClick={() => {
                  setConsentChecked(false);
                  setConsentModalType('ANDROID_SMS');
                }}
                disabled={busyAction !== null}
                className="h-7 px-2.5 rounded-md bg-slate-900 text-white text-[11px] font-semibold hover:bg-slate-800 disabled:opacity-50"
              >
                Enable SMS Observer (Consent)
              </button>
            ) : (
              <>
                <Link
                  href="/owner/settings/payment-methods#youpi-gateway"
                  className="h-7 px-2.5 rounded-md border border-slate-200 bg-white text-[11px] font-semibold text-slate-700 inline-flex items-center hover:bg-slate-50"
                >
                  Manage Android Device
                </Link>
                <button
                  type="button"
                  onClick={() => void handleRevokeObserver('ANDROID_SMS')}
                  disabled={busyAction !== null}
                  className="h-7 px-2.5 rounded-md border border-rose-200 bg-rose-50 text-rose-700 text-[11px] font-semibold inline-flex items-center gap-1 hover:bg-rose-100"
                >
                  <Trash2 size={11} /> Revoke SMS Consent
                </button>
              </>
            )}
          </div>
        </div>

        {/* Gmail OAuth Card */}
        <div className="p-4 rounded-xl border border-slate-200/90 dark:border-[#1a3d52] bg-slate-50/60 dark:bg-[#122b3b]/60 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
              <Mail size={14} className="text-amber-600" /> Gmail Payment Observer
            </span>
            <span
              data-testid="gmail-observer-status-badge"
              className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${gmailDisplay.badgeClass}`}
            >
              {gmailDisplay.label}
            </span>
          </div>
          <p className="text-[11px] text-slate-600 dark:text-slate-300">
            {data?.gmail?.connection?.connectedEmail
              ? `Connected: ${data.gmail.connection.connectedEmail} · Searches bank credit alerts only (never stores OTPs or full mailbox).`
              : 'Uses Google OAuth (gmail.readonly restricted scope + encrypted server refresh token) to match bank credit emails.'}
          </p>
          <div className="text-[11px] text-slate-500 flex flex-wrap gap-x-4 gap-y-1">
            <span>
              Last Sync:{' '}
              <strong>
                {overview?.lastGmailSyncAt
                  ? new Date(overview.lastGmailSyncAt).toLocaleString()
                  : 'Never synced'}
              </strong>
            </span>
            <span>
              OAuth Config:{' '}
              <strong>{data?.gmail?.oauthConfigured ? 'Configured' : 'Google OAuth Env Required'}</strong>
            </span>
          </div>
          <div className="flex flex-wrap gap-2 pt-1">
            {gmailDisplay.label === 'Connected' ? (
              <>
                <button
                  type="button"
                  onClick={() => void handleSyncGmailNow()}
                  disabled={busyAction !== null}
                  className="h-7 px-2.5 rounded-md border border-slate-200 bg-white text-[11px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  {busyAction === 'gmail_poll' ? 'Syncing...' : 'Sync Gmail Now'}
                </button>
                <button
                  type="button"
                  onClick={() => void handleRevokeObserver('GMAIL')}
                  disabled={busyAction !== null}
                  className="h-7 px-2.5 rounded-md border border-rose-200 bg-rose-50 text-rose-700 text-[11px] font-semibold inline-flex items-center gap-1 hover:bg-rose-100"
                >
                  <Trash2 size={11} /> Disconnect &amp; Revoke
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setConsentChecked(false);
                  setConsentModalType('GMAIL');
                }}
                disabled={busyAction !== null}
                className="h-7 px-2.5 rounded-md bg-teal-600 text-white text-[11px] font-semibold hover:bg-teal-700 disabled:opacity-50"
              >
                {data?.gmail?.oauthConfigured ? 'Connect Gmail (Consent)' : 'Review Gmail Setup & Consent'}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Observation Counters */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
        <div className="p-3 rounded-xl border border-slate-200/80 dark:border-[#1a3d52] bg-slate-50/40 dark:bg-[#122b3b]/40">
          <div className="text-[10px] uppercase tracking-wider font-bold text-slate-400">
            Notifications Detected
          </div>
          <div className="text-lg font-black text-slate-900 dark:text-slate-100 mt-0.5">
            {metrics.detectedCount}
          </div>
        </div>
        <div className="p-3 rounded-xl border border-sky-200/80 bg-sky-50/40">
          <div className="text-[10px] uppercase tracking-wider font-bold text-sky-700">
            Matched Observations
          </div>
          <div className="text-lg font-black text-sky-800 mt-0.5">{metrics.matchedCount}</div>
        </div>
        <div className="p-3 rounded-xl border border-amber-200/80 bg-amber-50/40">
          <div className="text-[10px] uppercase tracking-wider font-bold text-amber-700">
            Unmatched Observations
          </div>
          <div className="text-lg font-black text-amber-800 mt-0.5">{metrics.unmatchedCount}</div>
        </div>
        <div className="p-3 rounded-xl border border-slate-200/80 dark:border-[#1a3d52] bg-slate-50/40">
          <div className="text-[10px] uppercase tracking-wider font-bold text-slate-500">
            Duplicates / Flagged
          </div>
          <div className="text-lg font-black text-slate-700 mt-0.5">
            {metrics.duplicateCount + metrics.mismatchCount}
          </div>
        </div>
      </div>

      {/* Detected Observations & Verification Status List */}
      <div className="space-y-2">
        <div className="flex items-center justify-between text-xs">
          <h3 className="font-bold text-slate-800 dark:text-slate-200">
            Detected Payment Signals &amp; Verification State
          </h3>
          {overview && overview.authoritativeMatchesCount === 0 && observations.length > 0 && (
            <span className="text-[11px] text-amber-700 font-medium">
              None authoritatively settled yet — upload CSV bank statement to finalize rent ledger
            </span>
          )}
        </div>

        {observations.length === 0 ? (
          <div className="p-5 rounded-xl border border-dashed border-slate-200 dark:border-[#1a3d52] text-center text-xs text-slate-500 space-y-1">
            <Clock className="h-5 w-5 mx-auto text-slate-400" />
            <p className="font-semibold text-slate-700 dark:text-slate-200">
              No SMS or Gmail payment notifications observed yet
            </p>
            <p>
              Connect Android SMS (custom dev build) or Gmail with explicit consent above, or upload an authoritative bank statement CSV in{' '}
              <Link href="/owner/payments" className="text-teal-700 font-semibold underline">
                Payments
              </Link>
              .
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-200/90 dark:border-[#1a3d52]">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="bg-slate-50 dark:bg-[#122b3b] text-[10px] uppercase tracking-wider text-slate-500">
                <tr>
                  <th className="py-2.5 px-3">Payment Reference</th>
                  <th className="py-2.5 px-3">Amount</th>
                  <th className="py-2.5 px-3">Transaction Ref / UTR</th>
                  <th className="py-2.5 px-3">Evidence Source</th>
                  <th className="py-2.5 px-3">Observed / Uploaded</th>
                  <th className="py-2.5 px-3">Verification Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-[#1a3d52]">
                {(compact ? observations.slice(0, 5) : observations).map((obs) => (
                  <tr key={obs.id} className="hover:bg-slate-50/70 dark:hover:bg-[#122b3b]/40">
                    <td className="py-2.5 px-3 font-mono text-[11px]">
                      {obs.paymentReference || 'Unmatched credit'}
                    </td>
                    <td className="py-2.5 px-3 font-bold text-slate-900 dark:text-slate-100">
                      ₹{obs.amountRupees}
                    </td>
                    <td className="py-2.5 px-3 font-mono text-[11px]">
                      <div>{obs.utr || obs.upiTrRef || <span className="text-slate-400">Not in message</span>}</div>
                      {obs.studentUtrMatched && (
                        <div className="text-[10px] font-sans font-semibold text-emerald-700 mt-0.5">
                          Student UTR Matched {obs.studentSubmittedUtrMasked ? `(${obs.studentSubmittedUtrMasked})` : ''}
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-3 font-medium">
                      {formatEvidenceSourceLabel(obs.source)}
                    </td>
                    <td className="py-2.5 px-3 text-[11px] text-slate-600 dark:text-slate-300 whitespace-nowrap">
                      <div>Tx: {new Date(obs.observedAt).toLocaleString()}</div>
                      {obs.ingestedAt && obs.ingestedAt !== obs.observedAt && (
                        <div className="text-[10px] text-slate-400">
                          Ingested: {new Date(obs.ingestedAt).toLocaleString()}
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-3">
                      <span
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border ${getVerificationBadgeClass(
                          obs.verificationStatus
                        )}`}
                      >
                        {obs.verificationStatus === 'PAYMENT_RECONCILED' ? (
                          <CheckCircle2 size={10} />
                        ) : obs.verificationStatus === 'REJECTED_DUPLICATE_MISMATCH' ? (
                          <XCircle size={10} />
                        ) : (
                          <ShieldAlert size={10} />
                        )}
                        {obs.verificationStatusLabel}
                      </span>
                      {obs.verificationStatus === 'POSSIBLE_PAYMENT_MATCH' && (
                        <div className="text-[10px] text-amber-700 mt-0.5">
                          Candidate match (amount/time only) — awaiting UTR &amp; bank statement
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Explicit Consent & Privacy Disclosure Dialog */}
      <Dialog
        open={consentModalType !== null}
        onOpenChange={(open) => {
          if (!open) {
            setConsentModalType(null);
            setConsentChecked(false);
          }
        }}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="text-base font-bold flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-teal-600" />
              {disclosureModal?.title || 'Observer Privacy & Consent'}
            </DialogTitle>
            <DialogDescription className="text-xs">
              Review exactly what StayKosh collects, excludes, and stores before granting permission. Refusing this optional permission will never block other StayKosh features or bank statement reconciliation.
            </DialogDescription>
          </DialogHeader>

          {disclosureModal && (
            <div className="space-y-3 text-xs text-slate-700 dark:text-slate-200 max-h-[60vh] overflow-y-auto pr-1">
              <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                <p className="font-bold text-slate-900">Why Needed</p>
                <p className="mt-1">{disclosureModal.whyNeeded}</p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="p-3 rounded-lg bg-emerald-50/70 border border-emerald-200">
                  <p className="font-bold text-emerald-900">Collected Metadata</p>
                  <ul className="list-disc pl-4 mt-1 space-y-1 text-[11px]">
                    {disclosureModal.dataCollected.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </div>
                <div className="p-3 rounded-lg bg-rose-50/70 border border-rose-200">
                  <p className="font-bold text-rose-900">Strictly Excluded</p>
                  <ul className="list-disc pl-4 mt-1 space-y-1 text-[11px]">
                    {disclosureModal.dataExcluded.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </div>
              </div>
              <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-[11px] text-amber-900 space-y-1">
                <p className="font-bold">Security, Storage &amp; Policy Scope</p>
                <p>{disclosureModal.storageSecurity}</p>
                <p>{disclosureModal.revocationControl}</p>
                {'scopeLimitationNote' in disclosureModal && (
                  <p className="font-medium pt-1">{disclosureModal.scopeLimitationNote}</p>
                )}
                {'androidPermissionsPlayNote' in disclosureModal && (
                  <p className="font-medium pt-1">{disclosureModal.androidPermissionsPlayNote}</p>
                )}
              </div>

              <label className="flex items-start gap-2.5 p-2.5 rounded-lg border border-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={consentChecked}
                  onChange={(e) => setConsentChecked(e.target.checked)}
                  className="mt-0.5"
                />
                <span className="text-[11px] font-medium">
                  I explicitly consent to enable{' '}
                  {consentModalType === 'GMAIL' ? 'Gmail bank-alert observation' : 'Android SMS bank-alert observation'}{' '}
                  under these provisional verification rules and know I can revoke access anytime.
                </span>
              </label>

              <div className="flex justify-end gap-2 pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setConsentModalType(null);
                    setConsentChecked(false);
                  }}
                >
                  Decline (Keep Disabled)
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={!consentChecked || busyAction !== null}
                  onClick={() => void handleConfirmConsentAndProceed()}
                  className="bg-teal-600 hover:bg-teal-700 text-white"
                >
                  {consentModalType === 'GMAIL' ? 'Grant Consent & Continue to Google' : 'Confirm SMS Consent'}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}
