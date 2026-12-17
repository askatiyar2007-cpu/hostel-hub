'use client';

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { 
  Plus, 
  Building2, 
  Users, 
  CreditCard, 
  ArrowRight,
  Bed,
  Clock,
  CheckCircle,
  Loader2,
  Smartphone
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import { Card, CardContent } from "@/components/ui/card";
import { supabase } from "@/lib/supabase/client";
import { useAuth } from "@/lib/auth/context";
import { calculateHostelOccupancy } from "@/lib/utils/occupancy";
import { StatCard } from "@/components/owner/stat-card";
import { StatusBadge } from "@/components/owner/status-badge";
import { IconWrapper } from "@/components/owner/icon-wrapper";
import { FacilitiesSelector } from "@/components/owner/facilities-selector";
import { OwnerHostelCard } from "@/components/owner/owner-hostel-card";
import { OwnerPaymentVerificationSection } from "@/components/owner/OwnerPaymentVerificationSection";
import { PageHeader } from "@/components/owner/page-header";
import Link from "next/link";

export default function OwnerDashboard() {
  const { user, profile } = useAuth();
  const qc = useQueryClient();

  const { data: hostels } = useQuery({
    queryKey: ["owner-hostels", user?.id],
    enabled: !!user,
    queryFn: async () => {
      const { data } = await supabase.from("hostels").select("*").eq("owner_id", user!.id).order("created_at", { ascending: false });
      return data ?? [];
    },
  });

  const { data: rooms } = useQuery({
    queryKey: ["owner-rooms", user?.id],
    enabled: !!hostels?.length,
    queryFn: async () => {
      const ids = hostels!.map((h) => h.id);
      const { data } = await supabase.from("rooms").select("*").in("hostel_id", ids);
      return data ?? [];
    },
  });

  const { data: allocations } = useQuery({
    queryKey: ["owner-allocations", user?.id],
    enabled: !!hostels?.length,
    queryFn: async () => {
      const ids = hostels!.map((h) => h.id);
      const { data } = await supabase
        .from("room_allocations")
        .select("room_id, hostel_id, student_id, student_name, start_date, booking_type")
        .in("hostel_id", ids)
        .eq("active", true);
      return data ?? [];
    },
  });

  const { data: fees } = useQuery({
    queryKey: ["owner-student-fees", user?.id],
    enabled: !!hostels?.length,
    queryFn: async () => {
      const ids = hostels!.map((h) => h.id);
      const { data } = await supabase
        .from("student_fees")
        .select("status, amount_due, amount")
        .in("hostel_id", ids)
        .in("status", ["pending", "paid"]);
      return data ?? [];
    },
  });

  const { data: roomRequests } = useQuery({
    queryKey: ["owner-room-requests", user?.id],
    enabled: !!hostels?.length,
    queryFn: async () => {
      const ids = hostels!.map((h) => h.id);
      const { data, error } = await supabase
        .from("room_requests")
        .select(`
          id,
          student_id,
          hostel_id,
          room_id,
          student_name,
          student_email,
          student_phone,
          status,
          created_at
        `)
        .in("hostel_id", ids)
        .eq("status", "pending")
        .order("created_at", { ascending: false })
        .limit(5);

      if (error) {
        console.error("[Dashboard] Error fetching room requests:", error);
        return [];
      }
      return data ?? [];
    },
  });

  // Calculate real metrics
  const totalHostels = hostels?.length ?? 0;
  const totalRooms = rooms?.length ?? 0;
  const totalStudents = allocations?.length ?? 0;

  const {
    totalBeds,
    availableBeds,
    occupancyPercentage: overallOccupancy
  } = calculateHostelOccupancy(rooms ?? [], allocations ?? []);

  const pendingDues = fees?.filter((b) => b.status === "pending").reduce((s, b) => s + Number(b.amount_due ?? b.amount ?? 0), 0) ?? 0;
  const unpaidBillsCount = fees?.filter((b) => b.status === "pending").length ?? 0;
  const monthlyRevenue = fees?.filter((b) => b.status === "paid").reduce((s, b) => s + Number(b.amount_due ?? b.amount ?? 0), 0) ?? 0;

  // Calculate occupancy per hostel
  const hostelOccupancy = hostels?.map(hostel => {
    const hostelRooms = rooms?.filter(r => r.hostel_id === hostel.id) ?? [];
    const hostelAllocations = allocations?.filter(a => a.hostel_id === hostel.id) ?? [];
    const {
      totalBeds: hostelTotalBeds,
      occupiedBeds: hostelOccupiedBeds,
      availableBeds: hostelAvailableBeds,
      occupancyPercentage: hostelOccupancy
    } = calculateHostelOccupancy(hostelRooms, hostelAllocations);
    
    return {
      ...hostel,
      totalRooms: hostelRooms.length,
      totalBeds: hostelTotalBeds,
      occupiedBeds: hostelOccupiedBeds,
      availableBeds: hostelAvailableBeds,
      residentsCount: hostelAllocations.length,
      occupancy: hostelOccupancy,
    };
  }) ?? [];

  // Limit dashboard to 4 hostels max for better composition
  const displayHostels = hostelOccupancy.slice(0, 4);
  const rawOwnerName = profile?.full_name || user?.user_metadata?.full_name || 'Owner';
  const formattedOwnerName = rawOwnerName
    .trim()
    .split(/\s+/)
    .map((part: string) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ');

  return (
    <div className="w-full">
      {/* Welcome + Add Hostel */}
      <PageHeader 
        title={`Welcome back, ${formattedOwnerName}`}
        description="Here's what's happening across your hostels today."
        className="mb-4 sm:mb-5"
      >
        <NewHostelDialog onCreated={() => qc.invalidateQueries({ queryKey: ["owner-hostels"] })} />
      </PageHeader>

      {/* Summary Stats - 5 Cards matching reference */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4 mb-6">
        <StatCard
          title="Total Hostels"
          value={totalHostels}
          subtitle="Active properties"
          icon={<Building2 className="h-5 w-5" />}
          color="teal"
          trend={{ value: "↑ Active & operational", isPositive: true }}
        />
        <StatCard
          title="Total Rooms"
          value={totalRooms}
          subtitle={`${availableBeds} beds available`}
          icon={<Bed className="h-5 w-5" />}
          color="teal"
          trend={{ value: `${totalBeds} total beds`, isPositive: true }}
        />
        <StatCard
          title="Total Students"
          value={totalStudents}
          subtitle={`${overallOccupancy}% occupancy`}
          icon={<Users className="h-5 w-5" />}
          color="teal"
          trend={{ value: `${totalStudents} currently residing`, isPositive: true }}
        />
        <StatCard
          title="Monthly Revenue"
          value={`₹${monthlyRevenue.toLocaleString()}`}
          subtitle="Collected this month"
          icon={<CreditCard className="h-5 w-5" />}
          color="teal"
          trend={{ value: "Paid collections", isPositive: true }}
        />
        <StatCard
          title="Pending Dues"
          value={`₹${pendingDues.toLocaleString()}`}
          subtitle={`From ${unpaidBillsCount} student bills`}
          icon={<Clock className="h-5 w-5" />}
          color="amber"
          trend={{ value: unpaidBillsCount > 0 ? "Requires follow-up" : "All cleared", isPositive: unpaidBillsCount === 0 }}
        />
      </div>

      {/* Your Hostels Section - Prominent full-width grid matching reference */}
      <section className="mb-8">
        <div className="flex items-center justify-between mb-3">
          <div>
            <h2 className="text-xl md:text-2xl font-bold text-slate-900 tracking-tight">Your Hostels</h2>
            <p className="text-xs md:text-sm text-slate-500">Manage your hostel properties, location details, and operations.</p>
          </div>
          {hostelOccupancy.length > 4 && (
            <Link href="/owner/hostels">
              <Button variant="outline" size="sm" className="text-teal-700 border-teal-200 bg-white hover:bg-teal-50">
                View all {totalHostels} hostels
              </Button>
            </Link>
          )}
        </div>
        
        {displayHostels.length > 0 ? (
          <div className="grid gap-6 md:grid-cols-2">
            {displayHostels.map((hostel) => (
              <OwnerHostelCard key={hostel.id} hostel={hostel} variant="dashboard" />
            ))}
          </div>
        ) : (
          <EmptyState type="hostels" />
        )}
      </section>

      {/* Bottom Operational Cards Row - 3 Balanced Coordinated Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-8 items-stretch">
        {/* 1. Recent Activity */}
        <Card className="border border-sky-100/90 dark:border-[#1a3d52] bg-white dark:bg-[#0e222e] rounded-2xl shadow-[0_4px_20px_-2px_rgba(14,42,71,0.06),0_2px_6px_-1px_rgba(14,42,71,0.04)] relative z-10 flex flex-col justify-between h-full">
          <CardContent className="p-5 md:p-6 flex flex-col flex-1 justify-between">
            <div>
              <div className="flex items-center justify-between gap-4 mb-4">
                <div className="flex items-center gap-2.5">
                  <IconWrapper color="blue" size="sm">
                    <Clock className="h-4 w-4" />
                  </IconWrapper>
                  <div>
                    <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">Recent Activity</h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400">Latest updates across your hostels</p>
                  </div>
                </div>
                <Link href="/owner/requests" className="inline-flex items-center gap-1 shrink-0 text-xs font-semibold text-teal-600 dark:text-teal-400 hover:text-teal-700 dark:hover:text-teal-300 active:scale-95 transition-all cursor-pointer rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500">
                  View All <ArrowRight className="h-3 w-3" />
                </Link>
              </div>

              {roomRequests && roomRequests.length > 0 ? (
                <div className="divide-y divide-slate-100 dark:divide-[#1a3d52]">
                  {roomRequests.slice(0, 3).map((req: any) => (
                    <Link key={req.id} href="/owner/requests" className="py-2.5 px-2 -mx-2 rounded-xl hover:bg-slate-50/90 dark:hover:bg-[#122b3b] active:bg-slate-100 transition-colors flex items-center justify-between gap-2 cursor-pointer group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 block">
                      <div className="flex items-start justify-between gap-2 w-full">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <IconWrapper color="violet" size="sm" className="shrink-0">
                            <Users className="h-3.5 w-3.5" />
                          </IconWrapper>
                          <div className="min-w-0">
                            <p className="text-xs font-semibold text-slate-900 dark:text-slate-100 group-hover:text-teal-700 dark:group-hover:text-teal-400 transition-colors truncate capitalize">{req.student_name || req.profiles?.full_name || 'Student'}</p>
                            <p className="text-xs text-slate-500 dark:text-slate-400 truncate">Requested {req.room_type || 'room'}</p>
                          </div>
                        </div>
                        <StatusBadge status={req.status} className="text-[11px] shrink-0" />
                      </div>
                    </Link>
                  ))}
                </div>
              ) : (
                <div className="py-7 px-4 text-center rounded-xl bg-slate-50/70 dark:bg-[#122b3b]/60 border border-dashed border-slate-200/90 dark:border-[#1a3d52]">
                  <Clock className="h-6 w-6 text-slate-300 dark:text-slate-600 mx-auto mb-2" />
                  <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">No recent activity</p>
                  <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-0.5">New applications will appear here</p>
                </div>
              )}
            </div>

            <div className="pt-3 border-t border-slate-100 dark:border-[#1a3d52] mt-4">
              <Link 
                href="/owner/requests" 
                className="w-full inline-flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl text-xs font-semibold text-teal-700 dark:text-teal-300 bg-teal-50/70 dark:bg-teal-950/40 hover:bg-teal-100/70 dark:hover:bg-teal-950/60 border border-teal-200/60 dark:border-teal-800 transition-all group"
              >
                <span>Manage room applications</span>
                <ArrowRight className="h-3.5 w-3.5 shrink-0 group-hover:translate-x-0.5 transition-transform" />
              </Link>
            </div>
          </CardContent>
        </Card>

        {/* 2. Quick Actions */}
        <Card className="border border-sky-100/90 dark:border-[#1a3d52] bg-white dark:bg-[#0e222e] rounded-2xl shadow-[0_4px_20px_-2px_rgba(14,42,71,0.06),0_2px_6px_-1px_rgba(14,42,71,0.04)] relative z-10 flex flex-col justify-between h-full">
          <CardContent className="p-5 md:p-6 flex flex-col flex-1 justify-between">
            <div>
              <div className="flex items-center gap-2.5 mb-4">
                <IconWrapper color="teal" size="sm">
                  <Plus className="h-4 w-4" />
                </IconWrapper>
                <div>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">Quick Actions</h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">Common tasks and shortcuts</p>
                </div>
              </div>

              <div className="space-y-2">
                <Link 
                  href="/owner/hostels/new" 
                  className="w-full p-2.5 rounded-xl bg-teal-600 hover:bg-teal-700 active:scale-[0.99] transition-all flex items-center justify-between group cursor-pointer shadow-2xs text-white"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="h-7 w-7 rounded-lg bg-white/20 flex items-center justify-center shrink-0">
                      <Building2 className="h-4 w-4 text-white" />
                    </div>
                    <span className="text-xs font-semibold truncate">Add New Hostel</span>
                  </div>
                  <ArrowRight className="h-3.5 w-3.5 shrink-0 group-hover:translate-x-0.5 transition-transform mr-1 text-white" />
                </Link>

                <Link 
                  href="/owner/rooms" 
                  className="w-full p-2.5 rounded-xl border border-blue-200/80 dark:border-blue-900/50 bg-blue-50/60 dark:bg-blue-950/30 hover:bg-blue-100/70 dark:hover:bg-blue-950/50 active:scale-[0.99] transition-all flex items-center justify-between group cursor-pointer text-slate-800 dark:text-slate-100"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="h-7 w-7 rounded-lg bg-blue-100 dark:bg-blue-900/60 text-blue-600 dark:text-blue-300 flex items-center justify-center shrink-0">
                      <Bed className="h-4 w-4" />
                    </div>
                    <span className="text-xs font-semibold truncate">Add & Manage Rooms</span>
                  </div>
                  <ArrowRight className="h-3.5 w-3.5 text-blue-600 dark:text-blue-300 shrink-0 group-hover:translate-x-0.5 transition-transform mr-1" />
                </Link>

                <Link 
                  href="/owner/requests" 
                  className="w-full p-2.5 rounded-xl border border-amber-200/80 dark:border-amber-900/50 bg-amber-50/60 dark:bg-amber-950/30 hover:bg-amber-100/70 dark:hover:bg-amber-950/50 active:scale-[0.99] transition-all flex items-center justify-between group cursor-pointer text-slate-800 dark:text-slate-100"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="h-7 w-7 rounded-lg bg-amber-100 dark:bg-amber-900/60 text-amber-600 dark:text-amber-300 flex items-center justify-center shrink-0">
                      <Clock className="h-4 w-4" />
                    </div>
                    <span className="text-xs font-semibold truncate">View Room Requests</span>
                  </div>
                  <ArrowRight className="h-3.5 w-3.5 text-amber-600 dark:text-amber-300 shrink-0 group-hover:translate-x-0.5 transition-transform mr-1" />
                </Link>

                <Link 
                  href="/owner/students" 
                  className="w-full p-2.5 rounded-xl border border-purple-200/80 dark:border-purple-900/50 bg-purple-50/60 dark:bg-purple-950/30 hover:bg-purple-100/70 dark:hover:bg-purple-950/50 active:scale-[0.99] transition-all flex items-center justify-between group cursor-pointer text-slate-800 dark:text-slate-100"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="h-7 w-7 rounded-lg bg-purple-100 dark:bg-purple-900/60 text-purple-600 dark:text-purple-300 flex items-center justify-center shrink-0">
                      <Users className="h-4 w-4" />
                    </div>
                    <span className="text-xs font-semibold truncate">View Resident Students</span>
                  </div>
                  <ArrowRight className="h-3.5 w-3.5 text-purple-600 dark:text-purple-300 shrink-0 group-hover:translate-x-0.5 transition-transform mr-1" />
                </Link>

                <Link
                  href="/owner/settings/payment-methods#youpi-gateway"
                  className="w-full p-2.5 rounded-xl border border-emerald-200/80 dark:border-emerald-900/50 bg-emerald-50/60 dark:bg-emerald-950/30 hover:bg-emerald-100/70 dark:hover:bg-emerald-950/50 active:scale-[0.99] transition-all flex items-center justify-between group cursor-pointer text-slate-800 dark:text-slate-100"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="h-7 w-7 rounded-lg bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300 flex items-center justify-center shrink-0">
                      <Smartphone className="h-4 w-4" />
                    </div>
                    <span className="text-xs font-semibold truncate">Online UPI Gateway – YouPI-PG</span>
                  </div>
                  <ArrowRight className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-300 shrink-0 group-hover:translate-x-0.5 transition-transform mr-1" />
                </Link>
              </div>
            </div>

            <div className="pt-3 border-t border-slate-100 dark:border-[#1a3d52] mt-4">
              <Link 
                href="/owner/electricity/billing" 
                className="w-full inline-flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl text-xs font-semibold text-teal-700 dark:text-teal-300 bg-teal-50/70 dark:bg-teal-950/40 hover:bg-teal-100/70 dark:hover:bg-teal-950/60 border border-teal-200/60 dark:border-teal-800 transition-all group"
              >
                <span>Open electricity & billing hub</span>
                <ArrowRight className="h-3.5 w-3.5 shrink-0 group-hover:translate-x-0.5 transition-transform" />
              </Link>
            </div>
          </CardContent>
        </Card>

        {/* 3. Need Attention */}
        <Card className="border border-sky-100/90 dark:border-[#1a3d52] bg-white dark:bg-[#0e222e] rounded-2xl shadow-[0_4px_20px_-2px_rgba(14,42,71,0.06),0_2px_6px_-1px_rgba(14,42,71,0.04)] relative z-10 flex flex-col justify-between h-full">
          <CardContent className="p-5 md:p-6 flex flex-col flex-1 justify-between">
            <div>
              <div className="flex items-center gap-2.5 mb-4">
                <IconWrapper color="amber" size="sm">
                  <Clock className="h-4 w-4" />
                </IconWrapper>
                <div>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">Need Attention</h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">Items that need your attention</p>
                </div>
              </div>

              <div className="space-y-2.5">
                {unpaidBillsCount > 0 ? (
                  <Link 
                    href="/owner/payments" 
                    className="block p-3.5 rounded-xl border border-rose-200/80 dark:border-rose-900/50 bg-rose-50/70 dark:bg-rose-950/30 hover:bg-rose-100/70 dark:hover:bg-rose-950/50 active:scale-[0.99] transition-all group cursor-pointer"
                  >
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-[10px] font-bold uppercase tracking-wider text-rose-700 dark:text-rose-400">
                        Overdue Payments
                      </span>
                      <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-rose-200/80 dark:bg-rose-900/60 text-rose-800 dark:text-rose-200">
                        {unpaidBillsCount} {unpaidBillsCount === 1 ? 'Bill' : 'Bills'}
                      </span>
                    </div>
                    <div className="flex items-baseline justify-between">
                      <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Total Amount Due</span>
                      <span className="text-base font-extrabold text-rose-900 dark:text-rose-300 tracking-tight">
                        ₹{pendingDues.toLocaleString()}
                      </span>
                    </div>
                  </Link>
                ) : null}

                {roomRequests && roomRequests.length > 0 ? (
                  <Link 
                    href="/owner/requests" 
                    className="block p-3.5 rounded-xl border border-amber-200/80 dark:border-amber-900/50 bg-amber-50/70 dark:bg-amber-950/30 hover:bg-amber-100/70 dark:hover:bg-amber-950/50 active:scale-[0.99] transition-all group cursor-pointer"
                  >
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-[10px] font-bold uppercase tracking-wider text-amber-700 dark:text-amber-400">
                        Pending Applications
                      </span>
                      <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-amber-200/80 dark:bg-amber-900/60 text-amber-800 dark:text-amber-200">
                        {roomRequests.length} Waiting
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Requires owner approval</span>
                      <ArrowRight className="h-3.5 w-3.5 text-amber-700 dark:text-amber-400 shrink-0 group-hover:translate-x-0.5 transition-transform" />
                    </div>
                  </Link>
                ) : null}

                {unpaidBillsCount === 0 && (!roomRequests || roomRequests.length === 0) && (
                  <div className="py-7 px-4 text-center rounded-xl bg-emerald-50/60 dark:bg-emerald-950/30 border border-emerald-200/80 dark:border-emerald-900/50">
                    <CheckCircle className="h-6 w-6 text-emerald-600 dark:text-emerald-400 mx-auto mb-2" />
                    <p className="text-xs font-bold text-slate-900 dark:text-slate-100">All systems up to date</p>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">No pending requests or overdue dues.</p>
                  </div>
                )}
              </div>
            </div>

            <div className="pt-3 border-t border-slate-100 dark:border-[#1a3d52] mt-4">
              <Link 
                href="/owner/complaints" 
                className="w-full inline-flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl text-xs font-semibold text-teal-700 dark:text-teal-300 bg-teal-50/70 dark:bg-teal-950/40 hover:bg-teal-100/70 dark:hover:bg-teal-950/60 border border-teal-200/60 dark:border-teal-800 transition-all group"
              >
                <span>Review complaints & feedback</span>
                <ArrowRight className="h-3.5 w-3.5 shrink-0 group-hover:translate-x-0.5 transition-transform" />
              </Link>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Payment Notification Observers & Verification Overview */}
      {hostels && hostels.length > 0 && (
        <div className="mb-8">
          <OwnerPaymentVerificationSection hostels={hostels} compact />
        </div>
      )}
    </div>
  );
}

function EmptyState({ type }: { type: 'hostels' | 'requests' }) {
  if (type === 'hostels') {
    return (
      <Card className="border-dashed border-sky-200 bg-white/95 rounded-2xl shadow-xs cursor-default relative z-10">
        <CardContent className="p-12 text-center">
          <IconWrapper color="teal" size="lg" className="mx-auto mb-3">
            <Building2 className="h-5 w-5" />
          </IconWrapper>
          <h3 className="text-base font-bold text-slate-900 mb-1">No hostels yet</h3>
          <p className="text-xs text-slate-500 max-w-sm mx-auto">Add your first hostel to start managing rooms and students.</p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="border-dashed border-sky-200 bg-white/95 rounded-2xl shadow-xs cursor-default relative z-10">
      <CardContent className="p-12 text-center">
        <IconWrapper color="blue" size="lg" className="mx-auto mb-3">
          <Clock className="h-5 w-5" />
        </IconWrapper>
        <h3 className="text-base font-bold text-slate-900 mb-1">No recent requests</h3>
        <p className="text-xs text-slate-500 max-w-sm mx-auto">Room requests will appear here when students apply.</p>
      </CardContent>
    </Card>
  );
}

function NewHostelDialog({ onCreated }: { onCreated: () => void }) {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ 
    name: "", 
    city: "", 
    area: "", 
    state: "", 
    pincode: "", 
    address: "", 
    description: "", 
    starting_price: "",
    amenities: [] as string[]
  });

  const mutation = useMutation({
    mutationFn: async () => {
      if (!form.name.trim()) throw new Error("Hostel name is required");
      if (!form.address.trim()) throw new Error("Address is required");
      if (!form.city.trim()) throw new Error("City is required");
      if (!form.state.trim()) throw new Error("State is required");
      if (!form.pincode.trim()) throw new Error("Pincode is required");

      const { error } = await supabase.from("hostels").insert({
        owner_id: user!.id,
        name: form.name.trim(),
        city: form.city.trim(),
        area: form.area.trim() || null,
        state: form.state.trim(),
        pincode: form.pincode.trim(),
        address: form.address.trim(),
        description: form.description.trim() || null,
        starting_price: form.starting_price ? Number(form.starting_price) : 0,
        amenities: form.amenities,
        status: "pending",
      });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Hostel created successfully — pending admin approval.");
      setOpen(false);
      setForm({ name: "", city: "", area: "", state: "", pincode: "", address: "", description: "", starting_price: "", amenities: [] });
      onCreated();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button className="bg-teal-600 hover:bg-teal-700 active:scale-95 text-white font-semibold text-sm px-4 py-2.5 rounded-xl shadow-xs transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2">
          <Plus className="mr-2 h-4 w-4" /> Add Hostel
        </Button>
      </DialogTrigger>
      <DialogContent className="p-0 overflow-hidden sm:max-w-2xl max-h-[min(90vh,700px)] flex flex-col rounded-2xl border-slate-200 shadow-2xl">
        {/* Fixed Header */}
        <div className="flex items-center justify-between px-6 py-4.5 border-b border-slate-100 bg-slate-50/80 shrink-0">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-xl bg-teal-50 text-teal-700 border border-teal-200 flex items-center justify-center shadow-2xs">
              <Building2 size={20} />
            </div>
            <div>
              <DialogTitle className="font-bold text-lg text-slate-900 font-display">Add a New Hostel</DialogTitle>
              <DialogDescription className="text-xs text-slate-500">Configure property details, address, and starting monthly rent.</DialogDescription>
            </div>
          </div>
        </div>

        {/* Scrollable Form Body */}
        <form 
          id="new-hostel-form"
          className="flex-1 overflow-y-auto px-6 py-5 space-y-6"
          onSubmit={(e) => { e.preventDefault(); mutation.mutate(); }}
        >
          {/* Section 1: Basic Information */}
          <div className="space-y-3.5">
            <div className="flex items-center gap-2 pb-1 border-b border-slate-100">
              <span className="text-xs font-bold text-slate-800 uppercase tracking-wider">1. Basic Information</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="sm:col-span-2 space-y-1.5">
                <Label htmlFor="hostel-name" className="text-xs font-semibold text-slate-700">
                  Hostel Name <span className="text-rose-500">*</span>
                </Label>
                <Input 
                  id="hostel-name"
                  required 
                  placeholder="e.g. Green Valley Student Living"
                  value={form.name} 
                  onChange={(e) => setForm({ ...form, name: e.target.value })} 
                  className="h-10 rounded-xl bg-slate-50/70 border-slate-200 focus:bg-white text-sm"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="starting-price" className="text-xs font-semibold text-slate-700">
                  Starting Rent (₹/mo)
                </Label>
                <Input 
                  id="starting-price"
                  type="number" 
                  min="0"
                  placeholder="e.g. 6500"
                  value={form.starting_price} 
                  onChange={(e) => setForm({ ...form, starting_price: e.target.value })} 
                  className="h-10 rounded-xl bg-slate-50/70 border-slate-200 focus:bg-white text-sm"
                />
              </div>
            </div>
          </div>

          {/* Section 2: Location & Address */}
          <div className="space-y-3.5">
            <div className="flex items-center gap-2 pb-1 border-b border-slate-100">
              <span className="text-xs font-bold text-slate-800 uppercase tracking-wider">2. Address & Location</span>
            </div>
            
            <div className="space-y-1.5">
              <Label htmlFor="hostel-address" className="text-xs font-semibold text-slate-700">
                Full Street Address <span className="text-rose-500">*</span>
              </Label>
              <Input 
                id="hostel-address"
                required 
                placeholder="Plot / House No, Street, Landmark" 
                value={form.address} 
                onChange={(e) => setForm({ ...form, address: e.target.value })} 
                className="h-10 rounded-xl bg-slate-50/70 border-slate-200 focus:bg-white text-sm"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label htmlFor="hostel-city" className="text-xs font-semibold text-slate-700">
                  City <span className="text-rose-500">*</span>
                </Label>
                <Input 
                  id="hostel-city"
                  required 
                  placeholder="e.g. Bangalore, Pune"
                  value={form.city} 
                  onChange={(e) => setForm({ ...form, city: e.target.value })} 
                  className="h-10 rounded-xl bg-slate-50/70 border-slate-200 focus:bg-white text-sm"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="hostel-area" className="text-xs font-semibold text-slate-700">
                  Area / Locality
                </Label>
                <Input 
                  id="hostel-area"
                  placeholder="e.g. Koramangala, Kothrud"
                  value={form.area} 
                  onChange={(e) => setForm({ ...form, area: e.target.value })} 
                  className="h-10 rounded-xl bg-slate-50/70 border-slate-200 focus:bg-white text-sm"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label htmlFor="hostel-state" className="text-xs font-semibold text-slate-700">
                  State <span className="text-rose-500">*</span>
                </Label>
                <Input 
                  id="hostel-state"
                  required 
                  placeholder="e.g. Karnataka, Maharashtra"
                  value={form.state} 
                  onChange={(e) => setForm({ ...form, state: e.target.value })} 
                  className="h-10 rounded-xl bg-slate-50/70 border-slate-200 focus:bg-white text-sm"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="hostel-pincode" className="text-xs font-semibold text-slate-700">
                  PIN Code <span className="text-rose-500">*</span>
                </Label>
                <Input 
                  id="hostel-pincode"
                  required 
                  placeholder="6-digit PIN code"
                  value={form.pincode} 
                  onChange={(e) => setForm({ ...form, pincode: e.target.value })} 
                  className="h-10 rounded-xl bg-slate-50/70 border-slate-200 focus:bg-white text-sm"
                />
              </div>
            </div>
          </div>

          {/* Section 3: Description & Overview */}
          <div className="space-y-3.5">
            <div className="flex items-center gap-2 pb-1 border-b border-slate-100">
              <span className="text-xs font-bold text-slate-800 uppercase tracking-wider">3. Description & Amenities</span>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="hostel-description" className="text-xs font-semibold text-slate-700">
                Property Description
              </Label>
              <Textarea 
                id="hostel-description"
                placeholder="Mention key highlights, security features, meal timings, proximity to colleges, etc."
                rows={3}
                value={form.description} 
                onChange={(e) => setForm({ ...form, description: e.target.value })} 
                className="rounded-xl bg-slate-50/70 border-slate-200 focus:bg-white text-sm resize-none"
              />
            </div>

            <div className="pt-2">
              <FacilitiesSelector
                selectedFacilities={form.amenities}
                onChange={(amenities) => setForm({ ...form, amenities })}
              />
            </div>
          </div>
        </form>

        {/* Fixed Persistent Footer */}
        <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-slate-100 bg-slate-50/80 shrink-0">
          <Button
            type="button"
            variant="outline"
            onClick={() => setOpen(false)}
            className="rounded-xl border-slate-200 text-slate-700 hover:bg-slate-100 h-10 px-4 text-xs font-semibold cursor-pointer"
          >
            Cancel
          </Button>
          <Button
            type="submit"
            form="new-hostel-form"
            disabled={mutation.isPending}
            className="bg-teal-600 hover:bg-teal-700 active:scale-95 text-white font-semibold text-xs px-5 h-10 rounded-xl shadow-xs transition-all cursor-pointer flex items-center gap-2"
          >
            {mutation.isPending ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Creating Hostel...</span>
              </>
            ) : (
              <>
                <Building2 className="h-4 w-4" />
                <span>Create Hostel</span>
              </>
            )}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
