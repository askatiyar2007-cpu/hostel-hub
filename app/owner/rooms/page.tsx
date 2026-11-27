'use client';

import React, { useEffect, useState, useCallback } from 'react';
import { supabase } from '@/lib/supabase/client';
import { useAuth } from '@/lib/auth/context';
import { Plus, Trash2, Search, Bed, X, MoreVertical } from 'lucide-react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardContent } from '@/components/ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

import { StatusBadge } from '@/components/owner/status-badge';
import { IconWrapper } from '@/components/owner/icon-wrapper';
import { PageHeader } from "@/components/owner/page-header";
import { calculateRoomOccupancy } from '@/lib/utils/occupancy';

interface RoomWithHostel {
  id: string;
  hostel_id: string;
  room_number: string;
  room_type: string;
  status: string;
  rent: number;
  capacity: number;
  occupied_count?: number;
  occupancy?: number;
  hostels: {
    name: string;
  };
  room_allocations?: {
    id: string;
    active: boolean;
    booking_type?: string;
  }[];
}

export default function OwnerRoomsPage() {
  const { profile } = useAuth();
  const [rooms, setRooms] = useState<RoomWithHostel[]>([]);
  const [hostels, setHostels] = useState<{ id: string; name: string }[]>([]);
  const [selectedHostel, setSelectedHostel] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);

  const fetchRooms = useCallback(async () => {
    if (!profile?.user_id) return;
    try {
      const { data, error } = await supabase
        .from('rooms')
        .select('*, hostels!inner(name, owner_id), room_allocations(id, active, booking_type)')
        .eq('hostels.owner_id', profile.user_id);

      if (error) throw error;
      setRooms((data as unknown as RoomWithHostel[]) || []);
    } catch (error) {
      console.error('Error fetching rooms:', error);
      toast.error('Failed to load rooms');
    } finally {
      setLoading(false);
    }
  }, [profile?.user_id]);

  useEffect(() => {
    async function fetchHostels() {
      if (!profile?.user_id) return;
      const { data } = await supabase
        .from('hostels')
        .select('id, name')
        .eq('owner_id', profile.user_id)
        .order('name');
      setHostels(data || []);
    }
    fetchHostels();
    fetchRooms();
  }, [profile?.user_id, fetchRooms]);

  const handleDelete = async (id: string) => {
    if (!window.confirm('Are you sure you want to delete this room? This will also delete all bed records associated with it.')) return;

    try {
      const { error } = await supabase
        .from('rooms')
        .delete()
        .eq('id', id);

      if (error) throw error;
      toast.success('Room deleted successfully');
      fetchRooms();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'An unknown error occurred';
      toast.error(message);
    }
  };

  // Calculate per-room metrics
  const roomsWithMetrics = rooms.map(room => {
    const { occupied, remaining, occupancyPercentage: occupancy } = calculateRoomOccupancy(
      room.capacity,
      room.room_allocations
    );

    return {
      ...room,
      occupied,
      remaining,
      occupancy,
    };
  });

  // Calculate summary metrics
  const totalRooms = rooms.length;
  const totalBeds = rooms.reduce((sum, room) => sum + (room.capacity || 0), 0);
  const occupiedBeds = roomsWithMetrics.reduce((sum, room) => sum + room.occupied, 0);
  const availableBeds = Math.max(0, totalBeds - occupiedBeds);
  const overallOccupancy = totalBeds > 0 ? Math.round((occupiedBeds / totalBeds) * 100) : 0;

  // Filter & sort rooms consistently by hostel then numeric room number
  const filteredRooms = roomsWithMetrics
    .filter(room => {
      const matchesHostel = selectedHostel === 'all' || room.hostel_id === selectedHostel;
      const matchesSearch = searchQuery === '' ||
        room.room_number.toLowerCase().includes(searchQuery.toLowerCase()) ||
        room.hostels?.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        room.room_type.toLowerCase().includes(searchQuery.toLowerCase());
      
      return matchesHostel && matchesSearch;
    })
    .sort((a, b) => {
      const hostelCompare = (a.hostels?.name || '').localeCompare(b.hostels?.name || '', undefined, { sensitivity: 'base' });
      if (hostelCompare !== 0) return hostelCompare;
      return String(a.room_number || '').localeCompare(String(b.room_number || ''), undefined, { numeric: true, sensitivity: 'base' });
    });

  const clearFilters = () => {
    setSearchQuery('');
    setSelectedHostel('all');
  };

  return (
    <div className="w-full">
      {/* Page Header */}
      <PageHeader 
        title="Rooms"
        description="Manage rooms, occupancy, and availability across your hostels."
      >
        <Link
          href={selectedHostel !== 'all' ? `/owner/rooms/bulk?hostelId=${selectedHostel}` : "/owner/rooms/bulk"}
          className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 px-5 py-2.5 font-semibold text-sm transition-colors shadow-xs"
        >
          <Plus size={18} />
          <span>Bulk Create</span>
        </Link>
        <Link
          href={selectedHostel !== 'all' ? `/owner/rooms/new?hostelId=${selectedHostel}` : "/owner/rooms/new"}
          className="inline-flex items-center gap-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white px-5 py-2.5 font-semibold text-sm transition-colors shadow-xs"
        >
          <Plus size={18} />
          <span>Add Room</span>
        </Link>
      </PageHeader>

      {/* Compact Operational Summary */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-6 px-2">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-slate-500 dark:text-slate-400">
          <span className="font-medium text-slate-900 dark:text-slate-100">{totalRooms} rooms</span>
          <span>·</span>
          <span>{totalBeds} beds</span>
          <span>·</span>
          <span className="font-medium text-slate-900 dark:text-slate-100">{occupiedBeds} occupied</span>
          <span>·</span>
          <span>{availableBeds} available</span>
        </div>
        <div className="flex items-center gap-2 text-sm">
          <span className="text-slate-500 dark:text-slate-400">Occupancy:</span>
          <span className="font-semibold text-slate-900 dark:text-slate-100">{overallOccupancy}%</span>
        </div>
      </div>

      {/* Search & Filter Toolbar */}
      <div className="flex flex-col md:flex-row gap-4 mb-6">
        <div className="flex-1">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400 dark:text-slate-500" />
            <Input
              placeholder="Search rooms by number, hostel, type..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pl-10 h-10 bg-white dark:bg-[#122b3b] border-slate-200 dark:border-[#1a3d52] dark:text-slate-100 rounded-xl text-sm"
            />
          </div>
        </div>
        <div className="flex gap-2">
          <select
            value={selectedHostel}
            onChange={(e) => setSelectedHostel(e.target.value)}
            className="h-10 px-4 bg-white dark:bg-[#122b3b] border border-slate-200 dark:border-[#1a3d52] text-slate-800 dark:text-slate-100 rounded-xl text-sm focus:ring-2 focus:ring-teal-500/20 focus:border-teal-500 cursor-pointer"
          >
            <option value="all" className="dark:bg-[#0e222e]">All Hostels</option>
            {hostels.map(h => (
              <option key={h.id} value={h.id} className="dark:bg-[#0e222e]">{h.name}</option>
            ))}
          </select>
          {(searchQuery || selectedHostel !== 'all') && (
            <Button
              variant="outline"
              size="default"
              onClick={clearFilters}
              className="h-10 border-slate-200 dark:border-[#1a3d52] text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#16364a]"
            >
              <X size={16} className="mr-2" />
              Clear
            </Button>
          )}
        </div>
      </div>

      {/* Loading State */}
      {loading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
          {[1, 2, 3, 4, 5, 6].map((i) => (
            <div key={i} className="bg-white dark:bg-[#0e222e] border border-slate-200/80 dark:border-[#1a3d52] rounded-xl p-5 shadow-xs animate-pulse space-y-4">
              <div className="flex items-center justify-between">
                <div className="h-6 bg-slate-200 dark:bg-slate-800 rounded w-28" />
                <div className="h-5 bg-slate-200 dark:bg-slate-800 rounded-full w-20" />
              </div>
              <div className="space-y-2">
                <div className="h-4 bg-slate-200 dark:bg-slate-800 rounded w-36" />
                <div className="h-3 bg-slate-100 dark:bg-slate-800 rounded w-24" />
              </div>
              <div className="h-10 bg-slate-100 dark:bg-slate-800 rounded-xl" />
              <div className="flex justify-between pt-2 border-t border-slate-100 dark:border-[#1a3d52]">
                <div className="h-4 bg-slate-200 dark:bg-slate-800 rounded w-20" />
                <div className="h-8 bg-slate-200 dark:bg-slate-800 rounded w-16" />
              </div>
            </div>
          ))}
        </div>
      ) : filteredRooms.length === 0 ? (
        <EmptyState hasFilters={!!(searchQuery || selectedHostel !== 'all')} onClearFilters={clearFilters} selectedHostel={selectedHostel} />
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
          {filteredRooms.map((room) => {
            const isFull = room.remaining === 0;
            return (
              <div 
                key={room.id} 
                className="bg-white dark:bg-[#0e222e] border border-slate-200/90 dark:border-[#1a3d52] hover:border-blue-300 dark:hover:border-blue-700 rounded-xl p-5 shadow-xs hover:shadow-md transition-all flex flex-col justify-between"
              >
                <div>
                  {/* Card Header: Unwrapped Room Title + Status Badge + Actions */}
                  <div className="flex items-start justify-between gap-2.5">
                    <div className="flex items-start gap-2.5 min-w-0 flex-1">
                      <IconWrapper color="blue" size="md" className="shrink-0">
                        <Bed className="h-4 w-4" />
                      </IconWrapper>
                      <div className="min-w-0 flex-1">
                        <span className="text-lg sm:text-xl font-bold text-slate-900 dark:text-slate-100 tracking-tight whitespace-nowrap block">
                          Room {room.room_number}
                        </span>
                        <div className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400 mt-1 flex-wrap">
                          <span className="text-[11px] font-semibold px-2 py-0.5 rounded-md bg-slate-100 dark:bg-[#16364a] text-slate-600 dark:text-slate-300 capitalize shrink-0">
                            {room.room_type}
                          </span>
                          <span className="font-medium text-slate-700 dark:text-slate-300 truncate max-w-[160px] capitalize" title={room.hostels?.name}>
                            {room.hostels?.name}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <StatusBadge status={room.status === 'maintenance' ? 'maintenance' : isFull ? 'occupied' : room.status || 'available'} />
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="icon" className="h-8 w-8 text-slate-400 hover:text-slate-700 dark:hover:text-slate-300 rounded-lg">
                            <MoreVertical size={16} />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="bg-white dark:bg-[#0e222e] border-slate-200 dark:border-[#1a3d52] text-slate-800 dark:text-slate-100 rounded-xl shadow-lg">
                          <DropdownMenuItem asChild className="cursor-pointer text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#16364a]">
                            <Link href={`/owner/rooms/edit/${room.id}`}>
                              Edit Room
                            </Link>
                          </DropdownMenuItem>
                          <DropdownMenuItem 
                            onClick={() => handleDelete(room.id)}
                            className="text-rose-600 dark:text-rose-400 focus:text-rose-700 dark:focus:text-rose-300 focus:bg-rose-50 dark:focus:bg-rose-950/30 cursor-pointer text-xs font-medium"
                          >
                            <Trash2 size={14} className="mr-2" />
                            Delete Room
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </div>

                  {/* Prominent Occupancy Section with Blue Identity */}
                  <div className="mt-4 p-3.5 bg-blue-50/60 dark:bg-[#122b3b] border border-blue-100/90 dark:border-[#1a3d52] rounded-xl space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-blue-900 dark:text-blue-300">Occupancy</span>
                      <span className="text-xs font-bold text-blue-900 dark:text-blue-200 bg-white dark:bg-[#16364a] border border-blue-200/90 dark:border-blue-800/60 px-2.5 py-0.5 rounded-full shadow-2xs">
                        {room.occupied} / {room.capacity} occupied
                      </span>
                    </div>

                    {/* Progress Bar */}
                    <div className="w-full h-2 bg-blue-100 dark:bg-[#16364a] rounded-full overflow-hidden">
                      <div 
                        className={`h-full rounded-full transition-all ${
                          isFull ? 'bg-amber-500' : 'bg-emerald-600 dark:bg-emerald-500'
                        }`}
                        style={{ width: `${Math.min(100, room.occupancy)}%` }}
                      />
                    </div>

                    <div className="flex items-center justify-between text-xs text-blue-950 dark:text-slate-300 font-medium pt-0.5">
                      <span>{room.remaining} bed{room.remaining !== 1 ? 's' : ''} available</span>
                      <span className="font-semibold">{room.occupancy}% filled</span>
                    </div>
                  </div>
                </div>

                {/* Bottom Row: Rent & View Details Button */}
                <div className="mt-5 pt-3.5 border-t border-slate-100 dark:border-[#1a3d52] flex items-center justify-between">
                  <div>
                    <span className="text-[11px] uppercase tracking-wider text-slate-400 dark:text-slate-500 font-semibold block">Monthly Rent</span>
                    <span className="text-base font-bold text-slate-900 dark:text-slate-100">₹{Number(room.rent).toLocaleString()}</span>
                    <span className="text-xs text-slate-500 dark:text-slate-400 font-normal"> /mo</span>
                  </div>
                  <Link href={`/owner/rooms/${room.id}`}>
                    <Button size="sm" variant="outline" className="h-8 px-3.5 border-blue-200 dark:border-blue-800 text-blue-800 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-950/40 text-xs font-semibold rounded-lg">
                      View Room
                    </Button>
                  </Link>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function EmptyState({ hasFilters, onClearFilters, selectedHostel }: { hasFilters: boolean; onClearFilters: () => void; selectedHostel: string }) {
  if (hasFilters) {
    return (
      <Card className="border-slate-200/80 bg-white rounded-xl shadow-sm">
        <CardContent className="p-12 text-center">
          <IconWrapper color="blue" size="lg" className="mx-auto mb-3">
            <Bed className="h-5 w-5" />
          </IconWrapper>
          <h3 className="text-base font-bold text-slate-900 mb-1">No rooms match your filters</h3>
          <p className="text-xs text-slate-500 mb-6">Try adjusting your search or filter criteria.</p>
          <Button variant="outline" onClick={onClearFilters} className="border-slate-200 text-slate-700">
            Clear Filters
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="border-dashed border-slate-200 bg-white/70 rounded-xl">
      <CardContent className="p-12 text-center">
        <IconWrapper color="blue" size="lg" className="mx-auto mb-3">
          <Bed className="h-5 w-5" />
        </IconWrapper>
        <h3 className="text-base font-bold text-slate-900 mb-1">No rooms yet</h3>
        <p className="text-xs text-slate-500 mb-6">Add your first room to start managing occupancy and availability.</p>
        <Link
          href={selectedHostel !== 'all' ? `/owner/rooms/new?hostelId=${selectedHostel}` : "/owner/rooms/new"}
        >
          <Button className="bg-teal-600 hover:bg-teal-700 text-white">
            <Plus size={18} className="mr-2" />
            Add Room
          </Button>
        </Link>
      </CardContent>
    </Card>
  );
}