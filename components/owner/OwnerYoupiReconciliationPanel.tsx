'use client';

import React, { useState, useEffect, useCallback } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  FileSpreadsheet,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Upload,
  Settings,
  RotateCcw,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import type {
  OwnerYoupiTransactionSummary,
  StudentYoupiAttemptSummary,
} from '@/lib/payments/youpi-ui-handlers';

interface RedactedMappingItem {
  hostelId: string;
  hostelName?: string | null;
  configured: boolean;
  merchantConnected?: boolean;
  receivingAccountConnected?: boolean;
  paymentNotificationsConnected?: boolean;
  payeeVpa: string | null;
  payeeName: string | null;
  credentialEnvironment: 'LIVE' | 'TEST' | 'SANDBOX' | null;
  isActive: boolean;
  updatedAt: string | null;
  lastVerification?: {
    verified: boolean;
    checkedAt: string | null;
    status: string | null;
    summary?: string | null;
  } | null;
}

interface OwnerYoupiOverviewResponse {
  gatewayEnabled: boolean;
  youpiConfigured: boolean;
  statementImportConfigured: boolean;
  schemaReady: boolean;
  hostelMappings: RedactedMappingItem[];
  summary: {
    totalGatewayOrders: number;
    openPendingCount: number;
    uncertainHoldCount: number;
    manualReviewCount: number;
    reconciledCount: number;
    refundCount: number;
    failedExpiredCancelledCount: number;
    reconciledTotalPaise: string;
    reconciledTotalRupees: string;
    pendingOrHeldTotalPaise: string;
    pendingOrHeldTotalRupees: string;
  };
  transactions: OwnerYoupiTransactionSummary[];
}

interface CsvImportBatchResult {
  imported: boolean;
  hostelId: string;
  batch: {
    importId: string | null;
    idempotentReplay: boolean;
    totalRows: number;
    acceptedRows: number;
    rejectedRows: number;
    reconciled: number;
    duplicates: number;
    conflicts: number;
    unmatched: number;
    ignored: number;
  };
  syncedOrdersCount: number;
  settledCount: number;
  settledOrderIds: string[];
}

interface OwnerYoupiReconciliationPanelProps {
  hostels: Array<{ id: string; name: string }>;
  selectedHostelId: string;
  onReconciliationUpdated?: () => void;
  onTransactionsLoaded?: (byPaymentId: Map<string, OwnerYoupiTransactionSummary>) => void;
}

function getGatewayBadgeMeta(gatewayStatus: string | null): {
  label: string;
  hint: string;
  className: string;
} {
  switch (gatewayStatus) {
    case 'RECONCILED':
      return {
        label: 'RECONCILED (Settled)',
        hint: 'Authoritatively matched to bank credit. Rent ledger updated.',
        className: 'bg-emerald-50 text-emerald-800 border-emerald-200',
      };
    case 'OBSERVED_SUCCESS':
      return {
        label: 'OBSERVED_SUCCESS (Hold)',
        hint: 'Provisional signal only — reservation held until bank statement or authoritative webhook settlement.',
        className: 'bg-sky-50 text-sky-800 border-sky-200',
      };
    case 'MANUAL_REVIEW':
      return {
        label: 'MANUAL_REVIEW (Hold)',
        hint: 'Ambiguity, late attempt, or amount mismatch detected. Reservation held for review.',
        className: 'bg-rose-50 text-rose-800 border-rose-200',
      };
    case 'PROCESSING':
      return {
        label: 'PROCESSING (Hold)',
        hint: 'Student indicated payment completed; reservation held pending bank verification.',
        className: 'bg-amber-50 text-amber-800 border-amber-200',
      };
    case 'PENDING_VERIFICATION':
      return {
        label: 'PENDING_VERIFICATION (Hold)',
        hint: 'Checkout timer elapsed while payment was in flight. Reservation preserved.',
        className: 'bg-amber-50 text-amber-800 border-amber-200',
      };
    case 'REFUND_PENDING':
      return {
        label: 'REFUND_PENDING',
        hint: 'Refund in progress. Reservation cannot be re-marked paid.',
        className: 'bg-purple-50 text-purple-800 border-purple-200',
      };
    case 'REFUNDED':
      return {
        label: 'REFUNDED',
        hint: 'Refund completed. Stale webhooks cannot move this payment back to paid.',
        className: 'bg-purple-100 text-purple-900 border-purple-300',
      };
    case 'FAILED':
      return {
        label: 'FAILED',
        hint: 'Attempt failed before credit.',
        className: 'bg-slate-100 text-slate-700 border-slate-200',
      };
    case 'EXPIRED':
      return {
        label: 'EXPIRED',
        hint: 'Order timed out before payment submission.',
        className: 'bg-slate-100 text-slate-600 border-slate-200',
      };
    case 'CANCELLED':
      return {
        label: 'CANCELLED',
        hint: 'Order cancelled cleanly while open.',
        className: 'bg-slate-100 text-slate-600 border-slate-200',
      };
    default:
      return {
        label: gatewayStatus || 'PENDING',
        hint: 'Awaiting student UPI completion.',
        className: 'bg-amber-50 text-amber-700 border-amber-200',
      };
  }
}

