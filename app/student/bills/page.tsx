'use client';

import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { supabase } from '@/lib/supabase/client';
import { useAuth } from '@/lib/auth/context';
import { 
  Clock, 
  CreditCard, 
  Info,
  Calendar,
  AlertCircle,
  CheckCircle2,
  Building2,
  IndianRupee,
  Copy,
  Upload,
  FileText,
  X,
  Loader2,
  Zap
} from 'lucide-react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import {
  resolveAuthoritativeStudentAllocation,
  getFeeDisplayMeta,
  parseLocalDateOnly,
} from '@/lib/utils/student-allocation';
import {
  hasActiveGatewayOrderReference,
  isCollectedPaymentRecord,
  isManualPendingVerificationPayment,
  isPendingOrHeldGatewayPayment,
} from '@/lib/payments/order-state';
import { StudentYoupiCheckoutDialog } from '@/components/student/StudentYoupiCheckoutDialog';
import {
  StudentYoupiPayAction,
  type StudentYoupiAvailabilityState,
} from '@/components/student/StudentYoupiPayAction';
import type { StudentYoupiOrderSummary } from '@/lib/payments/youpi-ui-handlers';

function formatBillingMonth(monthYear?: string, dueDate?: string): string {
  if (monthYear) {
    const parts = monthYear.split('-');
    if (parts.length === 2) {
      const year = parseInt(parts[0], 10);
      const month = parseInt(parts[1], 10);
      if (!isNaN(year) && !isNaN(month)) {
        const d = new Date(year, month - 1, 1);
        return d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
      }
    }
    return monthYear;
  }
  if (dueDate) {
    return new Date(dueDate).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  }
  return 'Monthly Fee';
}

interface StudentPaymentRecord {
  id?: string;
  fee_id?: string | null;
  student_fees_id?: string | null;
  amount?: number | null;
  amount_paid?: number | null;
  payment_method?: string | null;
  payment_mode?: string | null;
  payment_status?: string | null;
  status?: string | null;
  gateway_order_id?: string | null;
  reference_number?: string | null;
  paid_date?: string | null;
  created_at?: string | null;
  notes?: string | null;
}

interface StudentFeeRecord {
  id: string;
  student_id?: string | null;
  hostel_id?: string | null;
  allocation_id?: string | null;
  amount: number;
  amount_due: number;
  due_date?: string | null;
  status?: string | null;
  payment_status?: string | null;
  payment_method?: string | null;
  paid_date?: string | null;
  created_at?: string | null;
  month_year?: string | null;
  reference_number?: string | null;
  rent_amount: number;
  electricity_amount: number;
  total_paid_for_fee: number;
  balance_due: number;
  has_pending_gateway_order: boolean;
  is_deposit: boolean;
  notes?: string | null;
}

