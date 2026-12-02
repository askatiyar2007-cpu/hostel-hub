'use client';

import React, { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { 
  ArrowLeft, 
  FileText, 
  Users, 
  Gauge, 
  AlertCircle,
  ReceiptIndianRupee,
  Calendar,
  Info,
  History,
  UserCheck
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import Link from 'next/link';

interface SegmentOccupant {
  student_id: string;
  student_name: string;
  student_email: string | null;
  allocation_id?: string;
  charge_amount_paise?: number | null;
  fee_id?: string | null;
  fee_status?: string | null;
  fee_due_date?: string | null;
}

interface BillingSegment {
  id: string;
  start_date: string;
  end_date: string | null;
  billing_month: string;
  created_at?: string;
  closed_at?: string | null;
  start_reading_id: string | null;
  end_reading_id: string | null;
  meter_id: string | null;
  start_reading_value: number | null;
  start_reading_timestamp: string | null;
  start_reading_reason: string | null;
  end_reading_value: number | null;
  end_reading_timestamp: string | null;
  end_reading_reason: string | null;
  consumption_units: number | null;
  rate_per_unit: number;
  total_cost_paise: number | null;
  occupant_count: number;
  segment_type: 'occupied' | 'empty';
  occupants: SegmentOccupant[];
  is_current_month?: boolean;
}

interface StudentCharge {
  student_id: string;
  student_name: string;
  allocation_id?: string | null;
  billing_month?: string | null;
  charge_amount_paise: number;
  segment_id: string;
}

interface AllocationHistorySummary {
  allocation_id: string;
  student_id: string;
  student_name: string;
  student_email: string | null;
  room_id: string;
  booking_type?: string | null;
  start_date: string | null;
  end_date: string | null;
  active: boolean;
  status: string;
}

interface RoomBillingDetails {
  room_id: string;
  room_number: string;
  hostel_id?: string;
  hostel_name?: string;
  billing_month: string;
  requested_allocation_id?: string | null;
  selected_allocation?: AllocationHistorySummary | null;
  allocations_history?: AllocationHistorySummary[];
  meter_id: string | null;
  meter_number?: string | null;
  meter_status?: string | null;
  status?: string;
  status_label?: string;
  status_explanation?: string;
  initial_reading?: {
    id: string;
    value: number;
    timestamp: string;
    reason: string;
  } | null;
  latest_reading?: {
    id: string;
    value: number;
    timestamp: string;
    reason: string;
  } | null;
  all_readings?: {
    id: string;
    meter_id?: string | null;
    value: number;
    timestamp: string;
    reason: string;
    notes?: string | null;
  }[];
  current_occupants?: {
    student_id: string;
    student_name: string;
    student_email: string | null;
    allocation_id?: string;
    booking_type?: string;
    start_date: string;
  }[];
  tariff_rate_rupees?: number | null;
  segments: BillingSegment[];
  student_charges: StudentCharge[];
  total_consumption: number;
  total_cost_paise: number;
  closed_segments_count?: number;
  open_segments_count?: number;
  is_cycle_in_progress?: boolean;
}

function getRolling12MonthMin(anchorMonth: string): string {
  const parts = anchorMonth.split('-').map(Number);
  if (parts.length !== 2 || Number.isNaN(parts[0]) || Number.isNaN(parts[1])) {
    return '0000-00';
  }
  const start = new Date(Date.UTC(parts[0], parts[1] - 1 - 11, 1));
  return `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, '0')}`;
}

export default function RoomBillingDetailsPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const roomId = searchParams.get('room_id');
  const month = searchParams.get('month');
  const allocationIdParam = searchParams.get('allocation_id');
  
  const [loading, setLoading] = useState(true);
  const [details, setDetails] = useState<RoomBillingDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showFullRoomHistory, setShowFullRoomHistory] = useState<boolean>(false);

  useEffect(() => {
    setShowFullRoomHistory(false);
  }, [allocationIdParam, roomId, month]);

  useEffect(() => {
    if (!roomId || !month) {
      setError('Missing required parameters: room_id and month');
      setLoading(false);
      return;
    }

    const fetchDetails = async () => {
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams({
          room_id: roomId,
          billing_month: month
        });
        if (allocationIdParam) {
          params.set('allocation_id', allocationIdParam);
        }

        const response = await fetch(`/api/billing/room-details?${params.toString()}`);
        if (!response.ok) throw new Error('Failed to fetch billing details');
        
        const data = await response.json();
        setDetails(data);
      } catch (err: unknown) {
        console.error('Error fetching billing details:', err);
        setError(err instanceof Error ? err.message : 'Failed to load billing details');
      } finally {
        setLoading(false);
      }
    };

    fetchDetails();
  }, [roomId, month, allocationIdParam]);

  const formatCurrency = (paise?: number | null) => {
    if (paise == null) return '₹0.00';
    return `₹${(paise / 100).toFixed(2)}`;
  };

  const formatDate = (dateStr?: string | null) => {
    if (!dateStr) return '—';
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    return d.toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric'
    });
  };

  const formatDateTime = (dateStr?: string | null) => {
    if (!dateStr) return '—';
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    const datePart = d.toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric'
    });
    const timePart = d.toLocaleTimeString('en-IN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    });
    return `${datePart} at ${timePart}`;
  };

  const formatMonth = (monthStr: string) => {
    if (!monthStr) return '';
    const [year, m] = monthStr.split('-');
    const date = new Date(parseInt(year, 10), parseInt(m, 10) - 1, 1);
    return date.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
  };

  const formatReason = (reason?: string | null) => {
    if (!reason) return 'Reading';
    switch (reason) {
      case 'initial': return 'Initial Benchmark';
      case 'month_end': return 'Month End';
      case 'occupancy_change': return 'Occupancy Change';
      case 'meter_reset': return 'Meter Reset';
      case 'manual_override': return 'Manual Benchmark';
      default: return reason.replace(/_/g, ' ');
    }
  };

  if (loading) {
    return (
      <div className="max-w-4xl mx-auto text-center py-20">
        <div className="h-7 w-7 rounded-full border-2 border-teal-600 border-t-transparent animate-spin mx-auto mb-3" />
        <p className="text-xs font-medium text-slate-500">Loading room breakdown...</p>
      </div>
    );
  }

  if (error || !details) {
    return (
      <div className="max-w-4xl mx-auto">
        <Card className="border-red-200 bg-red-50/50">
          <CardContent className="p-5 flex items-start gap-3">
            <AlertCircle className="h-5 w-5 text-red-600 shrink-0 mt-0.5" />
            <div>
              <h3 className="font-bold text-red-900 text-sm">Error Loading Breakdown</h3>
              <p className="text-xs text-red-700 mt-1">{error || 'Failed to load billing details'}</p>
              <Button 
                variant="outline" 
                size="sm"
                className="mt-3 text-xs border-red-200 text-red-800"
                onClick={() => window.location.href = '/owner/electricity/billing'}
              >
                Back to Billing Overview
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  // Segment classification scoped cleanly to the selected billing month
  const allSegments = details.segments || [];
  const openSegments = allSegments.filter(s => !s.end_date);
  const allClosedSegments = allSegments.filter(s => s.end_date !== null);
  const closedSegments = allClosedSegments.filter(s => s.billing_month === details.billing_month);
  const priorClosedSegmentsCount = allClosedSegments.length - closedSegments.length;
  const hasOpenSegment = openSegments.length > 0 || !!details.is_cycle_in_progress;
  const activeSegment = openSegments[0] || null;
  const latestClosedSegment = closedSegments.length > 0 ? closedSegments[0] : null;

  // Rolling 12-month UI display window (strictly display-only; database records remain untouched)
  const allKnownMonths = [
    details.billing_month,
    ...allSegments.map(s => s.billing_month).filter(Boolean),
    ...(details.all_readings || []).map(r => String(r.timestamp || '').substring(0, 7)).filter(Boolean)
  ].filter(m => /^\d{4}-\d{2}$/.test(m));
  const anchorMonth = allKnownMonths.sort().slice(-1)[0] || details.billing_month;
  const min12Month = getRolling12MonthMin(anchorMonth);

  const prior12MonthClosedSegments = allClosedSegments.filter(
    s => s.billing_month !== details.billing_month && s.billing_month >= min12Month && s.billing_month <= anchorMonth
  );
  const olderThan12MonthsClosedCount = allClosedSegments.filter(s => s.billing_month < min12Month).length;

  const priorMonthMap = new Map<string, BillingSegment[]>();
  for (const seg of prior12MonthClosedSegments) {
    const arr = priorMonthMap.get(seg.billing_month) || [];
    arr.push(seg);
    priorMonthMap.set(seg.billing_month, arr);
  }
  const priorMonthGroups = Array.from(priorMonthMap.entries()).sort((a, b) => b[0].localeCompare(a[0]));

  const selectableMonths = Array.from(
    new Set(
      [details.billing_month, ...allKnownMonths].filter(m => m >= min12Month && m <= anchorMonth)
    )
  ).sort((a, b) => b.localeCompare(a));

  // Linked vs Unlinked Meter Readings within rolling 12-month UI display window
  const linkedReadingIds = new Set<string>();
  for (const seg of allSegments) {
    if (seg.start_reading_id) linkedReadingIds.add(seg.start_reading_id);
    if (seg.end_reading_id) linkedReadingIds.add(seg.end_reading_id);
  }
  const allReadingsSorted = [...(details.all_readings || [])].sort((a, b) =>
    String(b.timestamp || '').localeCompare(String(a.timestamp || ''))
  );
  const readingsWithMeta = allReadingsSorted.map((r, idx) => {
    const prev = idx + 1 < allReadingsSorted.length ? allReadingsSorted[idx + 1] : null;
    const delta = prev != null ? Number((r.value - prev.value).toFixed(2)) : null;
    const rMonth = String(r.timestamp || '').substring(0, 7);
    return {
      ...r,
      delta,
      month: rMonth,
      isLinked: linkedReadingIds.has(r.id)
    };
  });
  const visibleReadings = readingsWithMeta.filter(
    r => !r.month || (r.month >= min12Month && r.month <= anchorMonth)
  );
  const olderReadingsCount = readingsWithMeta.length - visibleReadings.length;

  // Allocation-isolated view state when allocation_id query parameter is provided
  const activeAllocationFocusId = !showFullRoomHistory && allocationIdParam ? allocationIdParam : null;
  const focusedAllocation: AllocationHistorySummary | null = (() => {
    if (!allocationIdParam) return null;
    if (details.selected_allocation?.allocation_id === allocationIdParam) {
      return details.selected_allocation;
    }
    const fromHistory = details.allocations_history?.find(a => a.allocation_id === allocationIdParam);
    if (fromHistory) return fromHistory;
    const fromCurrent = details.current_occupants?.find(c => c.allocation_id === allocationIdParam);
    if (fromCurrent) {
      return {
        allocation_id: allocationIdParam,
        student_id: fromCurrent.student_id,
        student_name: fromCurrent.student_name,
        student_email: fromCurrent.student_email,
        room_id: details.room_id,
        booking_type: fromCurrent.booking_type || null,
        start_date: fromCurrent.start_date || null,
        end_date: null,
        active: true,
        status: 'active'
      };
    }
    for (const seg of allSegments) {
      const occ = seg.occupants?.find(o => o.allocation_id === allocationIdParam);
      if (occ) {
        const isCurrent = Boolean(details.current_occupants?.some(c => c.allocation_id === allocationIdParam));
        return {
          allocation_id: allocationIdParam,
          student_id: occ.student_id,
          student_name: occ.student_name,
          student_email: occ.student_email,
          room_id: details.room_id,
          booking_type: null,
          start_date: seg.start_date ? String(seg.start_date).split('T')[0] : null,
          end_date: seg.end_date ? String(seg.end_date).split('T')[0] : null,
          active: isCurrent,
          status: isCurrent ? 'active' : 'checked_out'
        };
      }
    }
    return null;
  })();

  const allocationClosedSegments = activeAllocationFocusId
    ? allClosedSegments.filter(seg =>
        seg.occupants?.some(occ => occ.allocation_id === activeAllocationFocusId)
      )
    : [];
  const allocationSelectedMonthSegments = allocationClosedSegments.filter(
    seg => seg.billing_month === details.billing_month
  );
  const allocationIn12MonthSegments = allocationClosedSegments.filter(
    seg => seg.billing_month >= min12Month && seg.billing_month <= anchorMonth
  );
  const isFocusInActiveCycle = Boolean(
    activeAllocationFocusId &&
    focusedAllocation?.active !== false &&
    activeSegment?.occupants?.some(occ => occ.allocation_id === activeAllocationFocusId) &&
    (!activeSegment?.billing_month || activeSegment.billing_month <= details.billing_month)
  );
  const sumAllocationSharePaise = (segs: BillingSegment[], allocId: string) =>
    segs.reduce((sum, seg) => {
      const occ = seg.occupants?.find(o => o.allocation_id === allocId);
      if (!occ) return sum;
      const occupantCount = seg.occupants?.length || seg.occupant_count || 1;
      const costPaise = seg.total_cost_paise ?? 0;
      const share = occ.charge_amount_paise != null ? occ.charge_amount_paise : Math.round(costPaise / Math.max(1, occupantCount));
      return sum + share;
    }, 0);
  const sumAllocationUnits = (segs: BillingSegment[], allocId: string) =>
    Number(
      segs
        .reduce((sum, seg) => {
          const hasAlloc = seg.occupants?.some(o => o.allocation_id === allocId);
          if (!hasAlloc) return sum;
          const occupantCount = Math.max(1, seg.occupants?.length || seg.occupant_count || 1);
          return sum + (seg.consumption_units ?? 0) / occupantCount;
        }, 0)
        .toFixed(2)
    );
  const allocationMonthSharePaise = activeAllocationFocusId
    ? sumAllocationSharePaise(allocationSelectedMonthSegments, activeAllocationFocusId)
    : 0;
  const allocationMonthUnits = activeAllocationFocusId
    ? sumAllocationUnits(allocationSelectedMonthSegments, activeAllocationFocusId)
    : 0;
  const allocationLifetimeSharePaise = activeAllocationFocusId
    ? sumAllocationSharePaise(allocationIn12MonthSegments, activeAllocationFocusId)
    : 0;
  const allocationLifetimeUnits = activeAllocationFocusId
    ? sumAllocationUnits(allocationIn12MonthSegments, activeAllocationFocusId)
    : 0;
  const allocationSelectedOcc = activeAllocationFocusId
    ? allocationSelectedMonthSegments[0]?.occupants?.find(o => o.allocation_id === activeAllocationFocusId) ??
      allocationIn12MonthSegments[0]?.occupants?.find(o => o.allocation_id === activeAllocationFocusId) ??
      null
    : null;
  const allocationPaymentStatus =
    allocationIn12MonthSegments.length > 0
      ? (allocationSelectedOcc?.fee_status || 'billed')
      : isFocusInActiveCycle
        ? 'cycle_in_progress'
        : 'no_charges';

  // Comparison baseline values (scoped strictly to selected billing_month)
  const startReadingVal = activeSegment 
    ? activeSegment.start_reading_value 
    : (latestClosedSegment?.start_reading_value ?? details.initial_reading?.value ?? null);
  
  const startReadingDate = activeSegment 
    ? (activeSegment.start_reading_timestamp || activeSegment.start_date)
    : ((latestClosedSegment?.start_reading_timestamp || latestClosedSegment?.start_date) ?? details.initial_reading?.timestamp ?? null);

  const endReadingVal = activeSegment ? null : (latestClosedSegment?.end_reading_value ?? null);
  const endReadingDate = activeSegment ? null : ((latestClosedSegment?.end_reading_timestamp || latestClosedSegment?.end_date) ?? null);

  const tariffRate = details.tariff_rate_rupees ?? null;
  const isZeroConsumption = details.status === 'zero_consumption' || (closedSegments.length > 0 && details.total_consumption === 0 && !hasOpenSegment);

  const renderFeeStatusBadge = (feeStatus: string) => {
    if (feeStatus === 'paid') {
      return (
        <Badge className="bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800 text-[10px] py-0">
          Paid
        </Badge>
      );
    }
    if (feeStatus === 'pending_verification') {
      return (
        <Badge className="bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-800 text-[10px] py-0">
          Payment Submitted
        </Badge>
      );
    }
    if (feeStatus === 'overdue') {
      return (
        <Badge className="bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800 text-[10px] py-0">
          Overdue
        </Badge>
      );
    }
    if (feeStatus === 'pending') {
      return (
        <Badge className="bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800 text-[10px] py-0">
          Payment Due
        </Badge>
      );
    }
    return (
      <Badge variant="outline" className="text-slate-600 dark:text-slate-300 border-slate-200 dark:border-[#1a3d52] text-[10px] py-0">
        Billed
      </Badge>
    );
  };

  const renderAllocationSegmentCard = (segment: BillingSegment, segmentNum: number, allocId: string) => {
    const occ = segment.occupants?.find(o => o.allocation_id === allocId);
    const roomUnits = segment.consumption_units != null ? segment.consumption_units : 0;
    const costPaise = segment.total_cost_paise != null ? segment.total_cost_paise : 0;
    const occupantCount = Math.max(1, segment.occupants?.length || segment.occupant_count || 1);
    const allocUnits = Number((roomUnits / occupantCount).toFixed(2));
    const sharePaise = occ?.charge_amount_paise != null ? occ.charge_amount_paise : Math.round(costPaise / occupantCount);
    const feeStatus = occ?.fee_status || 'billed';

    return (
      <div
        key={`alloc-seg:${segment.id}`}
        className="border border-slate-200/90 dark:border-[#1a3d52] rounded-xl p-4 bg-white dark:bg-[#0e222e] space-y-3"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2.5 border-b border-slate-100 dark:border-[#1a3d52]">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="h-6 w-6 rounded-md bg-teal-100 dark:bg-teal-950/60 text-teal-800 dark:text-teal-300 font-bold text-xs flex items-center justify-center font-mono">
                #{segmentNum}
              </span>
              <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                {formatMonth(segment.billing_month)}
              </h2>
              <Badge className="bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800 text-[10px] font-semibold py-0">
                Finalized
              </Badge>
              {renderFeeStatusBadge(feeStatus)}
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
              Interval: <span className="font-medium text-slate-700 dark:text-slate-300">{formatDate(segment.start_date)}</span> to <span className="font-medium text-slate-700 dark:text-slate-300">{formatDate(segment.end_date)}</span>
            </p>
          </div>

          <div className="flex items-center gap-3 self-start sm:self-auto text-right">
            <div>
              <span className="text-[10px] uppercase font-bold text-slate-400 block">Your Consumption</span>
              <span className="text-sm font-bold font-mono text-slate-900 dark:text-white">
                {allocUnits.toFixed(2)} kWh
              </span>
            </div>
            <div className="h-7 w-[1px] bg-slate-200 dark:bg-[#1a3d52]" />
            <div>
              <span className="text-[10px] uppercase font-bold text-slate-400 block">Allocation Share</span>
              <span className="text-sm font-bold font-mono text-emerald-700 dark:text-emerald-400">
                {formatCurrency(sharePaise)}
              </span>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
          <div className="bg-slate-50/70 dark:bg-[#122b3b] p-2.5 rounded-lg border border-slate-200 dark:border-[#1a3d52] space-y-0.5">
            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wide block">
              Start Reading ({formatReason(segment.start_reading_reason)})
            </span>
            <div className="flex items-baseline gap-1">
              <span className="text-sm font-bold font-mono text-slate-800 dark:text-slate-200">
                {segment.start_reading_value != null ? segment.start_reading_value.toFixed(2) : '—'}
              </span>
              <span className="text-[11px] text-slate-500 font-medium">kWh</span>
            </div>
            <p className="text-[10px] text-slate-400">
              {formatDateTime(segment.start_reading_timestamp || segment.start_date)}
            </p>
          </div>

          <div className="bg-slate-50/70 dark:bg-[#122b3b] p-2.5 rounded-lg border border-slate-200 dark:border-[#1a3d52] space-y-0.5">
            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wide block">
              Closing Reading ({formatReason(segment.end_reading_reason)})
            </span>
            <div className="flex items-baseline gap-1">
              <span className="text-sm font-bold font-mono text-slate-800 dark:text-slate-200">
                {segment.end_reading_value != null ? segment.end_reading_value.toFixed(2) : '—'}
              </span>
              <span className="text-[11px] text-slate-500 font-medium">kWh</span>
            </div>
            <p className="text-[10px] text-slate-400">
              {formatDateTime(segment.end_reading_timestamp || segment.end_date)}
            </p>
          </div>

          <div className="bg-slate-50/70 dark:bg-[#122b3b] p-2.5 rounded-lg border border-slate-200 dark:border-[#1a3d52] space-y-0.5 flex flex-col justify-between">
            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wide block">
              Tariff &amp; Split
            </span>
            <div className="font-mono text-xs font-semibold text-slate-800 dark:text-slate-200">
              ₹{Number(segment.rate_per_unit || tariffRate).toFixed(2)}/kWh &bull; {occupantCount} resident{occupantCount > 1 ? 's' : ''}
            </div>
            <p className="text-[10px] text-slate-500 font-mono">
              Room delta: {roomUnits.toFixed(2)} kWh
            </p>
          </div>
        </div>
      </div>
    );
  };

  const renderSegmentCard = (segment: BillingSegment, segmentNum: number, highlightAllocId: string | null = null) => {
    const isEmpty = segment.segment_type === 'empty' || segment.occupant_count === 0;
    const consumption = segment.consumption_units != null ? segment.consumption_units : 0;
    const costPaise = segment.total_cost_paise != null ? segment.total_cost_paise : 0;
    const costRupees = (costPaise / 100).toFixed(2);
    const occupantCount = segment.occupants?.length || segment.occupant_count || 1;
    const baseShareRupees = occupantCount > 0 ? ((costPaise / occupantCount) / 100).toFixed(2) : costRupees;

    return (
      <div 
        key={segment.id} 
        className="border border-slate-200/90 dark:border-[#1a3d52] rounded-xl p-4 bg-slate-50/30 dark:bg-[#122b3b]/30 hover:bg-slate-50/60 dark:hover:bg-[#122b3b]/60 transition-colors space-y-3.5"
      >
        {/* Segment Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2.5 border-b border-slate-200/70 dark:border-[#1a3d52]">
          <div className="flex items-center gap-2">
            <span className="h-6 w-6 rounded-md bg-teal-100 dark:bg-teal-950/60 text-teal-800 dark:text-teal-300 font-bold text-xs flex items-center justify-center font-mono">
              #{segmentNum}
            </span>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                  Segment {segmentNum} &mdash; {formatMonth(segment.billing_month)}
                </h2>
                <Badge className="bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800 text-[10px] font-semibold py-0">
                  Finalized
                </Badge>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                Period: <span className="font-medium text-slate-700 dark:text-slate-300">{formatDate(segment.start_date)}</span> to <span className="font-medium text-slate-700 dark:text-slate-300">{formatDate(segment.end_date)}</span>
              </p>
            </div>
          </div>

          {/* Summary Metrics */}
          <div className="flex items-center gap-3 self-start sm:self-auto text-right">
            <div>
              <span className="text-[10px] uppercase font-bold text-slate-400 dark:text-slate-400 block">Consumption</span>
              <span className="text-sm font-bold font-mono text-slate-900 dark:text-white">
                {consumption.toFixed(2)} kWh
              </span>
            </div>
            <div className="h-7 w-[1px] bg-slate-200 dark:bg-[#1a3d52]" />
            <div>
              <span className="text-[10px] uppercase font-bold text-slate-400 dark:text-slate-400 block">Total Cost</span>
              <span className="text-sm font-bold font-mono text-emerald-700 dark:text-emerald-400">
                {formatCurrency(costPaise)}
              </span>
            </div>
          </div>
        </div>

        {/* Reading Verification Row */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
          <div className="bg-white dark:bg-[#0e222e] p-2.5 rounded-lg border border-slate-200 dark:border-[#1a3d52] space-y-0.5">
            <span className="text-[10px] font-bold text-slate-400 dark:text-slate-400 uppercase tracking-wide block">
              Previous Reading ({formatReason(segment.start_reading_reason)})
            </span>
            <div className="flex items-baseline gap-1">
              <span className="text-base font-bold font-mono text-slate-800 dark:text-slate-200">
                {segment.start_reading_value != null ? segment.start_reading_value.toFixed(2) : '—'}
              </span>
              <span className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">kWh</span>
            </div>
            <p className="text-[10px] text-slate-400 dark:text-slate-400">
              {formatDateTime(segment.start_reading_timestamp || segment.start_date)}
            </p>
          </div>

          <div className="bg-white dark:bg-[#0e222e] p-2.5 rounded-lg border border-slate-200 dark:border-[#1a3d52] space-y-0.5">
            <span className="text-[10px] font-bold text-slate-400 dark:text-slate-400 uppercase tracking-wide block">
              Closing Reading ({formatReason(segment.end_reading_reason)})
            </span>
            <div className="flex items-baseline gap-1">
              <span className="text-base font-bold font-mono text-slate-800 dark:text-slate-200">
                {segment.end_reading_value != null ? segment.end_reading_value.toFixed(2) : '—'}
              </span>
              <span className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">kWh</span>
            </div>
            <p className="text-[10px] text-slate-400 dark:text-slate-400">
              {formatDateTime(segment.end_reading_timestamp || segment.end_date)}
            </p>
          </div>

          <div className="bg-white dark:bg-[#0e222e] p-2.5 rounded-lg border border-slate-200 dark:border-[#1a3d52] space-y-0.5 flex flex-col justify-between">
            <div>
              <span className="text-[10px] font-bold text-slate-400 dark:text-slate-400 uppercase tracking-wide block">
                Historical Tariff &amp; Delta
              </span>
              <div className="font-mono text-xs font-semibold text-slate-800 dark:text-slate-200">
                ₹{Number(segment.rate_per_unit || tariffRate).toFixed(2)}/kWh &bull; &Delta; {consumption.toFixed(2)} kWh
              </div>
            </div>
            <p className="text-[10px] text-slate-500 dark:text-slate-400 font-mono">
              {segment.end_reading_value != null && segment.start_reading_value != null ? (
                `${segment.end_reading_value.toFixed(2)} − ${segment.start_reading_value.toFixed(2)} = ${consumption.toFixed(2)} kWh`
              ) : 'Calculated Delta'}
            </p>
          </div>
        </div>

        {/* Occupants & Individual Allocation Section */}
        <div className="pt-2 border-t border-slate-200/70 dark:border-[#1a3d52] space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
              <Users className="h-3.5 w-3.5 text-teal-600 dark:text-teal-400" />
              Occupant Allocation &amp; Payment Status
            </span>
            <span className="text-[11px] text-slate-500 dark:text-slate-400">
              {segment.occupants.length} Resident{segment.occupants.length !== 1 ? 's' : ''}
            </span>
          </div>

          {isEmpty ? (
            <div className="bg-white dark:bg-[#0e222e] p-3 rounded-lg border border-slate-200 dark:border-[#1a3d52] text-xs text-slate-600 dark:text-slate-300 flex items-center gap-2">
              <Info className="h-4 w-4 text-slate-400 shrink-0" />
              <span>
                <strong>Unoccupied Period:</strong> Measured consumption of <strong>{consumption.toFixed(2)} kWh</strong> ({formatCurrency(costPaise)}) is attributed to the owner account / vacant room period.
              </span>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="p-2.5 bg-white dark:bg-[#0e222e] rounded-lg border border-slate-200 dark:border-[#1a3d52] text-xs text-slate-700 dark:text-slate-300 font-mono flex items-center justify-between">
                <span className="text-[11px]">
                  <strong className="font-sans font-semibold text-slate-600 dark:text-slate-400 mr-1">Calculation:</strong>
                  ₹{costRupees} total &divide; {occupantCount} resident{occupantCount > 1 ? 's' : ''} = ₹{baseShareRupees} base share (with deterministic remainder allocation)
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {segment.occupants.map(occ => {
                  const sharePaise = occ.charge_amount_paise != null ? occ.charge_amount_paise : Math.round(costPaise / occupantCount);
                  const feeStatus = occ.fee_status || 'billed';
                  const isHighlighted = Boolean(highlightAllocId && occ.allocation_id === highlightAllocId);

                  return (
                    <div 
                      key={`${segment.id}:${occ.allocation_id || occ.student_id}`} 
                      className={`bg-white dark:bg-[#0e222e] p-2.5 rounded-lg border flex items-center justify-between text-xs ${
                        isHighlighted
                          ? 'border-teal-400 dark:border-teal-600 ring-1 ring-teal-300/60'
                          : 'border-slate-200 dark:border-[#1a3d52]'
                      }`}
                    >
                      <div>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <p className="font-semibold text-slate-900 dark:text-white">{occ.student_name}</p>
                          {isHighlighted && (
                            <Badge className="bg-teal-50 text-teal-800 border-teal-200 text-[9px] py-0 px-1.5">
                              Selected Stay
                            </Badge>
                          )}
                        </div>
                        {occ.student_email && (
                          <p className="text-[11px] text-slate-400 dark:text-slate-400">{occ.student_email}</p>
                        )}
                      </div>
                      <div className="text-right space-y-1">
                        <div className="font-mono font-bold text-emerald-700 dark:text-emerald-400">
                          {formatCurrency(sharePaise)}
                        </div>
                        <div>
                          {renderFeeStatusBadge(feeStatus)}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="max-w-4xl mx-auto space-y-4">
      {/* =========================================================================
          SECTION A: ROOM SUMMARY
          Compact header displaying room, hostel, sub-meter, month, status, tariff
          ========================================================================= */}
      <Card className="border border-slate-200/90 dark:border-[#1a3d52] bg-white dark:bg-[#0e222e] shadow-2xs rounded-xl overflow-hidden">
        <CardContent className="p-4 sm:p-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <Button 
                variant="outline" 
                size="icon"
                onClick={() => window.location.href = '/owner/electricity/billing'}
                className="border-slate-200 dark:border-[#1a3d52] hover:bg-slate-50 dark:hover:bg-[#122b3b] text-slate-700 dark:text-slate-200 h-8 w-8 rounded-lg shrink-0"
                aria-label="Back to Billing Overview"
              >
                <ArrowLeft className="h-4 w-4" />
              </Button>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h1 className="text-lg sm:text-xl font-bold text-slate-900 dark:text-white font-display flex items-center gap-1.5">
                    <FileText className="h-4 w-4 text-teal-600 dark:text-teal-400" />
                    {activeAllocationFocusId
                      ? `Allocation Breakdown — Room ${details.room_number}`
                      : `Room ${details.room_number} Breakdown`}
                  </h1>
                  <Badge 
                    variant="outline" 
                    className={
                      (activeAllocationFocusId ? isFocusInActiveCycle : hasOpenSegment)
                        ? 'bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-800 text-[11px] font-semibold py-0 px-2 h-5'
                        : isZeroConsumption && !activeAllocationFocusId
                          ? 'bg-slate-100 dark:bg-[#122b3b] text-slate-700 dark:text-slate-300 border-slate-300 dark:border-[#1a3d52] text-[11px] font-semibold py-0 px-2 h-5'
                          : details.status === 'billed' || (activeAllocationFocusId && allocationIn12MonthSegments.length > 0)
                            ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800 text-[11px] font-semibold py-0 px-2 h-5'
                            : 'bg-slate-50 dark:bg-[#122b3b] text-slate-600 dark:text-slate-400 border-slate-200 dark:border-[#1a3d52] text-[11px] font-medium py-0 px-2 h-5'
                    }
                  >
                    {activeAllocationFocusId
                      ? (isFocusInActiveCycle ? 'Cycle in Progress' : allocationIn12MonthSegments.length > 0 ? 'Billed' : (focusedAllocation?.active === false ? 'Checked Out' : 'Allocation Isolated'))
                      : (hasOpenSegment ? 'Cycle in Progress' : (details.status_label || 'Billed'))}
                  </Badge>
                </div>
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-500 dark:text-slate-400 mt-1">
                  <span>{details.hostel_name || 'Hostel'}</span>
                  <span>&bull;</span>
                  <span>Sub-Meter: <strong className="font-mono text-slate-700 dark:text-slate-200">{details.meter_number || 'None'}</strong></span>
                  <span>&bull;</span>
                  <span>{formatMonth(details.billing_month)}</span>
                  <span>&bull;</span>
                  <span>Tariff: <strong className="text-slate-800 dark:text-slate-200">{tariffRate !== null ? `₹${tariffRate.toFixed(2)}/kWh` : 'Not Configured'}</strong></span>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
              {selectableMonths.length > 1 && (
                <select
                  aria-label="Switch Billing Month"
                  value={details.billing_month}
                  onChange={(e) => {
                    const nextParams = new URLSearchParams({
                      room_id: details.room_id,
                      month: e.target.value
                    });
                    if (allocationIdParam) {
                      nextParams.set('allocation_id', allocationIdParam);
                    }
                    router.push(`/owner/electricity/billing/room-details?${nextParams.toString()}`);
                  }}
                  className="px-2.5 py-1 text-xs font-semibold bg-white dark:bg-[#122b3b] border border-slate-200 dark:border-[#1a3d52] rounded-lg text-slate-700 dark:text-slate-200 h-8"
                >
                  {selectableMonths.map(m => (
                    <option key={m} value={m}>
                      {formatMonth(m)}
                    </option>
                  ))}
                </select>
              )}

              {!activeAllocationFocusId && details.meter_id && hasOpenSegment && (
                <Button
                  size="sm"
                  asChild
                  className="bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-xs font-semibold h-8 shadow-2xs shrink-0"
                >
                  <Link href={`/owner/electricity/readings/record?meter_id=${details.meter_id}&reading_reason=month_end`}>
                    Record Closing Reading
                  </Link>
                </Button>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* =========================================================================
          ALLOCATION-ISOLATED STUDENT BREAKDOWN (when ?allocation_id= is provided)
          ========================================================================= */}
      {activeAllocationFocusId && (
        <Card className="border border-teal-200/90 dark:border-teal-800/70 bg-teal-50/20 dark:bg-teal-950/15 shadow-2xs rounded-xl overflow-hidden">
          <CardContent className="p-4 sm:p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2.5 border-b border-teal-200/60 dark:border-teal-800/50">
              <div>
                <span className="text-xs font-bold uppercase tracking-wider text-teal-800 dark:text-teal-300 flex items-center gap-1.5">
                  <UserCheck className="h-4 w-4" />
                  Student Allocation Breakdown &mdash; {focusedAllocation?.student_name || 'Resident Stay'}
                </span>
                <p className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                  Scoped strictly to Allocation ID <span className="font-mono">{activeAllocationFocusId}</span>
                  {focusedAllocation?.start_date ? ` • Room ${details.room_number} • Stay: ${formatDate(focusedAllocation.start_date)} to ${focusedAllocation.end_date ? formatDate(focusedAllocation.end_date) : 'Present'}` : ''}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Badge
                  variant="outline"
                  className={
                    focusedAllocation?.active === false
                      ? 'bg-zinc-100 text-zinc-700 border-zinc-300 text-[11px]'
                      : 'bg-emerald-50 text-emerald-700 border-emerald-200 text-[11px]'
                  }
                >
                  {focusedAllocation?.active === false ? 'Checked Out' : 'Active Stay'}
                </Badge>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setShowFullRoomHistory(true)}
                  className="h-7 text-xs px-2.5 border-slate-200 dark:border-[#1a3d52]"
                >
                  View Full Room History
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <div className="bg-white dark:bg-[#0e222e] p-3 rounded-lg border border-slate-200 dark:border-[#1a3d52]">
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 block">
                  {formatMonth(details.billing_month)} Share
                </span>
                <span className="text-base font-bold font-mono text-emerald-700 dark:text-emerald-400 mt-0.5 block">
                  {formatCurrency(allocationMonthSharePaise)}
                </span>
                <span className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 block">
                  {isFocusInActiveCycle && allocationSelectedMonthSegments.length === 0
                    ? 'Pending Calculation'
                    : `${allocationMonthUnits.toFixed(2)} kWh`}
                </span>
              </div>
              <div className="bg-white dark:bg-[#0e222e] p-3 rounded-lg border border-slate-200 dark:border-[#1a3d52]">
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 block">
                  Allocation 12-Month Total
                </span>
                <span className="text-base font-bold font-mono text-slate-900 dark:text-white mt-0.5 block">
                  {formatCurrency(allocationLifetimeSharePaise)}
                </span>
                <span className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 block">
                  {allocationLifetimeUnits.toFixed(2)} kWh billed
                </span>
              </div>
              <div className="bg-white dark:bg-[#0e222e] p-3 rounded-lg border border-slate-200 dark:border-[#1a3d52]">
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 block">
                  Allocation Open Cycle
                </span>
                <span className="text-xs font-semibold text-slate-800 dark:text-slate-200 mt-1 block">
                  {focusedAllocation?.active === false
                    ? 'Checked out — ongoing room cycle excluded'
                    : isFocusInActiveCycle
                      ? `Included (since ${formatDate(activeSegment?.start_date)})`
                      : hasOpenSegment
                        ? 'Awaiting allocation reading'
                        : 'No open cycle'}
                </span>
                <div className="mt-1.5">
                  {allocationPaymentStatus === 'cycle_in_progress' ? (
                    <Badge className="bg-amber-50 text-amber-800 border-amber-200 text-[10px] py-0">
                      Cycle in Progress
                    </Badge>
                  ) : allocationPaymentStatus === 'no_charges' ? (
                    <Badge variant="outline" className="text-slate-500 border-slate-200 text-[10px] py-0">
                      Unbilled
                    </Badge>
                  ) : (
                    renderFeeStatusBadge(allocationPaymentStatus)
                  )}
                </div>
              </div>
            </div>

            {isFocusInActiveCycle && activeSegment && (
              <div className="border border-amber-300/80 dark:border-amber-700/60 bg-amber-50/40 dark:bg-amber-950/20 rounded-xl p-3.5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold uppercase tracking-wider text-amber-900 dark:text-amber-300">
                    Allocation Active Billing Cycle &bull; Room {details.room_number}
                  </span>
                  <Badge className="bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border-amber-300 dark:border-amber-700 text-[10px] font-semibold">
                    In Progress
                  </Badge>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
                  <div className="bg-white dark:bg-[#0e222e] p-2.5 rounded-lg border border-amber-200/70 dark:border-[#1a3d52]">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-amber-800/80 dark:text-amber-400 block">
                      Meter Reading Baseline
                    </span>
                    <span className="text-base font-bold font-mono text-slate-900 dark:text-white mt-0.5 block">
                      {activeSegment.start_reading_value != null
                        ? `${activeSegment.start_reading_value.toFixed(2)} kWh`
                        : (startReadingVal != null ? `${startReadingVal.toFixed(2)} kWh` : 'Recorded')}
                    </span>
                    <span className="text-[11px] text-slate-500 dark:text-slate-400 block">
                      {formatDateTime(activeSegment.start_reading_timestamp || activeSegment.start_date)}
                    </span>
                  </div>
                  <div className="bg-white dark:bg-[#0e222e] p-2.5 rounded-lg border border-amber-200/70 dark:border-[#1a3d52]">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-amber-800/80 dark:text-amber-400 block">
                      Cycle Tariff Rate
                    </span>
                    <span className="text-base font-bold font-mono text-slate-900 dark:text-white mt-0.5 block">
                      {tariffRate !== null ? `₹${tariffRate.toFixed(2)}/kWh` : 'Not Configured'}
                    </span>
                  </div>
                  <div className="bg-white dark:bg-[#0e222e] p-2.5 rounded-lg border border-amber-200/70 dark:border-[#1a3d52]">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-amber-800/80 dark:text-amber-400 block">
                      Closing Reading Status
                    </span>
                    <span className="text-xs font-semibold text-amber-800 dark:text-amber-300 mt-1 block">
                      Pending Closing Reading
                    </span>
                  </div>
                </div>
                <p className="text-[11px] text-amber-900/90 dark:text-amber-200/90">
                  Your allocation&apos;s active electricity charge will be calculated once the closing meter reading is recorded.
                </p>
              </div>
            )}

            {allocationIn12MonthSegments.length === 0 ? (
              <div className="py-6 text-center bg-white/70 dark:bg-[#0e222e] rounded-lg border border-slate-200 dark:border-[#1a3d52]">
                <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                  No finalized charges for this allocation yet.
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                  Prior occupants&apos; or previous stays&apos; segments in Room {details.room_number} are strictly isolated from this allocation.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {allocationIn12MonthSegments.map((seg, idx) =>
                  renderAllocationSegmentCard(seg, allocationIn12MonthSegments.length - idx, activeAllocationFocusId)
                )}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {showFullRoomHistory && allocationIdParam && (
        <div className="flex items-center justify-between px-3.5 py-2 rounded-lg bg-teal-50/70 dark:bg-teal-950/30 border border-teal-200 dark:border-teal-800 text-xs">
          <span className="text-teal-900 dark:text-teal-200">
            Showing complete Room {details.room_number} history across all occupants.
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setShowFullRoomHistory(false)}
            className="h-7 text-xs text-teal-800 dark:text-teal-300"
          >
            Back to Allocation Breakdown
          </Button>
        </div>
      )}

      {!activeAllocationFocusId && (
        <>
      {/* =========================================================================
          SECTION B: ACTIVE CYCLE PANEL (Rendered separately when an active cycle exists)
          Shows baseline reading, baseline date, current occupants, tariff, and pending state
          ========================================================================= */}
      {hasOpenSegment && (
        <Card className="border border-amber-300/80 dark:border-amber-700/60 bg-amber-50/30 dark:bg-amber-950/20 shadow-2xs rounded-xl overflow-hidden">
          <CardContent className="p-4 sm:p-5 space-y-3.5">
            <div className="flex items-center justify-between pb-2 border-b border-amber-200/60 dark:border-amber-800/60">
              <div className="flex items-center gap-2">
                <span className="relative flex h-2.5 w-2.5">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75" />
                  <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-amber-500" />
                </span>
                <span className="text-xs font-bold uppercase tracking-wider text-amber-900 dark:text-amber-300">
                  Active Billing Cycle in Progress
                </span>
              </div>
              <Badge className="bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border-amber-300 dark:border-amber-700 text-[10px] font-semibold">
                Open Cycle
              </Badge>
            </div>

            <p className="text-xs text-amber-900/90 dark:text-amber-200/90 leading-relaxed">
              This room currently has an active unclosed billing cycle. Kilowatt-hour consumption and individual student fee allocations will be computed once the month-end closing reading is submitted.
            </p>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
              {/* Baseline Reading */}
              <div className="bg-white/80 dark:bg-[#122b3b] border border-amber-200/70 dark:border-[#1a3d52] rounded-lg p-3 space-y-1">
                <span className="text-[10px] font-bold uppercase tracking-wider text-amber-800/80 dark:text-amber-400 block">
                  Baseline Starting Reading
                </span>
                <div className="flex items-baseline gap-1">
                  <span className="text-xl font-bold font-mono text-slate-900 dark:text-white">
                    {activeSegment?.start_reading_value != null ? activeSegment.start_reading_value.toFixed(2) : (startReadingVal != null ? startReadingVal.toFixed(2) : '—')}
                  </span>
                  <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">kWh</span>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {formatDateTime(activeSegment?.start_reading_timestamp || activeSegment?.start_date || startReadingDate)}
                </p>
              </div>

              {/* Closing Reading */}
              <div className="bg-white/80 dark:bg-[#122b3b] border border-amber-200/70 dark:border-[#1a3d52] rounded-lg p-3 space-y-1">
                <span className="text-[10px] font-bold uppercase tracking-wider text-amber-800/80 dark:text-amber-400 block">
                  Closing Reading
                </span>
                <div className="text-lg font-bold text-amber-800 dark:text-amber-300">
                  Pending Submission
                </div>
                <p className="text-[11px] text-amber-700 dark:text-amber-400">
                  Awaiting month-end recording
                </p>
              </div>

              {/* Active Tariff & Action */}
              <div className="bg-white/80 dark:bg-[#122b3b] border border-amber-200/70 dark:border-[#1a3d52] rounded-lg p-3 space-y-2 flex flex-col justify-between">
                <div>
                  <span className="text-[10px] font-bold uppercase tracking-wider text-amber-800/80 dark:text-amber-400 block">
                    Cycle Tariff Rate
                  </span>
                  <p className="text-base font-bold text-slate-900 dark:text-white">
                    {tariffRate !== null ? (
                      <>₹{tariffRate.toFixed(2)} <span className="text-xs font-normal text-slate-500 dark:text-slate-400">/ kWh</span></>
                    ) : (
                      <span className="text-sm text-amber-700 dark:text-amber-300">Not Configured</span>
                    )}
                  </p>
                </div>
                {details.meter_id && (
                  <Button
                    size="sm"
                    asChild
                    className="w-full bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold h-7 rounded shadow-2xs"
                  >
                    <Link href={`/owner/electricity/readings/record?meter_id=${details.meter_id}&reading_reason=month_end`}>
                      Record Reading Now
                    </Link>
                  </Button>
                )}
              </div>
            </div>

            {/* Current Residents in active cycle */}
            <div className="pt-2 border-t border-amber-200/60 dark:border-amber-800/60">
              <span className="text-[11px] font-semibold text-amber-900 dark:text-amber-300 uppercase tracking-wide block mb-1.5">
                Current Room Occupants ({details.current_occupants?.length || 0}):
              </span>
              {details.current_occupants && details.current_occupants.length > 0 ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {details.current_occupants.map(occ => (
                    <div key={occ.allocation_id || occ.student_id} className="bg-white/90 dark:bg-[#122b3b] border border-amber-200/70 dark:border-[#1a3d52] rounded-lg p-2.5 flex items-center justify-between text-xs">
                      <div>
                        <p className="font-bold text-slate-900 dark:text-white">{occ.student_name}</p>
                        {occ.student_email && (
                          <p className="text-[11px] text-slate-400 dark:text-slate-400">{occ.student_email}</p>
                        )}
                      </div>
                      <Badge variant="outline" className="text-[10px] bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-700">
                        Active Resident
                      </Badge>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-amber-800/80 dark:text-amber-300/80 italic">No residents currently allocated to this room.</p>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {/* =========================================================================
          SECTION C: METER READINGS & FORMULA VERIFICATION
          Light-background comparison with single formula callout
          ========================================================================= */}
      <Card className="border border-slate-200/90 dark:border-[#1a3d52] bg-white dark:bg-[#0e222e] shadow-2xs rounded-xl overflow-hidden">
        <CardContent className="p-4 sm:p-5 space-y-3.5">
          <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-[#1a3d52]">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
              <Gauge className="h-4 w-4 text-teal-600 dark:text-teal-400" />
              Meter Readings &amp; Consumption Formula
            </span>
            <span className="text-[11px] text-slate-400 dark:text-slate-400 font-mono">
              Meter #{details.meter_number || 'N/A'}
            </span>
          </div>

          {/* Light/Dark-Background Side-by-Side Comparison */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {/* Start Reading */}
            <div className="p-3.5 rounded-lg border border-slate-200 dark:border-[#1a3d52] bg-slate-50/60 dark:bg-[#122b3b] space-y-1">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Starting Reading
              </span>
              <div className="flex items-baseline gap-1">
                <span className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-white font-mono">
                  {startReadingVal !== null ? startReadingVal.toFixed(2) : '—'}
                </span>
                <span className="text-xs font-medium text-slate-500 dark:text-slate-400">kWh</span>
              </div>
              <p className="text-[11px] text-slate-400 dark:text-slate-400">
                {startReadingDate ? `Recorded: ${formatDateTime(startReadingDate)}` : 'Baseline benchmark'}
              </p>
            </div>

            {/* Closing Reading */}
            <div className={`p-3.5 rounded-lg border space-y-1 ${
              hasOpenSegment ? 'border-amber-200 dark:border-amber-800/80 bg-amber-50/40 dark:bg-amber-950/30' : 'border-slate-200 dark:border-[#1a3d52] bg-slate-50/60 dark:bg-[#122b3b]'
            }`}>
              <span className={`text-[11px] font-semibold uppercase tracking-wider ${
                hasOpenSegment ? 'text-amber-800 dark:text-amber-300' : 'text-slate-500 dark:text-slate-400'
              }`}>
                Closing Reading
              </span>
              <div className="flex items-baseline gap-1">
                {hasOpenSegment ? (
                  <span className="text-lg sm:text-xl font-bold text-amber-800 dark:text-amber-300">
                    Pending
                  </span>
                ) : (
                  <>
                    <span className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-white font-mono">
                      {endReadingVal !== null ? endReadingVal.toFixed(2) : '—'}
                    </span>
                    <span className="text-xs font-medium text-slate-500 dark:text-slate-400">kWh</span>
                  </>
                )}
              </div>
              <p className={`text-[11px] ${hasOpenSegment ? 'text-amber-700 dark:text-amber-400' : 'text-slate-400 dark:text-slate-400'}`}>
                {hasOpenSegment
                  ? 'Awaiting month-end meter recording'
                  : closedSegments.length > 0
                    ? (endReadingDate ? `Recorded: ${formatDateTime(endReadingDate)}` : 'Cycle finalized')
                    : details.status === 'unmetered'
                      ? 'No active sub-meter'
                      : details.status === 'awaiting_initial_reading'
                        ? 'Initial reading required'
                        : 'No closing reading for period'}
              </p>
            </div>
          </div>

          {/* Single Formula Strip */}
          <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-[#122b3b] border border-slate-200 dark:border-[#1a3d52] text-xs text-slate-700 dark:text-slate-300 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
            <div className="font-mono text-slate-800 dark:text-slate-200">
              <span className="font-sans font-semibold text-slate-600 dark:text-slate-400 mr-1.5">Formula:</span>
              <code>Consumption = Closing Reading − Starting Reading</code>
            </div>
            <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
              {hasOpenSegment ? (
                <span className="text-amber-700 dark:text-amber-400 font-medium">Awaiting closing reading to calculate final consumption</span>
              ) : isZeroConsumption ? (
                <span className="text-slate-700 dark:text-slate-300 font-semibold">Net: 0.00 kWh (Meter unchanged)</span>
              ) : (
                <span className="text-slate-900 dark:text-white font-semibold">Net: {details.total_consumption.toFixed(2)} kWh</span>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* =========================================================================
          SECTION D: FINALIZED BILLING SEGMENT HISTORY
          Complete segment-by-segment record with readings, delta, tariff, costs,
          associated occupants, individual shares with formulas, and fee statuses.
          ========================================================================= */}
      <Card className="border border-slate-200/90 dark:border-[#1a3d52] bg-white dark:bg-[#0e222e] shadow-2xs rounded-xl overflow-hidden">
        <CardContent className="p-4 sm:p-5 space-y-4">
          <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-[#1a3d52] gap-2 flex-wrap">
            <div>
              <span className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                <ReceiptIndianRupee className="h-4 w-4 text-teal-600 dark:text-teal-400" />
                Billing Segment History ({formatMonth(details.billing_month)})
              </span>
              <p className="text-[11px] text-slate-400 dark:text-slate-400 mt-0.5">
                Immutable record of finalized intervals, verified meter delta, and resident cost allocations
                {priorClosedSegmentsCount > 0 ? ` • ${priorClosedSegmentsCount} prior-month historical segment(s) preserved` : ''}
              </p>
            </div>
            <Badge variant="outline" className="text-xs font-medium text-slate-600 dark:text-slate-300 border-slate-200 dark:border-[#1a3d52] bg-slate-50 dark:bg-[#122b3b]">
              {closedSegments.length} Finalized Segment{closedSegments.length !== 1 ? 's' : ''}
            </Badge>
          </div>

          {/* Case 1: No Finalized Segments in Database for Selected Month */}
          {closedSegments.length === 0 ? (
            <div className="py-10 text-center px-4">
              <div className="h-10 w-10 rounded-full bg-slate-100 dark:bg-[#122b3b] text-slate-400 dark:text-slate-400 flex items-center justify-center mx-auto mb-3">
                <Calendar className="h-5 w-5" />
              </div>
              <h3 className="text-sm font-bold text-slate-800 dark:text-slate-200">No Finalized Segments Yet</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 max-w-md mx-auto leading-relaxed">
                There are currently no closed billing intervals recorded for {formatMonth(details.billing_month)}. When a month-end or an occupancy-change meter reading is submitted, the finalized segment will appear here with previous/closing readings, calculated kilowatt-hours, historical tariff, and student share breakdowns.
              </p>
              {hasOpenSegment && (
                <p className="text-xs text-amber-700 dark:text-amber-400 font-medium mt-3">
                  An active billing cycle is currently running above awaiting its closing reading.
                </p>
              )}
            </div>
          ) : (
            /* Case 2: Finalized Billing Segments List */
            <div className="space-y-4">
              {closedSegments.map((segment, idx) =>
                renderSegmentCard(segment, closedSegments.length - idx, activeAllocationFocusId)
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* =========================================================================
          SECTION E: ROLLING 12-MONTH PRIOR HISTORY (GROUPED BY BILLING MONTH)
          UI visibility window = latest 12 months; older records stay intact in DB
          ========================================================================= */}
      {(priorMonthGroups.length > 0 || olderThan12MonthsClosedCount > 0) && (
        <Card className="border border-slate-200/90 dark:border-[#1a3d52] bg-white dark:bg-[#0e222e] shadow-2xs rounded-xl overflow-hidden">
          <CardContent className="p-4 sm:p-5 space-y-4">
            <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-[#1a3d52] gap-2 flex-wrap">
              <div>
                <span className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                  <History className="h-4 w-4 text-teal-600 dark:text-teal-400" />
                  Rolling 12-Month Room History (Prior Months)
                </span>
                <p className="text-[11px] text-slate-400 dark:text-slate-400 mt-0.5">
                  Preserved room billing history independent of occupant checkouts or roommate changes (latest 12 months displayed)
                </p>
              </div>
              <Badge variant="outline" className="text-xs font-medium text-slate-600 dark:text-slate-300 border-slate-200 dark:border-[#1a3d52] bg-slate-50 dark:bg-[#122b3b]">
                {priorMonthGroups.length} Prior Month{priorMonthGroups.length !== 1 ? 's' : ''}
              </Badge>
            </div>

            {olderThan12MonthsClosedCount > 0 && (
              <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-[#122b3b] border border-slate-200 dark:border-[#1a3d52] text-[11px] text-slate-600 dark:text-slate-300">
                {olderThan12MonthsClosedCount} older historical segment(s) outside the rolling 12-month window remain permanently preserved in the database.
              </div>
            )}

            {priorMonthGroups.length > 0 && (
              <div className="space-y-5">
                {priorMonthGroups.map(([monthKey, monthSegs]) => {
                  const monthKwh = monthSegs.reduce((sum, s) => sum + (s.consumption_units || 0), 0);
                  const monthCostPaise = monthSegs.reduce((sum, s) => sum + (s.total_cost_paise || 0), 0);

                  return (
                    <div key={monthKey} className="space-y-3">
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-50 dark:bg-[#122b3b] border border-slate-200/80 dark:border-[#1a3d52]">
                        <div className="flex items-center gap-2">
                          <Calendar className="h-3.5 w-3.5 text-teal-600 dark:text-teal-400" />
                          <span className="text-xs font-bold text-slate-900 dark:text-white">
                            {formatMonth(monthKey)}
                          </span>
                          <Badge variant="outline" className="text-[10px] py-0 px-1.5">
                            {monthSegs.length} Segment{monthSegs.length !== 1 ? 's' : ''}
                          </Badge>
                        </div>
                        <div className="text-[11px] font-mono text-slate-700 dark:text-slate-300">
                          Month Total: <strong>{monthKwh.toFixed(2)} kWh</strong> &bull; <strong className="text-emerald-700 dark:text-emerald-400">{formatCurrency(monthCostPaise)}</strong>
                        </div>
                      </div>
                      <div className="space-y-3">
                        {monthSegs.map((seg, idx) =>
                          renderSegmentCard(seg, monthSegs.length - idx, activeAllocationFocusId)
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* =========================================================================
          SECTION F: ROOM METER READINGS LOG (LATEST 12 MONTHS, INCLUDING UNLINKED)
          ========================================================================= */}
      {details.all_readings && details.all_readings.length > 0 && (
        <Card className="border border-slate-200/90 dark:border-[#1a3d52] bg-white dark:bg-[#0e222e] shadow-2xs rounded-xl overflow-hidden">
          <CardContent className="p-4 sm:p-5 space-y-3.5">
            <div className="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-[#1a3d52] gap-2 flex-wrap">
              <div>
                <span className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                  <Gauge className="h-4 w-4 text-teal-600 dark:text-teal-400" />
                  Room Meter Readings Log ({visibleReadings.length})
                </span>
                <p className="text-[11px] text-slate-400 dark:text-slate-400 mt-0.5">
                  Chronological meter readings in the latest 12 months, including initial benchmarks and unlinked standalone readings
                  {olderReadingsCount > 0 ? ` • ${olderReadingsCount} older reading(s) preserved outside 12-month window` : ''}
                </p>
              </div>
              {details.meter_id && (
                <Button size="sm" variant="outline" asChild className="h-7 text-xs px-2.5 border-slate-200 dark:border-[#1a3d52]">
                  <Link href={`/owner/electricity/readings/history?meter_id=${details.meter_id}`}>
                    Full Meter Log
                  </Link>
                </Button>
              )}
            </div>

            <div className="w-full overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-slate-50/80 dark:bg-[#122b3b] border-b border-slate-200 dark:border-[#1a3d52] text-left text-[10px] uppercase text-slate-500 dark:text-slate-400">
                    <th className="px-3 py-2 font-semibold">Timestamp</th>
                    <th className="px-3 py-2 font-semibold">Reading</th>
                    <th className="px-3 py-2 font-semibold">Delta</th>
                    <th className="px-3 py-2 font-semibold">Reason</th>
                    <th className="px-3 py-2 font-semibold">Notes</th>
                    <th className="px-3 py-2 font-semibold">Segment Link</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-[#1a3d52]">
                  {visibleReadings.map((reading) => (
                    <tr key={reading.id} className="hover:bg-slate-50/50 dark:hover:bg-[#122b3b]/40">
                      <td className="px-3 py-2 text-slate-700 dark:text-slate-300 whitespace-nowrap">
                        {formatDateTime(reading.timestamp)}
                      </td>
                      <td className="px-3 py-2 font-mono font-bold text-slate-900 dark:text-white whitespace-nowrap">
                        {reading.value.toFixed(2)} kWh
                      </td>
                      <td className="px-3 py-2 font-mono text-slate-600 dark:text-slate-300 whitespace-nowrap">
                        {reading.delta !== null ? `+${reading.delta.toFixed(2)} kWh` : '—'}
                      </td>
                      <td className="px-3 py-2 text-slate-700 dark:text-slate-300 whitespace-nowrap">
                        {formatReason(reading.reason)}
                      </td>
                      <td className="px-3 py-2 text-slate-500 dark:text-slate-400 max-w-[200px] truncate">
                        {reading.notes || '—'}
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        {reading.isLinked ? (
                          <Badge className="bg-emerald-50 text-emerald-700 border-emerald-200 text-[10px] py-0">
                            Segment Boundary
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="bg-slate-50 text-slate-600 border-slate-300 text-[10px] py-0">
                            Unlinked Reading
                          </Badge>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}
        </>
      )}
    </div>
  );
}