export function OwnerYoupiReconciliationPanel({
  hostels,
  selectedHostelId,
  onReconciliationUpdated,
  onTransactionsLoaded,
}: OwnerYoupiReconciliationPanelProps) {
  const [data, setData] = useState<OwnerYoupiOverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [syncingOrderIds, setSyncingOrderIds] = useState<Record<string, boolean>>({});
  const [expandedPaymentIds, setExpandedPaymentIds] = useState<Record<string, boolean>>({});
  const onTransactionsLoadedRef = React.useRef(onTransactionsLoaded);
  onTransactionsLoadedRef.current = onTransactionsLoaded;

  // Bank statement CSV import state
  const [csvHostelId, setCsvHostelId] = useState<string>('');
  const [csvText, setCsvText] = useState<string>('');
  const [csvFileName, setCsvFileName] = useState<string>('');
  const [importingCsv, setImportingCsv] = useState(false);
  const [importResult, setImportResult] = useState<CsvImportBatchResult | null>(null);

  const loadTransactions = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const qs = new URLSearchParams({
        hostelId: selectedHostelId || 'all',
        status: statusFilter,
      });
      const res = await fetch(`/api/owner/payments/youpi-transactions?${qs.toString()}`, {
        credentials: 'same-origin',
      });
      if (!res || typeof res.json !== 'function') {
        return;
      }
      const json = ((await res.json().catch(() => ({}))) ?? {}) as Partial<OwnerYoupiOverviewResponse> & {
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error || 'Failed to load YouPI gateway transactions');
      }
      const normalizedMappings = Array.isArray(json.hostelMappings) ? json.hostelMappings : [];
      const normalizedTransactions = Array.isArray(json.transactions) ? json.transactions : [];
      setData({
        gatewayEnabled: Boolean(json.gatewayEnabled),
        youpiConfigured: Boolean(json.youpiConfigured),
        statementImportConfigured: Boolean(json.statementImportConfigured),
        schemaReady: json.schemaReady !== false,
        hostelMappings: normalizedMappings,
        summary: json.summary ?? {
          totalGatewayOrders: 0,
          openPendingCount: 0,
          uncertainHoldCount: 0,
          manualReviewCount: 0,
          reconciledCount: 0,
          refundCount: 0,
          failedExpiredCancelledCount: 0,
          reconciledTotalPaise: '0',
          reconciledTotalRupees: '0.00',
          pendingOrHeldTotalPaise: '0',
          pendingOrHeldTotalRupees: '0.00',
        },
        transactions: normalizedTransactions,
      });

      if (onTransactionsLoadedRef.current) {
        const byPaymentId = new Map<string, OwnerYoupiTransactionSummary>();
        for (const tx of normalizedTransactions) {
          byPaymentId.set(tx.paymentId, tx);
        }
        onTransactionsLoadedRef.current(byPaymentId);
      }

      // Default CSV target hostel to a mapped hostel matching filter
      const mappedHostels = normalizedMappings.filter((m) =>
        Boolean(m.receivingAccountConnected || m.configured || m.isActive)
      );
      if (mappedHostels.length > 0) {
        setCsvHostelId((prev) => {
          if (selectedHostelId !== 'all' && mappedHostels.some((m) => m.hostelId === selectedHostelId)) {
            return selectedHostelId;
          }
          if (prev && mappedHostels.some((m) => m.hostelId === prev)) {
            return prev;
          }
          return mappedHostels[0].hostelId;
        });
      } else if (hostels.length > 0) {
        setCsvHostelId((prev) => prev || (selectedHostelId !== 'all' ? selectedHostelId : hostels[0].id));
      }
    } catch (err: unknown) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load YouPI ledger');
    } finally {
      setLoading(false);
    }
  }, [hostels, selectedHostelId, statusFilter]);

  useEffect(() => {
    loadTransactions();
  }, [loadTransactions]);

  const handleSyncSingleOrder = async (tx: OwnerYoupiTransactionSummary) => {
    const orderKey = tx.paymentOrderId || tx.merchantOrderId || tx.paymentId;
    if (!orderKey) return;
    setSyncingOrderIds((prev) => ({ ...prev, [orderKey]: true }));
    try {
      const res = await fetch(
        `/api/payments/youpi/orders/${encodeURIComponent(orderKey)}/status?sync=true`,
        { credentials: 'same-origin' }
      );
      const json = (await res.json().catch(() => ({}))) as {
        gatewayStatus?: string;
        settled?: boolean;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error || 'Unable to sync order with YouPI-PG');
      }
      toast.success(
        json.settled
          ? `Order ${orderKey} settled (RECONCILED) — student fee updated.`
          : `Order ${orderKey} synced: ${json.gatewayStatus || 'checked'}.`
      );
      await loadTransactions();
      onReconciliationUpdated?.();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'Status sync failed');
    } finally {
      setSyncingOrderIds((prev) => ({ ...prev, [orderKey]: false }));
    }
  };

  const handleCsvFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      toast.error('Bank statement CSV must be 2 MiB or smaller.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setCsvText(String(reader.result || ''));
      setCsvFileName(file.name);
    };
    reader.onerror = () => {
      toast.error('Failed to read selected CSV file.');
    };
    reader.readAsText(file);
  };

  const handleImportCsv = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!csvHostelId) {
      toast.error('Select a configured hostel first.');
      return;
    }
    if (!csvText.trim()) {
      toast.error('Upload or paste a bank statement CSV before importing.');
      return;
    }

    setImportingCsv(true);
    setImportResult(null);
    try {
      const res = await fetch('/api/owner/payments/youpi-statements/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          hostelId: csvHostelId,
          csvText,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as CsvImportBatchResult & { error?: string };
      if (!res.ok) {
        throw new Error(json.error || 'Statement reconciliation import failed');
      }

      setImportResult(json);
      setCsvText('');
      setCsvFileName('');
      toast.success(
        `Statement processed: ${json.batch.reconciled} YouPI match(es), ${json.settledCount} StayKosh ledger fee(s) settled.`
      );
      await loadTransactions();
      onReconciliationUpdated?.();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'CSV import failed');
    } finally {
      setImportingCsv(false);
    }
  };

  const hostelMappingsList = Array.isArray(data?.hostelMappings) ? data.hostelMappings : [];
  const transactionsList = Array.isArray(data?.transactions) ? data.transactions : [];
  const mappedHostels = hostelMappingsList.filter((m) =>
    Boolean(m.receivingAccountConnected || m.configured || m.isActive)
  );
  const summary = data?.summary;

  return (
    <div className="space-y-6">
      {/* Status Banner + Quick Setup Link */}
      <div className="bg-white dark:bg-[#0e222e] rounded-xl border border-slate-200 dark:border-[#1a3d52] p-5 shadow-xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 dark:border-[#1a3d52] pb-4">
          <div>
            <h2 className="text-base font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <ShieldCheck size={18} className="text-emerald-600" />
              YouPI-PG V2 Gateway Operations & Reconciliation
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Track live UPI checkout sessions, provisional observation holds, manual-review escalations, refunds, and bank statement CSV reconciliation.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span
              data-testid="youpi-platform-gateway-badge"
              className={`text-[10px] font-bold uppercase px-2.5 py-1 rounded-full border ${
                data?.gatewayEnabled
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                  : 'bg-amber-50 text-amber-800 border-amber-200'
              }`}
            >
              {data
                ? data.gatewayEnabled
                  ? 'Platform Gateway: Enabled'
                  : 'Platform Gateway: Disabled'
                : 'Platform Gateway: Checking...'}
            </span>
            <Link
              href="/owner/settings/payment-methods"
              className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-700 flex items-center gap-1.5"
            >
              <Settings size={13} /> Gateway Settings
            </Link>
            <button
              type="button"
              onClick={loadTransactions}
              disabled={loading}
              className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-700 flex items-center gap-1.5"
            >
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> Refresh
            </button>
          </div>
        </div>

        {data && !data.gatewayEnabled && (
          <div
            data-testid="youpi-platform-disabled-notice"
            className="p-3 rounded-lg bg-amber-50/80 border border-amber-200 text-xs text-amber-900"
          >
            <strong>Online Checkout Disabled (Pre-Activation):</strong> Global platform switch{' '}
            <code>PAYMENT_GATEWAY_ENABLED</code> is off, so student online payments remain blocked even when your hostel receiving account is ready and verified.
          </div>
        )}

        {loadError && (
          <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-700">
            {loadError}
          </div>
        )}

        {/* Summary KPI Strip */}
        {summary && (
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-xs">
            <div className="p-3 rounded-xl border border-slate-200 bg-slate-50/70">
              <p className="text-[10px] font-bold uppercase text-slate-400">Open / Pending</p>
              <p className="text-lg font-black text-slate-900 mt-0.5">{summary.openPendingCount}</p>
            </div>
            <div className="p-3 rounded-xl border border-amber-200 bg-amber-50/50">
              <p className="text-[10px] font-bold uppercase text-amber-700">Uncertain / Observed Hold</p>
              <p className="text-lg font-black text-amber-800 mt-0.5">{summary.uncertainHoldCount}</p>
              <p className="text-[10px] text-amber-700">Held ₹{summary.pendingOrHeldTotalRupees}</p>
            </div>
            <div className="p-3 rounded-xl border border-rose-200 bg-rose-50/50">
              <p className="text-[10px] font-bold uppercase text-rose-700">Manual Review</p>
              <p className="text-lg font-black text-rose-800 mt-0.5">{summary.manualReviewCount}</p>
            </div>
            <div className="p-3 rounded-xl border border-emerald-200 bg-emerald-50/50">
              <p className="text-[10px] font-bold uppercase text-emerald-700">Reconciled Settled</p>
              <p className="text-lg font-black text-emerald-800 mt-0.5">{summary.reconciledCount}</p>
              <p className="text-[10px] text-emerald-700">₹{summary.reconciledTotalRupees}</p>
            </div>
            <div className="p-3 rounded-xl border border-purple-200 bg-purple-50/50">
              <p className="text-[10px] font-bold uppercase text-purple-700">Refund Pending / Done</p>
              <p className="text-lg font-black text-purple-800 mt-0.5">{summary.refundCount}</p>
            </div>
          </div>
        )}

        {/* Hostel Mapping Summary Strip */}
        {hostelMappingsList.length > 0 && (
          <div className="flex flex-wrap gap-2 pt-1">
            {hostelMappingsList.map((m) => {
              const verificationState = m.lastVerification
                ? m.lastVerification.verified
                  ? 'Verified'
                  : 'Incomplete'
                : m.merchantConnected
                  ? 'Pending Verification'
                  : 'Unverified';
              const checkoutAvailable = Boolean(data?.gatewayEnabled && m.isActive && m.configured);
              const checkoutLabel = !data?.gatewayEnabled
                ? 'Online Checkout: Off (Global Switch Disabled)'
                : !m.isActive
                  ? 'Online Checkout: Off (Hostel Disabled)'
                  : !m.configured
                    ? 'Online Checkout: Incomplete'
                    : 'Online Checkout: Enabled';

              return (
                <div
                  key={m.hostelId}
                  className="text-[11px] px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50 flex flex-wrap items-center gap-2"
                >
                  <span className="font-semibold text-slate-800">{m.hostelName || 'Hostel'}</span>
                  {m.receivingAccountConnected || m.configured ? (
                    <>
                      <span className="font-mono text-slate-600">
                        {m.payeeVpa || 'Receiving account connected'}
                      </span>
                      <span
                        data-testid={`hostel-activation-badge-${m.hostelId}`}
                        className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase ${
                          m.isActive ? 'bg-sky-100 text-sky-900' : 'bg-amber-100 text-amber-800'
                        }`}
                      >
                        {m.isActive ? 'Hostel Activation: Enabled' : 'Hostel Activation: Disabled'}
                      </span>
                      <span
                        data-testid={`hostel-verification-badge-${m.hostelId}`}
                        className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase ${
                          m.lastVerification?.verified
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-slate-200 text-slate-800'
                        }`}
                      >
                        Merchant: {verificationState}
                      </span>
                      <span
                        data-testid={`hostel-checkout-badge-${m.hostelId}`}
                        className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase ${
                          checkoutAvailable
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-amber-100 text-amber-900'
                        }`}
                      >
                        {checkoutLabel}
                      </span>
                    </>
                  ) : (
                    <span className="text-slate-400">Not connected</span>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Status Filter Pills */}
        <div className="flex flex-wrap gap-1.5 pt-2 border-t border-slate-100">
          {[
            { id: 'ALL', label: 'All Gateway Orders' },
            { id: 'PENDING', label: 'Open / Pending' },
            { id: 'UNCERTAIN', label: 'Held / Observed Success' },
            { id: 'MANUAL_REVIEW', label: 'Manual Review' },
            { id: 'RECONCILED', label: 'Reconciled' },
            { id: 'REFUND', label: 'Refunds' },
            { id: 'FAILED_EXPIRED', label: 'Failed / Expired / Cancelled' },
          ].map((pill) => (
            <button
              key={pill.id}
              type="button"
              onClick={() => setStatusFilter(pill.id)}
              className={`px-3 py-1.5 rounded-lg text-[11px] font-semibold border transition ${
                statusFilter === pill.id
                  ? 'bg-teal-600 text-white border-teal-600'
                  : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
              }`}
            >
              {pill.label}
            </button>
          ))}
        </div>

        {/* Gateway Orders Table / Cards */}
        {transactionsList.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-500 border border-dashed border-slate-200 rounded-xl">
            {data && !data.schemaReady
              ? 'Stage 3.1 gateway tables are not yet applied in Supabase.'
              : 'No YouPI gateway orders match the current filter.'}
          </div>
        ) : (
          <div className="space-y-3">
            {transactionsList.map((tx) => {
              const badge = getGatewayBadgeMeta(tx.gatewayStatus);
              const orderKey = tx.paymentOrderId || tx.merchantOrderId || tx.paymentId;
              const isExpanded = Boolean(expandedPaymentIds[tx.paymentId]);
              return (
                <div
                  key={tx.paymentId}
                  className="rounded-xl border border-slate-200 p-4 bg-slate-50/40 space-y-2.5"
                >
                  <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-sm text-slate-900">{tx.studentName}</span>
                        {tx.roomNumber && (
                          <span className="text-[11px] font-semibold text-blue-700">Room {tx.roomNumber}</span>
                        )}
                        <span className="text-[11px] text-slate-500">{tx.hostelName || 'Hostel'}</span>
                        {tx.billingPeriod && (
                          <span className="text-[11px] font-medium text-slate-700">• {tx.billingPeriod}</span>
                        )}
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${badge.className}`}>
                          {badge.label}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-600">{badge.hint}</p>
                      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-slate-500 font-mono">
                        <span>Ref: {tx.merchantOrderId || '—'}</span>
                        <span>Order: {tx.paymentOrderId || '—'}</span>
                        <span>Attempt #{tx.attemptNumber ?? 1}</span>
                        {tx.upiTrRef && <span>TR: {tx.upiTrRef}</span>}
                        {tx.utr && (
                          <span className="text-emerald-700 font-bold">UTR: {tx.utr}</span>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-row md:flex-col items-center md:items-end justify-between gap-2 shrink-0">
                      <div className="text-right">
                        <p className="text-base font-black text-slate-900">₹{tx.amount}</p>
                        <p className="text-[10px] text-slate-400">
                          Local: {tx.localStatus}
                          {tx.reconciledAt ? ` • ${new Date(tx.reconciledAt).toLocaleString()}` : ''}
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {tx.paymentOrderId && (
                          <button
                            type="button"
                            onClick={() => handleSyncSingleOrder(tx)}
                            disabled={Boolean(syncingOrderIds[orderKey])}
                            className="px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-semibold text-slate-700 flex items-center gap-1 disabled:opacity-50"
                          >
                            <RefreshCw size={11} className={syncingOrderIds[orderKey] ? 'animate-spin' : ''} />
                            Sync Status
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedPaymentIds((prev) => ({
                              ...prev,
                              [tx.paymentId]: !prev[tx.paymentId],
                            }))
                          }
                          className="px-2 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-semibold text-slate-600 flex items-center gap-1"
                        >
                          {isExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                          History
                        </button>
                      </div>
                    </div>
                  </div>

                  {tx.lastError && (
                    <div className="text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-2.5 py-1.5 flex items-center gap-1.5">
                      <ShieldAlert size={13} className="shrink-0" />
                      <span>{tx.lastError}</span>
                    </div>
                  )}

                  {isExpanded && (
                    <div className="pt-2 border-t border-slate-200 grid grid-cols-1 md:grid-cols-2 gap-3 text-[11px]">
                      <div className="space-y-1">
                        <p className="font-bold text-slate-700 uppercase text-[10px]">
                          UPI Attempts ({(tx.attempts || []).length})
                        </p>
                        {(tx.attempts || []).length === 0 ? (
                          <p className="text-slate-400">No recorded attempt rows yet.</p>
                        ) : (
                          (tx.attempts || []).map((a: StudentYoupiAttemptSummary) => (
                            <div
                              key={`${tx.paymentId}_${a.attemptNumber}_${a.externalAttemptId}`}
                              className="p-2 rounded bg-white border border-slate-200 flex items-center justify-between gap-2 font-mono"
                            >
                              <span>
                                #{a.attemptNumber} ({a.status}) {a.upiTrRef ? `TR:${a.upiTrRef}` : ''}
                              </span>
                              <span className="text-slate-500">
                                {a.utr ? `UTR:${a.utr}` : a.failureReason || ''}
                              </span>
                            </div>
                          ))
                        )}
                      </div>

                      <div className="space-y-1">
                        <p className="font-bold text-slate-700 uppercase text-[10px]">
                          Audit Log ({(tx.recentAuditEvents || []).length})
                        </p>
                        {(tx.recentAuditEvents || []).length === 0 ? (
                          <p className="text-slate-400">No audit events yet.</p>
                        ) : (
                          (tx.recentAuditEvents || []).map((ev, idx) => (
                            <div
                              key={`${tx.paymentId}_aud_${idx}`}
                              className="p-2 rounded bg-white border border-slate-200 flex items-center justify-between gap-2"
                            >
                              <span className="font-semibold text-slate-700">
                                {ev.action} ({ev.previousStatus || '—'} → {ev.nextStatus || '—'})
                              </span>
                              <span className="text-[10px] text-slate-400">{ev.actorType}</span>
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Bank Statement CSV Reconciliation Importer */}
      <div className="bg-white dark:bg-[#0e222e] rounded-xl border border-slate-200 dark:border-[#1a3d52] p-5 shadow-xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 border-b border-slate-100 pb-3">
          <div>
            <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <FileSpreadsheet size={17} className="text-teal-600" />
              Bank Statement CSV Reconciliation (YouPI-PG V2)
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Import your hostel bank statement CSV (HDFC or standard date/narration/credit export, max 2 MiB) to match UTRs to exact integer paise amounts and mark rent invoices <code>paid</code>.
            </p>
          </div>
          {data && !data.statementImportConfigured && (
            <span className="text-[10px] font-bold px-2.5 py-1 rounded-full bg-amber-50 text-amber-800 border border-amber-200 shrink-0">
              Platform Statement Sync Inactive
            </span>
          )}
        </div>

        {mappedHostels.length === 0 ? (
          <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800 flex items-start gap-2.5">
            <AlertTriangle size={16} className="shrink-0 mt-0.5 text-amber-600" />
            <div>
              <p className="font-bold">No mapped hostel merchant accounts found</p>
              <p className="mt-0.5">
                Configure a hostel’s YouPI merchant & receiving account in{' '}
                <Link href="/owner/settings/payment-methods" className="underline font-semibold">
                  Payment Methods Settings
                </Link>{' '}
                before importing bank statements.
              </p>
            </div>
          </div>
        ) : (
          <form onSubmit={handleImportCsv} className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-1">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500">
                  Target Hostel & Receiving Account
                </label>
                <select
                  value={csvHostelId}
                  onChange={(e) => setCsvHostelId(e.target.value)}
                  className="w-full h-9 px-3 rounded-lg border border-slate-200 bg-white text-xs font-medium"
                >
                  {mappedHostels.map((m) => (
                    <option key={m.hostelId} value={m.hostelId}>
                      {m.hostelName || 'Hostel'} — {m.payeeVpa || 'Receiving account connected'}
                      {m.isActive ? '' : ' (Inactive)'}
                    </option>
                  ))}
                </select>
                <p className="text-[10px] text-slate-400">
                  Scoped server-side to your verified hostel mapping; cross-hostel or cross-merchant imports are blocked.
                </p>
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500">
                  Upload Bank Statement CSV (.csv)
                </label>
                <label className="h-9 px-3 rounded-lg border border-dashed border-slate-300 hover:border-teal-500 bg-slate-50/70 flex items-center justify-between text-xs cursor-pointer">
                  <span className="flex items-center gap-1.5 text-slate-700 truncate">
                    <Upload size={13} className="text-teal-600 shrink-0" />
                    {csvFileName ? csvFileName : 'Choose CSV file (max 2 MiB)'}
                  </span>
                  <input
                    type="file"
                    accept=".csv,text/csv"
                    onChange={handleCsvFileUpload}
                    className="hidden"
                  />
                </label>
              </div>
            </div>

            <div className="space-y-1">
              <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500">
                CSV Content Preview / Paste
              </label>
              <textarea
                rows={4}
                value={csvText}
                onChange={(e) => setCsvText(e.target.value)}
                placeholder="Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance&#10;06/12/2026,UPI-STUDENT-stu@okaxis-ICIC0001-412345678901-Rent,412345678901,06/12/2026,,5000.00,15000.00"
                className="w-full p-3 rounded-lg border border-slate-200 font-mono text-[11px] bg-white"
              />
            </div>

            {data && !data.statementImportConfigured && (
              <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-[11px] text-amber-800 flex items-center gap-2">
                <Clock size={14} className="shrink-0 text-amber-600" />
                <span>
                  Bank statement import from StayKosh requires platform gateway activation and server configuration by an administrator.
                </span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2">
              {csvText && (
                <button
                  type="button"
                  onClick={() => {
                    setCsvText('');
                    setCsvFileName('');
                  }}
                  className="px-3 py-2 rounded-lg border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 flex items-center gap-1"
                >
                  <RotateCcw size={12} /> Clear
                </button>
              )}
              <button
                type="submit"
                disabled={importingCsv || !csvText.trim() || !csvHostelId}
                className="px-4 py-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-xs font-bold disabled:opacity-50"
              >
                {importingCsv ? 'Reconciling Statement...' : 'Import & Reconcile Bank CSV'}
              </button>
            </div>
          </form>
        )}

        {importResult && (
          <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold flex items-center gap-1.5">
                <CheckCircle2 size={15} className="text-emerald-600" />
                Batch Reconciled ({importResult.batch.importId || 'CSV Batch'})
              </span>
              {importResult.batch.idempotentReplay && (
                <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-emerald-100">
                  Idempotent Replay
                </span>
              )}
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 text-[11px]">
              <div>Rows: <strong>{importResult.batch.totalRows}</strong></div>
              <div>Matched: <strong>{importResult.batch.reconciled}</strong></div>
              <div>Settled Fees: <strong>{importResult.settledCount}</strong></div>
              <div>Conflicts: <strong>{importResult.batch.conflicts}</strong></div>
              <div>Unmatched: <strong>{importResult.batch.unmatched}</strong></div>
              <div>Duplicates: <strong>{importResult.batch.duplicates}</strong></div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