export default function StudentBillsPage() {
  const { profile, user } = useAuth();
  const [studentRecord, setStudentRecord] = useState<any>(null);
  const [allocation, setAllocation] = useState<any>(null);
  const [paymentMethods, setPaymentMethods] = useState<any[]>([]);
  const [feesData, setFeesData] = useState<{
    fees: StudentFeeRecord[];
    total_due: number;
    total_paid: number;
    total_overdue: number;
    overdue_count?: number;
    pending_count?: number;
  }>({ fees: [], total_due: 0, total_paid: 0, total_overdue: 0 });
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);

  // Offline Payment Submission State
  const [selectedFeeForPayment, setSelectedFeeForPayment] = useState<any>(null);
  const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false);
  const [paymentMode, setPaymentMode] = useState<'upi' | 'bank' | 'cash'>('upi');
  const [referenceNumber, setReferenceNumber] = useState('');
  const [paymentNotes, setPaymentNotes] = useState('');
  const [receiptFile, setReceiptFile] = useState<File | null>(null);
  const [isSubmittingPayment, setIsSubmittingPayment] = useState(false);

  // Stage 3.2: Online YouPI-PG UPI Checkout & Recovery State
  const [youpiState, setYoupiState] = useState<StudentYoupiAvailabilityState>({
    loading: false,
    loaded: false,
    error: null,
    gatewayEnabled: false,
    youpiConfigured: false,
    hostelReady: false,
    schemaReady: true,
    ordersByFeeId: {},
  });
  const loadYoupiAvailability = useCallback(async (
    hostelId: string,
    feesForReturn?: StudentFeeRecord[],
    options?: { silent?: boolean }
  ) => {
    setYoupiState((prev) => ({
      ...prev,
      loading: options?.silent || prev.loaded ? false : true,
      error: null,
    }));
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession().catch(() => ({ data: { session: null } }));
      const headers: Record<string, string> = {};
      if (session?.access_token) {
        headers.Authorization = `Bearer ${session.access_token}`;
      }

      const youpiOrdersUrl = hostelId
        ? `/api/payments/youpi/student-orders?hostelId=${encodeURIComponent(hostelId)}`
        : '/api/payments/youpi/student-orders';
      const youpiRes = await fetch(youpiOrdersUrl, {
        credentials: 'same-origin',
        cache: 'no-store',
        headers,
      });

      const youpiJson = (await youpiRes.json().catch(() => ({}))) as {
        gatewayEnabled?: boolean;
        youpiConfigured?: boolean;
        hostelReady?: boolean;
        schemaReady?: boolean;
        orders?: StudentYoupiOrderSummary[];
        error?: string;
      };

      if (!youpiRes.ok) {
        setYoupiState((prev) => ({
          ...prev,
          loading: false,
          loaded: true,
          error: youpiJson.error || `HTTP ${youpiRes.status}`,
          gatewayEnabled: false,
          youpiConfigured: false,
          hostelReady: false,
        }));
        return;
      }

      const mapByFee: Record<string, StudentYoupiOrderSummary> = {};
      const listByFee: Record<string, StudentYoupiOrderSummary[]> = {};
      const orderPriority = (ord: StudentYoupiOrderSummary): number => {
        const gw = String(ord.gatewayStatus || '').toUpperCase();
        const ss = String(ord.settlementState || '').toUpperCase();
        if (ord.isSettled && gw === 'RECONCILED' && ss === 'RECONCILED') return 4;
        if (
          ord.reservationHeld ||
          ord.isUncertain ||
          ['PROCESSING', 'PENDING_VERIFICATION', 'OBSERVED_SUCCESS', 'MANUAL_REVIEW', 'REFUND_PENDING'].includes(gw)
        ) {
          return 3;
        }
        if (gw === 'INITIATED' || gw === 'PENDING') return 2;
        return 1;
      };
      for (const ord of youpiJson.orders || []) {
        if (!ord.feeId) continue;
        (listByFee[ord.feeId] = listByFee[ord.feeId] || []).push(ord);
        const existing = mapByFee[ord.feeId];
        if (!existing) {
          mapByFee[ord.feeId] = ord;
          continue;
        }
        const prevPri = orderPriority(existing);
        const nextPri = orderPriority(ord);
        if (nextPri > prevPri) {
          mapByFee[ord.feeId] = ord;
        } else if (nextPri === prevPri) {
          const prevTs = Date.parse(String(existing.createdAt || '')) || 0;
          const nextTs = Date.parse(String(ord.createdAt || '')) || 0;
          if (nextTs > prevTs) {
            mapByFee[ord.feeId] = ord;
          }
        }
      }
      setYoupiAttemptsByFeeId(listByFee);

      setYoupiState({
        loading: false,
        loaded: true,
        error: null,
        gatewayEnabled: Boolean(youpiJson.gatewayEnabled),
        youpiConfigured: Boolean(youpiJson.youpiConfigured),
        hostelReady: Boolean(youpiJson.hostelReady),
        schemaReady: youpiJson.schemaReady !== false,
        ordersByFeeId: mapByFee,
      });

      if (typeof window !== 'undefined' && !handledYoupiReturnRef.current && feesForReturn) {
        const params = new URLSearchParams(window.location.search);
        const returnOrderId = params.get('youpiOrderId');
        const returnFeeId =
          params.get('youpiFeeId') ||
          (returnOrderId
            ? (youpiJson.orders || []).find(
                (o) => o.paymentOrderId === returnOrderId || o.merchantOrderId === returnOrderId
              )?.feeId || null
            : null);
        if (returnFeeId) {
          const matchedFee = feesForReturn.find((f) => f.id === returnFeeId);
          if (matchedFee) {
            handledYoupiReturnRef.current = true;
            setSelectedFeeForYoupi(matchedFee);
            setIsYoupiDialogOpen(true);
          }
        }
      }
    } catch (err: unknown) {
      setYoupiState((prev) => ({
        ...prev,
        loading: false,
        loaded: true,
        error: err instanceof Error ? err.message : 'Network error checking UPI gateway status',
        gatewayEnabled: false,
        youpiConfigured: false,
        hostelReady: false,
      }));
    }
  }, []);
  const [youpiAttemptsByFeeId, setYoupiAttemptsByFeeId] = useState<
    Record<string, StudentYoupiOrderSummary[]>
  >({});
  const [selectedFeeForYoupi, setSelectedFeeForYoupi] = useState<StudentFeeRecord | null>(null);
  const [isYoupiDialogOpen, setIsYoupiDialogOpen] = useState(false);
  const handledYoupiReturnRef = useRef(false);
  const hasLoadedDataRef = useRef(false);

  const fetchData = useCallback(async (options?: { silent?: boolean }) => {
    if (!profile?.id && !user?.id && !profile?.email && !user?.email) return;
    const isBackgroundRefresh = Boolean(options?.silent) || hasLoadedDataRef.current;
    if (!isBackgroundRefresh) {
      setLoading(true);
      setFetchError(null);
    }
    try {
      const resolved = await resolveAuthoritativeStudentAllocation({
        supabase,
        profileId: profile?.id,
        userId: user?.id,
        email: profile?.email || user?.email,
      });

      const student = resolved.studentRecord;
      const alloc = resolved.allocation;
      const candidateIds = resolved.candidateStudentIds;

      setStudentRecord(student);

      if (alloc) {
        const depositCandidateIds = candidateIds.length > 0 ? candidateIds : [student?.id, alloc.student_id].filter(Boolean);
        const { data: depositPayments } = depositCandidateIds.length > 0
          ? await supabase
              .from('payments')
              .select('id, payment_status, status')
              .in('student_id', depositCandidateIds)
              .is('student_fees_id', null)
              .limit(1)
          : { data: [] };

        const hasPaidDeposit = (alloc as any).deposit_status === 'paid' || 
          (depositPayments && depositPayments.some((p: any) => p.payment_status === 'completed' || p.status === 'completed'));
        const allocationWithDeposit = {
          ...alloc,
          deposit_status: hasPaidDeposit ? 'paid' : 'pending'
        };
        setAllocation(allocationWithDeposit);

        const hostelData = alloc.hostels as any;
        const ownerId = Array.isArray(hostelData) ? hostelData[0]?.owner_id : hostelData?.owner_id;
        let methodsQuery = supabase
          .from('payment_methods')
          .select('*')
          .eq('hostel_id', alloc.hostel_id)
          .eq('is_active', true);

        if (ownerId) {
          methodsQuery = methodsQuery.eq('owner_id', ownerId);
        }

        const { data: methods, error: methodsError } = await methodsQuery.order('is_primary', { ascending: false });

        if (methodsError) throw methodsError;
        setPaymentMethods(methods ?? []);

        const { data: fees, error: feesError } = await supabase
          .from('student_fees')
          .select('*')
          .eq('allocation_id', alloc.id)
          .order('due_date', { ascending: true });

        if (feesError) throw feesError;

        const feeList = (fees ?? []) as StudentFeeRecord[];
        const feeIds = feeList.map((f: StudentFeeRecord) => f.id).filter(Boolean);

        let payments: StudentPaymentRecord[] = [];
        if (feeIds.length > 0 && depositCandidateIds.length > 0) {
          const { data: paymentsData, error: paymentsErr } = await supabase
            .from('payments')
            .select('*')
            .in('student_id', depositCandidateIds);

          if (!paymentsErr && paymentsData) {
            payments = paymentsData as StudentPaymentRecord[];
          }
        }

        // Fetch electricity charges strictly scoped to the active/authoritative allocation
        const primaryStudentId = student?.id || alloc.student_id;
        const { data: electricityChargesData } = primaryStudentId
          ? await supabase
              .from('student_electricity_charges')
              .select(`
                id,
                segment_id,
                room_id,
                charge_amount_paise,
                billing_month,
                billing_segments (
                  room_id,
                  start_date,
                  end_date,
                  segment_occupants (
                    student_id,
                    allocation_id
                  )
                )
              `)
              .eq('student_id', primaryStudentId)
          : { data: [] };

        const electricityByMonth = new Map<string, number>();
        (electricityChargesData || []).forEach((c: any) => {
          const rawSeg = c.billing_segments;
          const seg = Array.isArray(rawSeg) ? rawSeg[0] : rawSeg;
          const occs = seg?.segment_occupants || [];

          const matchesAllocation = occs.some((o: any) => o.allocation_id === alloc.id);
          const hasDifferentAllocForStudent = occs.some(
            (o: any) => o.student_id === primaryStudentId && Boolean(o.allocation_id) && o.allocation_id !== alloc.id
          );

          if (!matchesAllocation) {
            if (hasDifferentAllocForStudent) return;
            const segRoomId = seg?.room_id || c.room_id;
            if (segRoomId !== alloc.room_id) return;
            const allocStart = alloc.start_date || '';
            const allocEnd = alloc.end_date || '9999-12-31';
            const segStart = String(seg?.start_date || '').split('T')[0];
            const segEnd = String(seg?.end_date || new Date().toISOString()).split('T')[0];
            if (segStart && !(allocStart <= segEnd && allocEnd >= segStart)) return;
          }

          const key = c.billing_month;
          if (key) {
            const current = electricityByMonth.get(key) || 0;
            electricityByMonth.set(key, current + (c.charge_amount_paise || 0));
          }
        });

        const formattedFees: StudentFeeRecord[] = feeList.map((fee: StudentFeeRecord) => {
          const matchingPayments = payments.filter((p: StudentPaymentRecord) =>
            p.fee_id === fee.id || p.student_fees_id === fee.id
          );
          const payment = matchingPayments.find((p: StudentPaymentRecord) =>
            p.payment_status === 'completed' || p.status === 'completed' || p.payment_status === 'pending_verification' || p.status === 'pending_verification'
          ) || matchingPayments[0] || null;

          const monthKey = fee.month_year || (fee.due_date ? String(fee.due_date).substring(0, 7) : '');
          const electricityPaise = electricityByMonth.get(monthKey) || 0;
          const electricityRupees = electricityPaise / 100;
          const rentAmount = Number(fee.amount_due ?? fee.amount ?? 0);

          const isCollectedPayment = isCollectedPaymentRecord;

          const isManualPendingVerification = isManualPendingVerificationPayment;

          const hasPendingGatewayOrder =
            fee.status !== 'paid' &&
            fee.status !== 'cancelled' &&
            matchingPayments.some(
              (p: StudentPaymentRecord) =>
                hasActiveGatewayOrderReference(p) && isPendingOrHeldGatewayPayment(p)
            );

          const totalPaidForFee = Number(
            matchingPayments
              .filter(isCollectedPayment)
              .reduce((sum: number, p: StudentPaymentRecord) => sum + Number(p.amount_paid ?? p.amount ?? 0), 0)
              .toFixed(2)
          );

          let finalStatus = fee.status || 'pending';
          if (finalStatus === 'cancelled') {
            finalStatus = 'cancelled';
          } else if (matchingPayments.some(isManualPendingVerification)) {
            finalStatus = 'pending_verification';
          } else if (totalPaidForFee >= rentAmount && rentAmount > 0) {
            finalStatus = 'paid';
          } else if (totalPaidForFee > 0 && totalPaidForFee < rentAmount) {
            finalStatus = 'partially_paid';
          } else if (finalStatus === 'pending_verification' && !matchingPayments.some(isManualPendingVerification)) {
            finalStatus = 'pending';
          }

          const effectiveCollected =
            finalStatus === 'paid' && matchingPayments.length === 0
              ? rentAmount
              : Math.min(rentAmount, totalPaidForFee);
          const balanceDue =
            finalStatus === 'paid' || finalStatus === 'cancelled'
              ? 0
              : Math.max(0, Number((rentAmount - effectiveCollected).toFixed(2)));
          const isDeposit = String(fee.month_year || '').trim().toLowerCase() === 'deposit';

          return {
            ...fee,
            rent_amount: rentAmount,
            electricity_amount: electricityRupees,
            amount_due: rentAmount,
            amount: rentAmount,
            total_paid_for_fee: effectiveCollected,
            balance_due: balanceDue,
            has_pending_gateway_order: hasPendingGatewayOrder,
            is_deposit: isDeposit,
            month_year: fee.month_year,
            reference_number: payment?.reference_number,
            payment_method: payment?.payment_method || fee.payment_method,
            paid_date: payment?.paid_date || fee.paid_date,
            payment_status: finalStatus
          };
        });

        // Chronological sort by nearest / current due date first
        formattedFees.sort((a: any, b: any) => {
          const dateA = new Date(a.due_date || a.created_at).getTime();
          const dateB = new Date(b.due_date || b.created_at).getTime();
          return dateA - dateB;
        });

        const isFeeOverdue = (fee: any) => {
          const st = fee.payment_status || fee.status;
          if (st === 'paid' || st === 'pending_verification' || st === 'cancelled' || st === 'partially_paid') return false;
          if (st === 'overdue') return true;
          const due = parseLocalDateOnly(fee.due_date);
          if (!due) return false;
          const today = new Date();
          today.setHours(0, 0, 0, 0);
          return due.getTime() < today.getTime();
        };

        const overdueFees = formattedFees.filter(isFeeOverdue);
        const total_overdue = overdueFees
          .reduce((sum: number, f: StudentFeeRecord) => sum + Number(f.balance_due ?? f.amount), 0);

        const total_due = formattedFees
          .filter((f: StudentFeeRecord) => {
            const st = f.payment_status || f.status;
            return st === 'pending' || st === 'partially_paid' || st === 'overdue' || isFeeOverdue(f);
          })
          .reduce((sum: number, f: StudentFeeRecord) => sum + Number(f.balance_due ?? f.amount), 0);

        const total_paid = formattedFees.reduce(
          (sum: number, f: StudentFeeRecord) => sum + Number(f.total_paid_for_fee ?? 0),
          0
        );

        setFeesData({
          fees: formattedFees,
          total_due,
          total_paid,
          total_overdue,
          overdue_count: overdueFees.length,
          pending_count: formattedFees.filter((f: StudentFeeRecord) => {
            const st = f.payment_status || f.status;
            return st === 'pending' || st === 'partially_paid' || st === 'overdue' || isFeeOverdue(f);
          }).length
        });

        // Non-blocking Stage 3.2 fetch: load YouPI availability & student's own gateway orders
        const resolvedHostelId =
          alloc.hostel_id || (alloc.rooms as { hostel_id?: string | null } | null)?.hostel_id || '';
        await loadYoupiAvailability(resolvedHostelId, formattedFees, { silent: isBackgroundRefresh });
      } else {
        setAllocation(null);
        setPaymentMethods([]);
        setFeesData({ fees: [], total_due: 0, total_paid: 0, total_overdue: 0, overdue_count: 0, pending_count: 0 });
        setYoupiState({
          loading: false,
          loaded: true,
          error: null,
          gatewayEnabled: false,
          youpiConfigured: false,
          hostelReady: false,
          schemaReady: true,
          ordersByFeeId: {},
        });
      }

      hasLoadedDataRef.current = true;
    } catch (err: any) {
      console.error('[StudentBills] fetchData failed:', err);
      const message = err?.message || 'Failed to load billing details';
      if (!isBackgroundRefresh) {
        setFetchError(message);
        toast.error(message);
      }
    } finally {
      if (!isBackgroundRefresh) {
        setLoading(false);
      }
    }
  }, [profile?.id, user?.id, profile?.email, user?.email, loadYoupiAvailability]);

  const refreshYoupiBillingInBackground = useCallback(
    () => fetchData({ silent: true }),
    [fetchData]
  );

  const activeYoupiFee = useMemo(() => {
    if (!selectedFeeForYoupi) return null;
    return feesData.fees.find((f) => f.id === selectedFeeForYoupi.id) ?? selectedFeeForYoupi;
  }, [selectedFeeForYoupi, feesData.fees]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const getSummaryFee = () => {
    if (!feesData.fees || feesData.fees.length === 0) return null;
    const nonCancelledFees = feesData.fees.filter((f: StudentFeeRecord) => (f.payment_status || f.status) !== 'cancelled');
    const nonDepositRentFees = nonCancelledFees.filter((f: StudentFeeRecord) => !f.is_deposit);
    const pool = nonDepositRentFees.length > 0 ? nonDepositRentFees : nonCancelledFees;
    if (pool.length === 0) return null;

    const now = new Date();
    const currentMonthFee = pool.find((f: StudentFeeRecord) => {
      if (f.month_year) {
        const parts = f.month_year.split('-');
        if (parts.length === 2) {
          const y = parseInt(parts[0], 10);
          const m = parseInt(parts[1], 10);
          if (y === now.getFullYear() && m === (now.getMonth() + 1)) return true;
        }
      }
      if (f.due_date) {
        const d = new Date(f.due_date);
        return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear();
      }
      return false;
    });
    if (currentMonthFee) return currentMonthFee;

    const firstUnpaid = pool.find((f: StudentFeeRecord) => (f.payment_status || f.status) !== 'paid');
    if (firstUnpaid) return firstUnpaid;

    return pool[0];
  };

  const summaryFee = getSummaryFee();

  const getDaysRemainingBadge = (fee: any) => {
    if (fee.payment_status === 'paid' || fee.status === 'paid') {
      return { text: 'Paid ✓', className: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300' };
    }
    if (fee.payment_status === 'pending_verification' || fee.status === 'pending_verification') {
      return { text: 'Verification Pending', className: 'bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300' };
    }
    const due = parseLocalDateOnly(fee.due_date) || new Date(fee.due_date);
    const today = new Date();
    due.setHours(0, 0, 0, 0);
    today.setHours(0, 0, 0, 0);
    const diffTime = due.getTime() - today.getTime();
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

    if (diffDays > 0) {
      return { text: `${diffDays} days remaining`, className: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300' };
    } else if (diffDays === 0) {
      return { text: 'Due Today', className: 'bg-teal-100 text-teal-800 font-bold dark:bg-teal-950/60 dark:text-teal-300' };
    } else {
      return { text: `Overdue by ${Math.abs(diffDays)} days`, className: 'bg-rose-100 text-rose-800 font-bold dark:bg-rose-950/60 dark:text-rose-300' };
    }
  };

  const retryYoupiAvailability = () => {
    const resolvedHostelId =
      allocation?.hostel_id ||
      (allocation?.rooms as { hostel_id?: string | null } | null)?.hostel_id ||
      '';
    void loadYoupiAvailability(resolvedHostelId, feesData.fees);
  };

  const openYoupiCheckout = (fee: StudentFeeRecord) => {
    const effectiveStatus = fee.payment_status || fee.status;
    const remainingBalance = Number((fee.balance_due ?? Math.max(0, Number(fee.amount || 0) - Number(fee.total_paid_for_fee || 0))).toFixed(2));
    const existingOrder = youpiState.ordersByFeeId[fee.id];
    if (fee.is_deposit) {
      toast.error('Security deposits are paid separately and are not supported in online rent checkout.');
      return;
    }
    if (effectiveStatus === 'cancelled') {
      toast.error('This invoice has been cancelled.');
      return;
    }
    if (effectiveStatus === 'pending_verification') {
      toast.info('Manual payment proof is pending owner verification for this fee.');
      return;
    }
    if (remainingBalance <= 0 && !existingOrder) {
      toast.info('This fee has no remaining rent balance.');
      return;
    }
    if (
      !existingOrder &&
      (!youpiState.gatewayEnabled || !youpiState.youpiConfigured || !youpiState.hostelReady)
    ) {
      toast.error('Online UPI payment is currently unavailable for this hostel. Please submit manual payment proof.');
      return;
    }
    setSelectedFeeForYoupi(fee);
    setIsYoupiDialogOpen(true);
  };

  const openPaymentModal = (fee: any) => {
    const effectiveStatus = fee.payment_status || fee.status;
    const remainingBalance = Number((fee.balance_due ?? Math.max(0, Number(fee.amount || 0) - Number(fee.total_paid_for_fee || 0))).toFixed(2));
    if (effectiveStatus === 'cancelled') {
      toast.error('This invoice has been cancelled.');
      return;
    }
    if (effectiveStatus === 'paid' || remainingBalance <= 0) {
      toast.info('This fee is already marked as paid.');
      return;
    }
    if (effectiveStatus === 'pending_verification') {
      toast.info('Payment proof has already been submitted and is pending verification.');
      return;
    }
    if (fee.has_pending_gateway_order) {
      toast.error('An online payment order is pending reconciliation for this fee. Wait before submitting manual proof.');
      return;
    }
    setSelectedFeeForPayment(fee);
    setPaymentMode('upi');
    setReferenceNumber('');
    setPaymentNotes('');
    setReceiptFile(null);
    setIsPaymentModalOpen(true);
  };

  const handleSubmitPaymentProof = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFeeForPayment) return;

    const effectiveStatus = selectedFeeForPayment.payment_status || selectedFeeForPayment.status;
    const remainingBalance = Number(
      (
        selectedFeeForPayment.balance_due ??
        Math.max(0, Number(selectedFeeForPayment.amount || 0) - Number(selectedFeeForPayment.total_paid_for_fee || 0))
      ).toFixed(2)
    );

    if (effectiveStatus === 'cancelled') {
      toast.error('This invoice has been cancelled.');
      return;
    }
    if (effectiveStatus === 'paid' || remainingBalance <= 0) {
      toast.error('This fee is already marked as paid.');
      return;
    }
    if (effectiveStatus === 'pending_verification') {
      toast.error('Payment proof is already pending verification for this fee.');
      return;
    }
    if (selectedFeeForPayment.has_pending_gateway_order) {
      toast.error('An online payment order is pending reconciliation for this fee. Wait before submitting manual proof.');
      return;
    }
    if (remainingBalance > Number(selectedFeeForPayment.amount || 0)) {
      toast.error('Calculated remaining balance exceeds the invoice total.');
      return;
    }

    // Authenticated student ownership validation
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      toast.error('You must be signed in to submit payment proof.');
      return;
    }

    if (!studentRecord?.id || selectedFeeForPayment.student_id !== studentRecord.id) {
      toast.error('Unauthorized: You can only submit payment proof for your own fees.');
      return;
    }

    const trimmedRef = referenceNumber.trim();
    if (paymentMode !== 'cash' && (!trimmedRef || trimmedRef.length < 4)) {
      toast.error(`Please provide a valid reference / UTR number for ${paymentMode.toUpperCase()} payment (at least 4 characters).`);
      return;
    }

    if (receiptFile) {
      const validTypes = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
      if (!validTypes.includes(receiptFile.type)) {
        toast.error('Invalid file format. Allowed formats: JPG, PNG, WEBP, PDF.');
        return;
      }
      if (receiptFile.size > 5 * 1024 * 1024) {
        toast.error('Receipt file size must be less than 5MB.');
        return;
      }
    }

    setIsSubmittingPayment(true);
    try {
      let proofUrl: string | null = null;

      if (receiptFile) {
        const fileExt = receiptFile.name.split('.').pop()?.toLowerCase() || 'png';
        const cleanFileName = `${studentRecord.id}/${selectedFeeForPayment.id}_${Date.now()}.${fileExt}`;
        const filePath = `receipts/${cleanFileName}`;

        const { error: uploadError } = await supabase.storage
          .from('payments')
          .upload(filePath, receiptFile, {
            cacheControl: '3600',
            upsert: true
          });

        if (uploadError) {
          throw new Error(`Receipt upload failed: ${uploadError.message}`);
        }

        const { data: urlData } = supabase.storage
          .from('payments')
          .getPublicUrl(filePath);

        proofUrl = urlData.publicUrl;
      }

      const formattedRef = trimmedRef
        ? `[${paymentMode.toUpperCase()}] ${trimmedRef}`
        : `[${paymentMode.toUpperCase()}] Offline Payment`;

      // Call authoritative record_student_payment RPC using remaining balance due
      const { error: rpcError } = await supabase.rpc('record_student_payment', {
        p_student_fees_id: selectedFeeForPayment.id,
        p_amount: remainingBalance,
        p_payment_method: paymentMode,
        p_reference_number: formattedRef,
        p_proof_url: proofUrl,
        p_notes: paymentNotes.trim() || null
      });

      if (rpcError) throw rpcError;

      toast.success('Payment proof submitted successfully! Awaiting owner verification.');
      setIsPaymentModalOpen(false);
      setSelectedFeeForPayment(null);
      setReferenceNumber('');
      setPaymentNotes('');
      setReceiptFile(null);
      await fetchData();
    } catch (err: any) {
      console.error(err);
      toast.error(err.message || 'Failed to submit payment proof');
    } finally {
      setIsSubmittingPayment(false);
    }
  };

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Clock className="animate-spin h-8 w-8 text-teal-600" />
      </div>
    );
  }

  if (fetchError) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[360px] space-y-4">
        <div className="h-14 w-14 rounded-2xl bg-rose-50 border border-rose-200 flex items-center justify-center">
          <AlertCircle className="h-7 w-7 text-rose-600" />
        </div>
        <div className="text-center max-w-md space-y-1">
          <h2 className="text-lg font-bold text-slate-900 dark:text-slate-100">Unable to load billing records</h2>
          <p className="text-sm text-slate-600 dark:text-slate-400">{fetchError}</p>
        </div>
        <Button onClick={() => void fetchData()} className="bg-teal-600 hover:bg-teal-700 text-white rounded-xl text-xs font-semibold">
          Retry
        </Button>
      </div>
    );
  }

  if (!allocation && !studentRecord) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px]">
        <div className="h-16 w-16 rounded-2xl bg-rose-50 border border-rose-100 flex items-center justify-center mb-4">
          <AlertCircle className="h-8 w-8 text-rose-600" />
        </div>
        <h2 className="text-xl font-bold text-slate-900 mb-2">Student Record Not Found</h2>
        <p className="text-slate-600 text-center max-w-md">Please make sure you are registered as a student to access bills.</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-4 border-b border-slate-200/80 dark:border-[#1a3d52]">
        <div>
          <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">Fees &amp; Billing</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">View your monthly rent schedule and submit payment proofs.</p>
        </div>
      </div>

      {!allocation ? (
        <Card className="border border-slate-200/90 dark:border-[#1a3d52] bg-white dark:bg-[#0e222e] shadow-sm">
          <CardContent className="p-12 text-center">
            <div className="h-16 w-16 rounded-2xl bg-amber-50 border border-amber-100 dark:bg-amber-950/40 dark:border-amber-900/60 flex items-center justify-center mx-auto mb-4">
              <Info className="h-8 w-8 text-amber-600 dark:text-amber-400" />
            </div>
            <h3 className="text-xl font-bold text-slate-900 dark:text-slate-100 mb-2">No Active Room Allocation</h3>
            <p className="text-slate-600 dark:text-slate-400 max-w-md mx-auto">
              Your billing details and payment tracking will become active once the owner approves your room booking request and allocates you a room.
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-6">
          {/* Summary Cards */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <Card className="border border-slate-200/90 dark:border-[#1a3d52] bg-white dark:bg-[#0e222e] shadow-sm">
              <CardContent className="p-4">
                <div className="flex items-center gap-3 mb-2">
                  <div className="h-10 w-10 rounded-xl bg-amber-50 border border-amber-100 dark:bg-amber-950/40 dark:border-amber-900/60 flex items-center justify-center text-amber-600 dark:text-amber-400 shrink-0">
                    <IndianRupee className="h-5 w-5" />
                  </div>
                  <div>
                    <p className="text-xs text-slate-500 dark:text-slate-400">Total Due</p>
                    <p className="font-bold text-slate-900 dark:text-slate-100">₹{feesData.total_due.toLocaleString('en-IN')}</p>
                  </div>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {feesData.pending_count ??
                    feesData.fees.filter((f: StudentFeeRecord) =>
                      ['pending', 'partially_paid', 'overdue'].includes(f.payment_status || f.status || '')
                    ).length}{' '}
                  pending bills
                </p>
              </CardContent>
            </Card>

            <Card className="border border-slate-200/90 dark:border-[#1a3d52] bg-white dark:bg-[#0e222e] shadow-sm">
              <CardContent className="p-4">
                <div className="flex items-center gap-3 mb-2">
                  <div className="h-10 w-10 rounded-xl bg-emerald-50 border border-emerald-100 dark:bg-emerald-950/40 dark:border-emerald-900/60 flex items-center justify-center text-emerald-600 dark:text-emerald-400 shrink-0">
                    <CheckCircle2 className="h-5 w-5" />
                  </div>
                  <div>
                    <p className="text-xs text-slate-500 dark:text-slate-400">Total Paid</p>
                    <p className="font-bold text-slate-900 dark:text-slate-100">₹{feesData.total_paid.toLocaleString('en-IN')}</p>
                  </div>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {feesData.fees.filter((f: StudentFeeRecord) => (f.payment_status || f.status) === 'paid').length} paid bills
                </p>
              </CardContent>
            </Card>

            <Card className="border border-slate-200/90 dark:border-[#1a3d52] bg-white dark:bg-[#0e222e] shadow-sm">
              <CardContent className="p-4">
                <div className="flex items-center gap-3 mb-2">
                  <div className="h-10 w-10 rounded-xl bg-rose-50 border border-rose-100 dark:bg-rose-950/40 dark:border-rose-900/60 flex items-center justify-center text-rose-600 dark:text-rose-400 shrink-0">
                    <AlertCircle className="h-5 w-5" />
                  </div>
                  <div>
                    <p className="text-xs text-slate-500 dark:text-slate-400">Overdue</p>
                    <p className="font-bold text-slate-900 dark:text-slate-100">₹{feesData.total_overdue.toLocaleString('en-IN')}</p>
                  </div>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">{(() => {
                  const count =
                    feesData.overdue_count ??
                    feesData.fees.filter((f: StudentFeeRecord) => (f.payment_status || f.status) === 'overdue').length;
                  return `${count} overdue ${count === 1 ? 'bill' : 'bills'}`;
                })()}</p>
              </CardContent>
            </Card>
          </div>

          {/* Current Month Summary */}
          {summaryFee && (
            <Card className="border border-slate-200/90 dark:border-[#1a3d52] bg-white dark:bg-[#0e222e] shadow-sm">
              <CardContent className="p-6">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
                  <div className="space-y-2">
                    <p className="text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                      {formatBillingMonth(summaryFee.month_year ?? undefined, summaryFee.due_date ?? undefined)}
                    </p>
                    <div className="flex items-baseline gap-2">
                      <h2 className="text-3xl font-bold text-slate-900 dark:text-slate-100">
                        ₹{(summaryFee.payment_status === 'paid' ? 0 : Number(summaryFee.balance_due ?? summaryFee.amount)).toLocaleString('en-IN')}
                      </h2>
                      <span className="text-sm text-slate-500 dark:text-slate-400">
                        rent due of ₹{Number(summaryFee.rent_amount ?? summaryFee.amount).toLocaleString('en-IN')}
                        {summaryFee.total_paid_for_fee > 0 && summaryFee.payment_status !== 'paid' && (
                          <> · Paid so far: ₹{Number(summaryFee.total_paid_for_fee).toLocaleString('en-IN')}</>
                        )}
                        {summaryFee.electricity_amount > 0 && (
                          <>
                            {' '}· Separate electricity: ₹{summaryFee.electricity_amount.toFixed(2)}{' '}
                            <Link href="/student/electricity" className="text-teal-600 dark:text-teal-400 hover:underline font-medium">
                              (Electricity Ledger)
                            </Link>
                          </>
                        )}
                      </span>
                    </div>
                    <div className="flex items-center gap-4 text-sm text-slate-600 dark:text-slate-300 flex-wrap">
                      <span className="flex items-center gap-1">
                        <Calendar size={14} />
                        Due: {summaryFee.due_date ? (parseLocalDateOnly(summaryFee.due_date) || new Date(summaryFee.due_date)).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—'}
                      </span>
                      <span className={cn("px-2.5 py-0.5 rounded-full text-xs font-semibold", getFeeDisplayMeta(summaryFee).badgeClass)}>
                        {getFeeDisplayMeta(summaryFee).label}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-col sm:flex-row items-start sm:items-center gap-3">
                    <span className={cn("px-3 py-1.5 rounded-full text-xs font-semibold", getDaysRemainingBadge(summaryFee).className)}>
                      {getDaysRemainingBadge(summaryFee).text}
                    </span>
                    {(() => {
                      const summaryStatus = summaryFee.payment_status || summaryFee.status;
                      const summaryRemaining = Number(summaryFee.balance_due ?? summaryFee.amount ?? 0);
                      const summaryYoupi = youpiState.ordersByFeeId[summaryFee.id];
                      const summaryGwStatus = summaryYoupi?.gatewayStatus || null;
                      const hasYoupiHold =
                        summaryFee.has_pending_gateway_order ||
                        Boolean(summaryYoupi && (summaryYoupi.isUncertain || summaryYoupi.reservationHeld));

                      if (hasYoupiHold) {
                        const smsMatched = summaryYoupi?.smsCrossVerification?.status === 'SMS_MATCHED';
                        return (
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={cn(
                                'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border',
                                smsMatched
                                  ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 border-emerald-200 dark:border-emerald-900/60'
                                  : 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-900/60'
                              )}
                            >
                              {smsMatched ? <CheckCircle2 size={14} /> : <Clock size={14} />}
                              {smsMatched
                                ? 'Bank SMS Matched — Final Confirmation Pending'
                                : summaryGwStatus === 'OBSERVED_SUCCESS'
                                ? 'Payment Observed — Awaiting Final Settlement'
                                : summaryGwStatus === 'MANUAL_REVIEW'
                                ? 'Payment Under Verification Review'
                                : 'Online Payment Pending Reconciliation'}
                            </span>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => openYoupiCheckout(summaryFee)}
                              className="h-8 text-xs font-semibold"
                            >
                              View / Refresh Status
                            </Button>
                          </div>
                        );
                      }
                      if (summaryStatus === 'pending_verification') {
                        return (
                          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-900/60">
                            <Clock size={14} />
                            Awaiting Verification
                          </span>
                        );
                      }
                      if (summaryStatus && ['pending', 'overdue', 'partially_paid'].includes(summaryStatus) && summaryRemaining > 0) {
                        return (
                          <div className="flex flex-wrap items-center gap-2">
                            <StudentYoupiPayAction
                              fee={summaryFee}
                              existingOrder={summaryYoupi}
                              availability={youpiState}
                              variant="summary"
                              onOpenCheckout={() => openYoupiCheckout(summaryFee)}
                              onRetryAvailability={retryYoupiAvailability}
                            />
                            <Button
                              onClick={() => openPaymentModal(summaryFee)}
                              className="bg-teal-600 hover:bg-teal-700 text-white font-semibold text-xs flex items-center gap-1.5 h-8 shadow-sm"
                            >
                              <CreditCard size={14} />
                              Submit Payment Proof
                            </Button>
                          </div>
                        );
                      }
                      return null;
                    })()}
                  </div>
                </div>
              </CardContent>
            </Card>
          )}

          {/* Hostel Payment Details placed directly before schedule for quick access */}
          <Card className="border border-slate-200/90 dark:border-[#1a3d52] bg-white dark:bg-[#0e222e] shadow-sm">
            <CardContent className="p-6">
              <div className="flex items-center justify-between gap-2 mb-4 flex-wrap">
                <div className="flex items-center gap-2.5">
                  <div className="h-8 w-8 rounded-xl bg-teal-50 text-teal-700 border border-teal-200/60 dark:bg-teal-500/10 dark:text-teal-400 dark:border-teal-500/20 flex items-center justify-center shrink-0">
                    <Building2 className="h-4 w-4" />
                  </div>
                  <div>
                    <h3 className="font-semibold text-slate-900 dark:text-slate-100">Hostel Payment Details</h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 capitalize">
                      {allocation?.hostels?.name || 'Hostel'} &bull; Room {allocation?.rooms?.room_number || '—'}
                    </p>
                  </div>
                </div>
              </div>

              {paymentMethods.length === 0 ? (
                <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/60 text-amber-800 dark:text-amber-300 text-sm flex items-start gap-3">
                  <AlertCircle size={18} className="shrink-0 mt-0.5" />
                  <p>Owner has not set payment methods yet. Please contact your hostel owner for payment instructions.</p>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {paymentMethods.map((method: any) => (
                    <div key={method.id} className="p-4 bg-slate-50 dark:bg-white/[0.03] rounded-xl border border-slate-100 dark:border-white/5">
                      <div className="flex items-center justify-between mb-3">
                        <div className="flex items-center gap-2">
                          <span className="h-8 w-8 flex items-center justify-center rounded-lg bg-teal-100 dark:bg-teal-950/60 text-teal-700 dark:text-teal-300 font-bold text-xs uppercase">
                            {method.payment_type === 'qr_code' ? 'QR' : method.payment_type}
                          </span>
                          <span className="font-semibold text-slate-900 dark:text-slate-100 text-sm">
                            {method.payment_type === 'upi' && 'UPI Payment'}
                            {method.payment_type === 'bank' && 'Bank Transfer'}
                            {method.payment_type === 'qr_code' && 'Scan QR'}
                          </span>
                        </div>
                        {method.is_primary && (
                          <span className="bg-teal-100 dark:bg-teal-950/60 text-teal-700 dark:text-teal-300 text-xs font-bold px-2 py-0.5 rounded-full">Primary</span>
                        )}
                      </div>

                      {method.payment_type === 'upi' && (
                        <div className="flex items-center justify-between p-3 bg-white dark:bg-[#0a1820] rounded-lg border border-slate-200 dark:border-white/10">
                          <div className="min-w-0 pr-2">
                            <p className="text-xs text-slate-500 dark:text-slate-400 mb-0.5">UPI ID</p>
                            <p className="font-mono font-semibold text-slate-900 dark:text-slate-100 text-sm truncate">{method.upi_id}</p>
                          </div>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              navigator.clipboard.writeText(method.upi_id || '');
                              toast.success('UPI ID copied');
                            }}
                            className="rounded-lg dark:border-white/10 dark:hover:bg-white/5 shrink-0"
                          >
                            <Copy size={14} />
                          </Button>
                        </div>
                      )}

                      {method.payment_type === 'bank' && (
                        <div className="space-y-2 p-3 bg-white dark:bg-[#0a1820] rounded-lg border border-slate-200 dark:border-white/10 text-xs">
                          <div>
                            <p className="text-slate-500 dark:text-slate-400">Account Holder</p>
                            <p className="font-semibold text-slate-900 dark:text-slate-100">{method.account_holder_name}</p>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-slate-500 dark:text-slate-400">Account Number</p>
                              <p className="font-mono font-semibold text-slate-900 dark:text-slate-100 truncate">{method.bank_account}</p>
                            </div>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                navigator.clipboard.writeText(method.bank_account || '');
                                toast.success('Account number copied');
                              }}
                              className="rounded-lg dark:border-white/10 dark:hover:bg-white/5 shrink-0"
                            >
                              <Copy size={14} />
                            </Button>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <div>
                              <p className="text-slate-500 dark:text-slate-400">IFSC Code</p>
                              <p className="font-mono font-semibold text-slate-900 dark:text-slate-100 uppercase">{method.ifsc_code}</p>
                            </div>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                navigator.clipboard.writeText(method.ifsc_code || '');
                                toast.success('IFSC code copied');
                              }}
                              className="rounded-lg dark:border-white/10 dark:hover:bg-white/5 shrink-0"
                            >
                              <Copy size={14} />
                            </Button>
                          </div>
                        </div>
                      )}

                      {method.payment_type === 'qr_code' && method.qr_code_url && (
                        <div className="flex items-center gap-4 p-3 bg-white dark:bg-[#0a1820] rounded-lg border border-slate-200 dark:border-white/10">
                          <div className="h-20 w-20 rounded-lg overflow-hidden border border-slate-200 dark:border-white/10 shrink-0">
                            <img src={method.qr_code_url} alt="QR Code" className="h-full w-full object-contain" />
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="font-semibold text-slate-900 dark:text-slate-100 text-sm mb-0.5">Scan to Pay</p>
                            <p className="text-xs text-slate-500 dark:text-slate-400">Use any UPI app to scan this QR code</p>
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          {/* Rent & Fee Schedule */}
          <Card className="border border-slate-200/90 dark:border-[#1a3d52] bg-white dark:bg-[#0e222e] shadow-sm">
            <CardContent className="p-6">
              <div className="flex items-center gap-2.5 mb-4">
                <div className="h-8 w-8 rounded-xl bg-teal-50 text-teal-700 border border-teal-200/60 dark:bg-teal-500/10 dark:text-teal-400 dark:border-teal-500/20 flex items-center justify-center shrink-0">
                  <CreditCard className="h-4 w-4" />
                </div>
                <h3 className="font-semibold text-slate-900 dark:text-slate-100">Rent &amp; Fee Schedule</h3>
              </div>

              {feesData.fees.length === 0 ? (
                <div className="text-center py-12">
                  <Info className="h-12 w-12 text-slate-300 dark:text-slate-600 mx-auto mb-3" />
                  <p className="text-slate-500 dark:text-slate-400">No billing schedule generated yet</p>
                </div>
              ) : (
                <div className="space-y-3">
                  {feesData.fees.map((fee: any) => {
                    const daysBadge = getDaysRemainingBadge(fee);
                    const feeMeta = getFeeDisplayMeta(fee);
                    const dueDateObj = parseLocalDateOnly(fee.due_date) || new Date(fee.due_date);
                    const dueDateText = dueDateObj.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
                    return (
                      <div key={fee.id} className="p-4 bg-slate-50 dark:bg-white/[0.03] rounded-xl border border-slate-100 dark:border-white/5">
                        <div className="flex items-center justify-between gap-2 mb-3">
                          <div className="flex items-center gap-3 min-w-0">
                            <div className="h-10 w-10 rounded-xl bg-teal-50 text-teal-700 border border-teal-200/60 dark:bg-teal-500/10 dark:text-teal-400 dark:border-teal-500/20 flex items-center justify-center shrink-0">
                              <Calendar className="h-5 w-5" />
                            </div>
                            <div className="min-w-0">
                              <p className="font-semibold text-slate-900 dark:text-slate-100 truncate">{formatBillingMonth(fee.month_year, fee.due_date)}</p>
                              <p className="text-xs text-slate-500 dark:text-slate-400">Due: {dueDateText}</p>
                            </div>
                          </div>
                          <div className="text-right shrink-0">
                            {(() => {
                              const effectiveStatus = fee.payment_status || fee.status;
                              const remainingDue = Number(fee.balance_due ?? fee.amount ?? 0);
                              return (
                                <>
                                  <p className="font-bold text-slate-900 dark:text-slate-100">
                                    ₹{(effectiveStatus === 'paid' ? Number(fee.amount) : remainingDue).toLocaleString('en-IN')}
                                  </p>
                                  {effectiveStatus === 'partially_paid' && (
                                    <p className="text-[10px] text-amber-700 dark:text-amber-300">
                                      Paid ₹{Number(fee.total_paid_for_fee || 0).toLocaleString('en-IN')} of ₹{Number(fee.amount).toLocaleString('en-IN')}
                                    </p>
                                  )}
                                  <span className={cn("text-xs font-semibold px-2.5 py-0.5 rounded-full inline-block mt-0.5", feeMeta.badgeClass)}>
                                    {feeMeta.label}
                                  </span>
                                </>
                              );
                            })()}
                          </div>
                        </div>

                        {/* Breakdown: Room Rent + Electricity */}
                        <div className="grid grid-cols-3 gap-2 my-2.5 p-2.5 rounded-lg bg-slate-100/70 dark:bg-white/[0.03] border border-slate-200/60 dark:border-white/5 text-xs">
                          <div>
                            <span className="text-slate-500 dark:text-slate-400 block text-[11px]">Room Rent</span>
                            <span className="font-semibold text-slate-800 dark:text-slate-200">
                              ₹{Number(fee.rent_amount ?? fee.amount).toLocaleString('en-IN')}
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-500 dark:text-slate-400 block text-[11px] flex items-center gap-1">
                              <Zap className="h-3 w-3 text-amber-500" /> Electricity (Separate)
                            </span>
                            <span className="font-semibold text-slate-800 dark:text-slate-200">
                              {(fee.electricity_amount || 0) > 0 ? (
                                <Link href="/student/electricity" className="text-teal-600 dark:text-teal-400 hover:underline">
                                  ₹{Number(fee.electricity_amount).toFixed(2)}
                                </Link>
                              ) : (
                                <span className="text-slate-600 dark:text-slate-400 font-medium">₹0.00 / In cycle</span>
                              )}
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-500 dark:text-slate-400 block text-[11px]">Remaining Due</span>
                            <span className="font-bold text-slate-900 dark:text-slate-100">
                              ₹{(fee.payment_status === 'paid' ? 0 : Number(fee.balance_due ?? fee.amount)).toLocaleString('en-IN')}
                            </span>
                          </div>
                        </div>
                        <div className="flex items-center justify-between pt-3 border-t border-slate-200/80 dark:border-[#1a3d52]">
                          {(() => {
                            const effectiveStatus = fee.payment_status || fee.status;
                            const remainingDue = Number(fee.balance_due ?? fee.amount ?? 0);
                            const feeYoupi = youpiState.ordersByFeeId[fee.id] || null;
                            const feeGwStatus = feeYoupi?.gatewayStatus || null;
                            const hasLateUtrHold = Boolean(
                              feeYoupi &&
                                feeGwStatus === 'EXPIRED' &&
                                feeYoupi.smsCrossVerification &&
                                feeYoupi.smsCrossVerification.status !== 'NOT_SUBMITTED'
                            );
                            const hasFeeYoupiHold =
                              fee.has_pending_gateway_order ||
                              Boolean(feeYoupi && (feeYoupi.isUncertain || feeYoupi.reservationHeld)) ||
                              hasLateUtrHold;
                            return (
                              <>
                                <div className="text-xs text-slate-500 dark:text-slate-400">
                                  {effectiveStatus === 'paid' ? (
                                    <span>
                                      Paid on {(fee.paid_date ? new Date(fee.paid_date) : new Date(fee.created_at || Date.now())).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })} via {fee.payment_method || 'Manual'}
                                      {feeYoupi?.utr ? ` (UTR: ${feeYoupi.utr})` : ''}
                                    </span>
                                  ) : hasFeeYoupiHold ? (
                                    <span
                                      className={cn(
                                        'font-medium',
                                        feeYoupi?.smsCrossVerification?.status === 'SMS_MATCHED'
                                          ? 'text-emerald-700 dark:text-emerald-300'
                                          : 'text-amber-700 dark:text-amber-300'
                                      )}
                                    >
                                      {feeYoupi?.smsCrossVerification?.status === 'SMS_MATCHED'
                                        ? 'Bank SMS Matched — Final payment confirmation pending'
                                        : feeYoupi?.smsCrossVerification?.status === 'WAITING_FOR_SMS' &&
                                          feeGwStatus === 'EXPIRED'
                                        ? 'Late UTR submitted — waiting for bank SMS verification'
                                        : feeYoupi?.smsCrossVerification?.status === 'UTR_MISMATCH'
                                        ? 'Transaction reference mismatch — under review'
                                        : feeGwStatus === 'OBSERVED_SUCCESS'
                                        ? 'Payment observed — awaiting final bank confirmation'
                                        : feeGwStatus === 'MANUAL_REVIEW'
                                        ? 'Payment held for manual verification review'
                                        : feeGwStatus === 'REFUND_PENDING'
                                        ? 'Refund in progress'
                                        : 'Online payment session awaiting reconciliation'}
                                    </span>
                                  ) : feeGwStatus === 'REFUNDED' ? (
                                    <span className="text-purple-700 dark:text-purple-300 font-medium">
                                      Online payment refunded ({feeYoupi?.merchantOrderId})
                                    </span>
                                  ) : effectiveStatus === 'pending_verification' ? (
                                    <span className="text-blue-600 dark:text-blue-400 font-medium">Awaiting Owner Approval</span>
                                  ) : effectiveStatus === 'cancelled' ? (
                                    <span className="text-slate-400 font-medium">Invoice cancelled</span>
                                  ) : (
                                    <span className={cn("font-medium", feeMeta.category === 'overdue' ? 'text-rose-600 dark:text-rose-400' : 'text-slate-600 dark:text-slate-300')}>
                                      {daysBadge.text}
                                      {feeGwStatus && ['FAILED', 'EXPIRED', 'CANCELLED'].includes(feeGwStatus)
                                        ? ` · Last UPI attempt: ${feeGwStatus}`
                                        : ''}
                                      {(youpiAttemptsByFeeId[fee.id]?.length || 0) > 1
                                        ? ` (${youpiAttemptsByFeeId[fee.id].length} attempts)`
                                        : ''}
                                    </span>
                                  )}
                                </div>
                                <div className="flex items-center gap-2 flex-wrap justify-end">
                                  {effectiveStatus === 'paid' && (
                                    <span className="text-green-600 dark:text-green-400 font-bold text-xs flex items-center gap-1">
                                      <CheckCircle2 size={14} /> Verified
                                    </span>
                                  )}
                                  {hasFeeYoupiHold ? (
                                    <>
                                      {feeYoupi?.smsCrossVerification?.status === 'SMS_MATCHED' ? (
                                        <span className="text-emerald-700 dark:text-emerald-300 font-semibold text-xs flex items-center gap-1">
                                          <CheckCircle2 size={14} /> SMS Matched
                                        </span>
                                      ) : (
                                        <span className="text-amber-700 dark:text-amber-300 font-medium text-xs flex items-center gap-1">
                                          <Clock size={14} /> {feeGwStatus || 'Gateway Pending'}
                                        </span>
                                      )}
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        onClick={() => openYoupiCheckout(fee)}
                                        className="text-xs font-semibold h-7"
                                      >
                                        View Status
                                      </Button>
                                    </>
                                  ) : effectiveStatus === 'pending_verification' ? (
                                    <span className="text-blue-600 dark:text-blue-400 font-medium text-xs flex items-center gap-1">
                                      <Clock size={14} /> In Review
                                    </span>
                                  ) : ['pending', 'overdue', 'partially_paid'].includes(effectiveStatus || '') && remainingDue > 0 ? (
                                    <>
                                      <StudentYoupiPayAction
                                        fee={fee}
                                        existingOrder={feeYoupi}
                                        availability={youpiState}
                                        variant="row"
                                        onOpenCheckout={() => openYoupiCheckout(fee)}
                                        onRetryAvailability={retryYoupiAvailability}
                                      />
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        onClick={() => openPaymentModal(fee)}
                                        className="text-xs font-semibold text-teal-700 dark:text-teal-400 border-teal-300 dark:border-teal-700 hover:bg-teal-50 dark:hover:bg-teal-950/40 h-7"
                                      >
                                        Submit Proof
                                      </Button>
                                    </>
                                  ) : null}
                                </div>
                              </>
                            );
                          })()}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {/* Payment Proof Submission Modal */}
      <Dialog open={isPaymentModalOpen} onOpenChange={setIsPaymentModalOpen}>
        <DialogContent className="sm:max-w-[540px] max-h-[90vh] overflow-y-auto bg-white dark:bg-[#0e222e] rounded-2xl p-6 border border-slate-200 dark:border-[#1a3d52] shadow-xl">
          <DialogHeader>
            <DialogTitle className="text-xl font-bold tracking-tight text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <CreditCard className="h-5 w-5 text-teal-600 dark:text-teal-400" />
              Submit Payment Proof
            </DialogTitle>
            <DialogDescription className="text-slate-500 dark:text-slate-400 text-xs">
              Record your offline payment details and receipt for hostel owner verification.
            </DialogDescription>
          </DialogHeader>

          {selectedFeeForPayment && (
            <form onSubmit={handleSubmitPaymentProof} className="space-y-4 pt-2">
              {/* Fee summary card with Rent & Electricity breakdown */}
              <div className="p-3.5 bg-slate-50 dark:bg-white/[0.03] rounded-xl border border-slate-200 dark:border-white/10 space-y-2">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">Billing Period</p>
                    <p className="font-semibold text-slate-900 dark:text-slate-100 text-sm">
                      {formatBillingMonth(selectedFeeForPayment.month_year, selectedFeeForPayment.due_date)}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">Remaining Amount Due</p>
                    <p className="font-bold text-teal-700 dark:text-teal-400 text-base">
                      ₹{Number(selectedFeeForPayment.balance_due ?? selectedFeeForPayment.amount).toLocaleString('en-IN')}
                    </p>
                  </div>
                </div>
                <div className="pt-2 border-t border-slate-200/80 dark:border-white/10 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-300">
                  <span>
                    Hostel Rent Payable: ₹{Number(selectedFeeForPayment.rent_amount ?? selectedFeeForPayment.amount).toLocaleString('en-IN')}
                    {Number(selectedFeeForPayment.total_paid_for_fee || 0) > 0 && (
                      <> (Paid: ₹{Number(selectedFeeForPayment.total_paid_for_fee).toLocaleString('en-IN')})</>
                    )}
                  </span>
                  <span>Separate Electricity Ledger: ₹{Number(selectedFeeForPayment.electricity_amount || 0).toFixed(2)}</span>
                </div>
              </div>

              {/* Payment Mode Selector */}
              <div className="space-y-1.5">
                <Label className="text-xs font-semibold text-slate-700">Payment Mode</Label>
                <div className="grid grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() => setPaymentMode('upi')}
                    className={cn(
                      "p-2.5 rounded-xl border text-center transition-all text-xs font-semibold flex flex-col items-center gap-1",
                      paymentMode === 'upi'
                        ? "border-teal-600 bg-teal-50/50 text-teal-800 ring-1 ring-teal-600"
                        : "border-slate-200 hover:border-slate-300 text-slate-700 bg-white"
                    )}
                  >
                    <CreditCard size={16} className={paymentMode === 'upi' ? "text-teal-600" : "text-slate-500"} />
                    <span>UPI / QR</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setPaymentMode('bank')}
                    className={cn(
                      "p-2.5 rounded-xl border text-center transition-all text-xs font-semibold flex flex-col items-center gap-1",
                      paymentMode === 'bank'
                        ? "border-teal-600 bg-teal-50/50 text-teal-800 ring-1 ring-teal-600"
                        : "border-slate-200 hover:border-slate-300 text-slate-700 bg-white"
                    )}
                  >
                    <Building2 size={16} className={paymentMode === 'bank' ? "text-teal-600" : "text-slate-500"} />
                    <span>Bank Transfer</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setPaymentMode('cash')}
                    className={cn(
                      "p-2.5 rounded-xl border text-center transition-all text-xs font-semibold flex flex-col items-center gap-1",
                      paymentMode === 'cash'
                        ? "border-teal-600 bg-teal-50/50 text-teal-800 ring-1 ring-teal-600"
                        : "border-slate-200 hover:border-slate-300 text-slate-700 bg-white"
                    )}
                  >
                    <IndianRupee size={16} className={paymentMode === 'cash' ? "text-teal-600" : "text-slate-500"} />
                    <span>Cash</span>
                  </button>
                </div>
              </div>

              {/* Reference / UTR Number */}
              {/* Inline Verified Owner Payment Details (Accessible without closing modal) */}
              {paymentMode !== 'cash' && (
                <div className="space-y-2 p-3.5 rounded-xl bg-teal-50/70 dark:bg-teal-950/30 border border-teal-200/80 dark:border-teal-800/70">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-teal-900 dark:text-teal-200 uppercase tracking-wider">
                      Pay To <span className="capitalize">{allocation?.hostels?.name || 'Hostel'}</span>
                    </span>
                    <span className="text-[11px] font-medium text-teal-700 dark:text-teal-300">
                      {paymentMode === 'upi' ? 'UPI / QR Details' : 'Bank Account Details'}
                    </span>
                  </div>

                  {(() => {
                    const matching = paymentMethods.filter((m: any) =>
                      paymentMode === 'upi' ? m.payment_type === 'upi' || m.payment_type === 'qr_code' : m.payment_type === 'bank'
                    );
                    const methodsToShow = matching.length > 0 ? matching : paymentMethods;

                    if (methodsToShow.length === 0) {
                      return (
                        <p className="text-xs text-amber-800 dark:text-amber-300">
                          No owner payment details are configured online yet. Please confirm payment details directly with your hostel owner before submitting.
                        </p>
                      );
                    }

                    return (
                      <div className="space-y-2">
                        {matching.length === 0 && (
                          <p className="text-[11px] text-amber-700 dark:text-amber-300">
                            No {paymentMode === 'upi' ? 'UPI/QR' : 'bank'} account listed; showing available hostel payment details:
                          </p>
                        )}
                        {methodsToShow.map((method: any) => (
                          <div key={method.id} className="p-2.5 rounded-lg bg-white dark:bg-[#0a1820] border border-teal-100 dark:border-[#1a3d52] text-xs space-y-1.5">
                            {method.payment_type === 'upi' && (
                              <div className="flex items-center justify-between gap-2">
                                <div className="min-w-0">
                                  <span className="text-[11px] text-slate-500 dark:text-slate-400 block">UPI ID {method.is_primary ? '• Primary' : ''}</span>
                                  <span className="font-mono font-bold text-slate-900 dark:text-slate-100 break-all">{method.upi_id}</span>
                                </div>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  onClick={() => {
                                    navigator.clipboard.writeText(method.upi_id || '');
                                    toast.success('UPI ID copied');
                                  }}
                                  className="h-7 px-2.5 text-[11px] font-semibold shrink-0"
                                >
                                  <Copy size={12} className="mr-1" /> Copy
                                </Button>
                              </div>
                            )}

                            {method.payment_type === 'bank' && (
                              <div className="space-y-1.5">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-slate-500 dark:text-slate-400">Account Holder</span>
                                  <span className="font-semibold text-slate-900 dark:text-slate-100">{method.account_holder_name}</span>
                                </div>
                                <div className="flex items-center justify-between gap-2">
                                  <div className="min-w-0">
                                    <span className="text-slate-500 dark:text-slate-400 mr-1.5">A/C:</span>
                                    <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">{method.bank_account}</span>
                                  </div>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={() => {
                                      navigator.clipboard.writeText(method.bank_account || '');
                                      toast.success('Account number copied');
                                    }}
                                    className="h-6 px-2 text-[11px] shrink-0"
                                  >
                                    <Copy size={11} className="mr-1" /> Copy
                                  </Button>
                                </div>
                                <div className="flex items-center justify-between gap-2">
                                  <div>
                                    <span className="text-slate-500 dark:text-slate-400 mr-1.5">IFSC:</span>
                                    <span className="font-mono font-semibold text-slate-900 dark:text-slate-100 uppercase">{method.ifsc_code}</span>
                                  </div>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={() => {
                                      navigator.clipboard.writeText(method.ifsc_code || '');
                                      toast.success('IFSC code copied');
                                    }}
                                    className="h-6 px-2 text-[11px] shrink-0"
                                  >
                                    <Copy size={11} className="mr-1" /> Copy
                                  </Button>
                                </div>
                              </div>
                            )}

                            {method.payment_type === 'qr_code' && method.qr_code_url && (
                              <div className="flex items-center gap-3">
                                <img
                                  src={method.qr_code_url}
                                  alt="Hostel UPI QR Code"
                                  className="h-16 w-16 rounded-lg border border-slate-200 dark:border-white/10 object-contain bg-white shrink-0"
                                />
                                <div className="min-w-0">
                                  <p className="font-semibold text-slate-900 dark:text-slate-100">Scan QR to Pay</p>
                                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                                    Scan using any UPI app, then enter the 12-digit UTR below.
                                  </p>
                                </div>
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    );
                  })()}
                </div>
              )}

              {/* Reference / UTR Number */}
              <div className="space-y-1.5">
                <Label htmlFor="ref-input" className="text-xs font-semibold text-slate-700">
                  {paymentMode === 'upi' && 'UPI Reference ID / Transaction UTR *'}
                  {paymentMode === 'bank' && 'Bank IMPS / NEFT UTR Number *'}
                  {paymentMode === 'cash' && 'Receipt Note / Reference (Optional)'}
                </Label>
                <Input
                  id="ref-input"
                  value={referenceNumber}
                  onChange={(e) => setReferenceNumber(e.target.value)}
                  placeholder={
                    paymentMode === 'upi'
                      ? 'e.g. 12-digit UPI reference ID (e.g. 428172910291)'
                      : paymentMode === 'bank'
                      ? 'e.g. UTR / Transaction reference number'
                      : 'e.g. Handed cash to warden / receipt #123'
                  }
                  required={paymentMode !== 'cash'}
                  className="text-xs"
                />
                <p className="text-[11px] text-slate-400">
                  {paymentMode === 'upi' && 'Found in your UPI app receipt details (PhonePe, GPay, Paytm).'}
                  {paymentMode === 'bank' && 'Found on your net banking debit confirmation.'}
                  {paymentMode === 'cash' && 'Optional note describing who you handed the cash to.'}
                </p>
              </div>

              {/* Receipt File Upload */}
              <div className="space-y-1.5">
                <Label className="text-xs font-semibold text-slate-700">
                  Payment Receipt / Screenshot {paymentMode === 'cash' ? '(Optional)' : '(Recommended)'}
                </Label>
                <div className="border border-dashed border-slate-300 rounded-xl p-3 text-center hover:border-teal-400 transition-colors bg-slate-50/50">
                  {receiptFile ? (
                    <div className="flex items-center justify-between bg-white p-2.5 rounded-lg border border-slate-200">
                      <div className="flex items-center gap-2 overflow-hidden text-left">
                        <FileText className="h-5 w-5 text-teal-600 shrink-0" />
                        <div className="truncate">
                          <p className="text-xs font-semibold text-slate-800 truncate">{receiptFile.name}</p>
                          <p className="text-[10px] text-slate-400">{(receiptFile.size / 1024).toFixed(1)} KB</p>
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setReceiptFile(null)}
                        className="h-7 w-7 p-0 text-slate-400 hover:text-rose-600"
                      >
                        <X size={14} />
                      </Button>
                    </div>
                  ) : (
                    <label className="cursor-pointer block py-2">
                      <input
                        type="file"
                        accept=".jpg,.jpeg,.png,.webp,.pdf,image/jpeg,image/png,image/webp,application/pdf"
                        className="hidden"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (file) {
                            if (file.size > 5 * 1024 * 1024) {
                              toast.error('File size must be 5MB or less');
                              return;
                            }
                            setReceiptFile(file);
                          }
                        }}
                      />
                      <Upload className="h-6 w-6 text-slate-400 mx-auto mb-1" />
                      <p className="text-xs font-semibold text-slate-700">Upload screenshot or PDF receipt</p>
                      <p className="text-[10px] text-slate-400">JPG, PNG, WEBP, or PDF up to 5MB</p>
                    </label>
                  )}
                </div>
              </div>

              {/* Additional Notes */}
              <div className="space-y-1.5">
                <Label htmlFor="notes-input" className="text-xs font-semibold text-slate-700">
                  Notes for Owner (Optional)
                </Label>
                <Textarea
                  id="notes-input"
                  value={paymentNotes}
                  onChange={(e) => setPaymentNotes(e.target.value)}
                  placeholder="e.g. Paid from HDFC account ending in 4102..."
                  rows={2}
                  className="text-xs resize-none"
                />
              </div>

              <DialogFooter className="pt-2 flex sm:justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setIsPaymentModalOpen(false)}
                  disabled={isSubmittingPayment}
                  className="text-xs"
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={isSubmittingPayment}
                  className="bg-teal-600 hover:bg-teal-700 text-white font-semibold text-xs flex items-center gap-1.5"
                >
                  {isSubmittingPayment && <Loader2 size={14} className="animate-spin" />}
                  {isSubmittingPayment ? 'Submitting...' : 'Submit Payment Proof'}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Stage 3.2: Online YouPI-PG UPI Checkout & Verification Recovery Modal */}
      <StudentYoupiCheckoutDialog
        open={isYoupiDialogOpen}
        onOpenChange={setIsYoupiDialogOpen}
        fee={activeYoupiFee}
        hostelName={
          allocation?.hostels?.name ||
          (activeYoupiFee ? youpiState.ordersByFeeId[activeYoupiFee.id]?.hostelName : null) ||
          null
        }
        existingOrder={
          activeYoupiFee ? youpiState.ordersByFeeId[activeYoupiFee.id] ?? null : null
        }
        hostelReady={youpiState.hostelReady}
        gatewayEnabled={Boolean(youpiState.gatewayEnabled && youpiState.youpiConfigured)}
        onPaymentStateChanged={refreshYoupiBillingInBackground}
      />
    </div>
  );
}
