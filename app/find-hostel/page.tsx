'use client';

import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { toast } from 'sonner';
import { 
  Search, 
  QrCode, 
  ArrowRight, 
  ArrowLeft,
  X, 
  Camera,
  Building2,
  Loader2,
  MapPin,
  Bed,
  Copy,
  Check,
  Sparkles,
  ShieldCheck
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { supabase } from '@/lib/supabase/client';
import { calculateHostelOccupancy } from '@/lib/utils/occupancy';
import { useAuth } from '@/lib/auth/context';
import { dashboardPathForRole } from '@/lib/auth/dashboard';

interface HostelListing {
  id: string;
  name: string;
  city: string | null;
  address: string | null;
  rooms?: any[];
  totalBeds: number;
  occupiedBeds: number;
  availableBeds: number;
  isFull: boolean;
}

export default function FindHostelPage() {
  const router = useRouter();
  const { profile, loading: authLoading, password_set, accountCompletionStep } = useAuth();
  const [mounted, setMounted] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [allHostels, setAllHostels] = useState<HostelListing[]>([]);
  const [initialLoading, setInitialLoading] = useState(true);
  const [searchingRemote, setSearchingRemote] = useState(false);
  const [isScanning, setIsScanning] = useState(false);
  const [scannerStarting, setScannerStarting] = useState(false);
  const [selectedFilter, setSelectedFilter] = useState<string>('all');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const scannerInstanceRef = useRef<any>(null);

  // Read URL search parameter if navigated from home page search
  useEffect(() => {
    setMounted(true);
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const queryParam = params.get('search');
      if (queryParam) {
        setSearchQuery(queryParam);
      }
    }
  }, []);

  // Fetch verified hostels on mount
  useEffect(() => {
    let active = true;

    async function fetchAllHostels() {
      try {
        let query: any = supabase
          .from('hostels')
          .select(`
            id,
            name,
            city,
            address,
            rooms (
              id,
              capacity,
              occupancy,
              occupied_count,
              occupied_beds
            )
          `);

        if (typeof query.order === 'function') {
          query = query.order('name');
        }

        const { data, error } = await query;

        if (error) throw error;

        if (active && data) {
          const processed: HostelListing[] = data.map((h: any) => {
            const occ = calculateHostelOccupancy(h.rooms || []);
            return {
              id: h.id,
              name: h.name,
              city: h.city || null,
              address: h.address || null,
              rooms: h.rooms || [],
              totalBeds: occ.totalBeds,
              occupiedBeds: occ.occupiedBeds,
              availableBeds: occ.availableBeds,
              isFull: occ.totalBeds > 0 ? occ.availableBeds <= 0 : false,
            };
          });
          setAllHostels(processed);
        }
      } catch (err) {
        console.error('Failed to load hostels list:', err);
      } finally {
        if (active) {
          setInitialLoading(false);
        }
      }
    }

    fetchAllHostels();

    return () => {
      active = false;
    };
  }, []);

  // Extract top unique cities for quick filter pills
  const availableCities = useMemo(() => {
    const cities = new Set<string>();
    allHostels.forEach((h) => {
      if (h.city && h.city.trim()) {
        cities.add(h.city.trim());
      }
    });
    return Array.from(cities).sort();
  }, [allHostels]);

  // Word-by-word instant live search and filter
  const filteredHostels = useMemo(() => {
    const trimmed = searchQuery.trim().toLowerCase();
    const queryWords = trimmed ? trimmed.split(/\s+/).filter(Boolean) : [];

    return allHostels.filter((hostel) => {
      // Filter by quick pill selection
      if (selectedFilter === 'available' && (hostel.isFull || hostel.totalBeds === 0)) {
        return false;
      }
      if (selectedFilter !== 'all' && selectedFilter !== 'available') {
        const cityMatches = (hostel.city || '').toLowerCase() === selectedFilter.toLowerCase();
        if (!cityMatches) return false;
      }

      // If no search text, show all in current filter
      if (queryWords.length === 0) return true;

      // Match word by word: every token must be found in name, city, address, or hostel ID
      const searchable = `${hostel.name || ''} ${hostel.city || ''} ${hostel.address || ''} ${hostel.id || ''}`.toLowerCase();
      return queryWords.every((word) => searchable.includes(word));
    });
  }, [allHostels, searchQuery, selectedFilter]);

  // Handle explicit search button click or Enter key
  const handleSearch = async () => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      toast.error('Please enter a hostel name, city, or hostel ID');
      return;
    }

    // If matches already exist in memory
    if (filteredHostels.length > 0) {
      toast.success(`Found ${filteredHostels.length} matching ${filteredHostels.length === 1 ? 'hostel' : 'hostels'}`);
      return;
    }

    // If not found in loaded list, perform direct fallback query against Supabase
    setSearchingRemote(true);
    try {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed);

      let query: any = supabase.from('hostels').select(`
        id,
        name,
        city,
        address,
        rooms (
          id,
          capacity,
          occupancy,
          occupied_count,
          occupied_beds
        )
      `);

      if (isUuid && typeof query.eq === 'function') {
        query = query.eq('id', trimmed.toLowerCase());
      } else if (typeof query.or === 'function') {
        query = query.or(`name.ilike.%${trimmed}%,city.ilike.%${trimmed}%,address.ilike.%${trimmed}%`);
        if (typeof query.limit === 'function') {
          query = query.limit(20);
        }
      } else if (typeof query.ilike === 'function') {
        query = query.ilike('name', `%${trimmed}%`);
      }

      const { data, error } = await query;
      if (error) throw error;

      if (data && data.length > 0) {
        const processed: HostelListing[] = data.map((h: any) => {
          const occ = calculateHostelOccupancy(h.rooms || []);
          return {
            id: h.id,
            name: h.name,
            city: h.city || null,
            address: h.address || null,
            rooms: h.rooms || [],
            totalBeds: occ.totalBeds,
            occupiedBeds: occ.occupiedBeds,
            availableBeds: occ.availableBeds,
            isFull: occ.totalBeds > 0 ? occ.availableBeds <= 0 : false,
          };
        });

        // Merge into list
        setAllHostels((prev) => {
          const existingIds = new Set(prev.map((item) => item.id));
          const newEntries = processed.filter((item) => !existingIds.has(item.id));
          return [...newEntries, ...prev];
        });
        toast.success(`Found ${processed.length} matching ${processed.length === 1 ? 'hostel' : 'hostels'}`);
      } else {
        toast.error('No hostels found matching your search');
      }
    } catch (err) {
      console.error('Search error:', err);
      toast.error('Failed to search hostels');
    } finally {
      setSearchingRemote(false);
    }
  };

  // Safe stop scanner helper
  const stopScanner = useCallback(async () => {
    if (scannerInstanceRef.current) {
      try {
        if (scannerInstanceRef.current.isScanning) {
          await scannerInstanceRef.current.stop();
        }
      } catch (err) {
        console.warn('Scanner stop notice:', err);
      }
      try {
        scannerInstanceRef.current.clear();
      } catch (err) {
        // Suppress clear errors
      }
      scannerInstanceRef.current = null;
    }
    setIsScanning(false);
    setScannerStarting(false);
  }, []);

  // Cleanup scanner on unmount
  useEffect(() => {
    return () => {
      if (scannerInstanceRef.current) {
        try {
          if (scannerInstanceRef.current.isScanning) {
            scannerInstanceRef.current.stop().catch(() => {});
          }
          scannerInstanceRef.current.clear();
        } catch {
          // ignore cleanup errors
        }
      }
    };
  }, []);

  // Handle successful QR scan
  const onScanSuccess = useCallback(async (decodedText: string) => {
    await stopScanner();

    let hostelId: string | null = null;
    const uuidMatch = decodedText.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (uuidMatch) {
      hostelId = uuidMatch[0].toLowerCase();
    } else {
      try {
        const url = new URL(decodedText);
        const pathParts = url.pathname.split('/');
        const hostelsIndex = pathParts.indexOf('hostels');
        if (hostelsIndex !== -1 && pathParts[hostelsIndex + 1]) {
          hostelId = pathParts[hostelsIndex + 1].trim();
        }
      } catch {
        // Not a URL
      }
    }

    if (!hostelId) {
      toast.error('Invalid StayKosh QR code. Please scan a verified hostel QR.');
      return;
    }

    toast.loading('Opening hostel details…', { id: 'qr-redirect' });
    try {
      const { data, error } = await supabase
        .from('hostels')
        .select('id, name')
        .eq('id', hostelId)
        .maybeSingle();

      if (error || !data) {
        toast.error('Hostel not found', { id: 'qr-redirect' });
      } else {
        toast.success(`Found ${data.name}! Redirecting…`, { id: 'qr-redirect' });
        router.push(`/hostels/${hostelId}`);
      }
    } catch {
      toast.error('Failed to validate hostel', { id: 'qr-redirect' });
    }
  }, [router, stopScanner]);

  // Start QR Camera Scanner
  const startScanner = async () => {
    setIsScanning(true);
    setScannerStarting(true);

    try {
      const { Html5Qrcode } = await import('html5-qrcode');

      // Allow DOM element to mount
      await new Promise((resolve) => setTimeout(resolve, 150));

      const readerElement = document.getElementById('qr-reader');
      if (!readerElement) {
        throw new Error('Reader viewport not mounted');
      }

      // If an instance was previously running, safely clean it up
      if (scannerInstanceRef.current) {
        try {
          if (scannerInstanceRef.current.isScanning) {
            await scannerInstanceRef.current.stop();
          }
          scannerInstanceRef.current.clear();
        } catch {
          // ignore
        }
      }

      const qrCode = new Html5Qrcode('qr-reader');
      scannerInstanceRef.current = qrCode;

      const config = {
        fps: 12,
        qrbox: (viewfinderWidth: number, viewfinderHeight: number) => {
          const edge = Math.min(viewfinderWidth, viewfinderHeight);
          const boxSize = Math.floor(edge * 0.75);
          return {
            width: Math.max(200, Math.min(boxSize, 300)),
            height: Math.max(200, Math.min(boxSize, 300)),
          };
        },
        aspectRatio: 1.0,
      };

      await qrCode.start(
        { facingMode: 'environment' },
        config,
        (decodedText) => onScanSuccess(decodedText),
        () => {
          // Suppress continuous per-frame decode failure logs
        }
      );

      setScannerStarting(false);
    } catch (err: any) {
      console.error('Failed to initialize QR scanner:', err);
      const message = String(err?.message || err).toLowerCase();

      if (message.includes('notallowed') || message.includes('permission')) {
        toast.error('Camera permission denied. Please allow camera access in your browser settings.');
      } else if (message.includes('notfound') || message.includes('no camera')) {
        toast.error('No camera detected on this device.');
      } else {
        toast.error('Unable to start camera scanner. Please grant camera permissions.');
      }

      await stopScanner();
    }
  };

  // Copy Hostel ID helper
  const handleCopyId = (e: React.MouseEvent, id: string) => {
    e.preventDefault();
    e.stopPropagation();
    navigator.clipboard.writeText(id);
    setCopiedId(id);
    toast.success('Hostel ID copied to clipboard');
    setTimeout(() => {
      setCopiedId(null);
    }, 2000);
  };

  const isCompleteUser = mounted && !authLoading && password_set === true && accountCompletionStep === 'complete';
  const dashboardPath = isCompleteUser ? dashboardPathForRole(profile?.role) : undefined;
  const backHref = dashboardPath || '/';
  const backLabel = dashboardPath ? 'Back to Dashboard' : 'Back to Home';

  return (
    <div className="min-h-screen bg-[#FAFCFB] dark:bg-[#07131d] text-slate-900 dark:text-slate-100">
      <div className="max-w-4xl mx-auto px-4 py-8 md:py-12">
        {/* Navigation Breadcrumb */}
        <Link
          href={backHref}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-teal-600 dark:text-slate-400 dark:hover:text-teal-400 transition-colors mb-5 group"
        >
          <ArrowLeft size={14} className="transition-transform group-hover:-translate-x-0.5" />
          <span>{backLabel}</span>
        </Link>

        {/* Page Header */}
        <div className="mb-6 flex flex-col md:flex-row md:items-end justify-between gap-4">
          <div>
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-teal-50 dark:bg-teal-950/60 text-teal-700 dark:text-teal-300 border border-teal-200/70 dark:border-teal-800/60 mb-2">
              <ShieldCheck size={13} className="text-teal-600 dark:text-teal-400" />
              <span>Verified Accommodations</span>
            </div>
            <h1 className="text-2xl md:text-3xl font-bold text-slate-900 dark:text-slate-100 tracking-tight font-display">
              Find a Hostel
            </h1>
            <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
              Instant live search across verified properties by name, city, area, or unique Hostel ID
            </p>
          </div>

          {/* Quick Stats Pill */}
          <div className="hidden sm:flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 bg-white dark:bg-[#0e222e] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-800 shadow-2xs">
            <Building2 size={15} className="text-teal-600 dark:text-teal-400 shrink-0" />
            <span>
              <strong className="text-slate-900 dark:text-slate-100 font-semibold">{allHostels.length}</strong> verified properties listed
            </span>
          </div>
        </div>

        {/* Cohesive Search Bar */}
        <div className="relative mb-4">
          <div className="w-full flex items-center gap-2 p-1.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/15 rounded-2xl shadow-sm focus-within:ring-2 focus-within:ring-teal-500/20 focus-within:border-teal-500 transition-all">
            <div className="pl-3.5 text-slate-400 dark:text-slate-500 shrink-0">
              <Search size={18} className="text-teal-600 dark:text-teal-400" />
            </div>
            {/* iOS auto-zoom prevention: text-[16px] on mobile screens, text-sm on sm: breakpoint */}
            <input
              type="text"
              placeholder="Hostel name, city, or Hostel ID…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              className="flex-1 min-w-0 text-[16px] sm:text-sm px-2 bg-transparent text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none dark:!bg-transparent dark:!border-0"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-lg transition-colors"
                aria-label="Clear search"
              >
                <X size={15} />
              </button>
            )}
            <Button
              onClick={handleSearch}
              disabled={searchingRemote}
              className="shrink-0 px-4 py-2.5 text-sm font-medium rounded-xl bg-teal-600 hover:bg-teal-700 text-white transition-colors shadow-none h-auto active:scale-95"
            >
              {searchingRemote ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                'Search'
              )}
            </Button>
          </div>
        </div>

        {/* Quick Filter Pills */}
        <div className="flex items-center gap-2 overflow-x-auto pb-2 mb-6 scrollbar-none text-xs">
          <button
            type="button"
            onClick={() => setSelectedFilter('all')}
            className={`px-3 py-1.5 rounded-full font-medium transition-all shrink-0 border ${
              selectedFilter === 'all'
                ? 'bg-teal-600 text-white border-teal-600 shadow-2xs'
                : 'bg-white dark:bg-[#0e222e] text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:border-teal-500/50'
            }`}
          >
            All Properties ({allHostels.length})
          </button>
          <button
            type="button"
            onClick={() => setSelectedFilter('available')}
            className={`px-3 py-1.5 rounded-full font-medium transition-all shrink-0 border flex items-center gap-1.5 ${
              selectedFilter === 'available'
                ? 'bg-emerald-600 text-white border-emerald-600 shadow-2xs'
                : 'bg-white dark:bg-[#0e222e] text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:border-emerald-500/50'
            }`}
          >
            <Bed size={13} />
            <span>Available Beds</span>
          </button>
          {availableCities.map((city) => (
            <button
              key={city}
              type="button"
              onClick={() => setSelectedFilter(city)}
              className={`px-3 py-1.5 rounded-full font-medium transition-all shrink-0 border flex items-center gap-1 ${
                selectedFilter === city
                  ? 'bg-teal-600 text-white border-teal-600 shadow-2xs'
                  : 'bg-white dark:bg-[#0e222e] text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:border-teal-500/50'
              }`}
            >
              <MapPin size={11} className="opacity-70" />
              <span>{city}</span>
            </button>
          ))}
        </div>

        {/* QR Scan Section — Modern & Robust */}
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0e222e] overflow-hidden mb-6 shadow-2xs transition-all">
          <div className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-start sm:items-center gap-3.5">
              <div className="h-11 w-11 rounded-xl bg-teal-50 dark:bg-teal-950/60 border border-teal-200/60 dark:border-teal-800/60 flex items-center justify-center text-teal-600 dark:text-teal-400 shrink-0 shadow-2xs">
                <QrCode size={22} />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100">
                    Scan Hostel QR Code
                  </h2>
                  <span className="hidden xs:inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-teal-50 dark:bg-teal-900/40 text-teal-700 dark:text-teal-300">
                    <Sparkles size={10} />
                    Instant Entry
                  </span>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Point camera at the hostel&apos;s StayKosh QR code to view live vacancy and rent directly
                </p>
              </div>
            </div>

            <Button
              onClick={isScanning ? stopScanner : startScanner}
              variant={isScanning ? 'destructive' : 'outline'}
              className={`h-10 px-4 text-xs font-semibold rounded-xl shrink-0 self-start sm:self-auto transition-all ${
                isScanning
                  ? 'bg-rose-600 hover:bg-rose-700 text-white border-transparent'
                  : 'border-teal-200 dark:border-teal-800/80 text-teal-700 dark:text-teal-300 hover:bg-teal-50 dark:hover:bg-teal-950/50 hover:border-teal-400'
              }`}
            >
              {isScanning ? (
                <>
                  <X size={15} className="mr-1.5" />
                  Close Scanner
                </>
              ) : (
                <>
                  <Camera size={15} className="mr-1.5 text-teal-600 dark:text-teal-400" />
                  Scan with Camera
                </>
              )}
            </Button>
          </div>

          {/* Camera Scanner Viewport */}
          {isScanning && (
            <div className="border-t border-slate-200 dark:border-slate-800 p-5 bg-slate-950 text-white transition-all">
              <div className="flex items-center justify-between mb-4">
                <div className="flex items-center gap-2">
                  <div className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse" />
                  <span className="text-xs font-semibold text-slate-200 tracking-wide">
                    {scannerStarting ? 'Connecting camera…' : 'Align QR code inside the frame'}
                  </span>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={stopScanner}
                  className="h-8 px-2.5 text-xs text-slate-400 hover:text-white hover:bg-white/10 rounded-lg"
                  aria-label="Close scanner"
                >
                  <X size={15} className="mr-1" />
                  Cancel
                </Button>
              </div>

              {/* Viewfinder Container */}
              <div className="relative max-w-sm mx-auto aspect-square rounded-2xl overflow-hidden bg-black/60 border border-teal-500/30 flex items-center justify-center">
                <div id="qr-reader" className="w-full h-full object-cover"></div>

                {/* Laser scan animation line */}
                <div className="pointer-events-none absolute inset-x-8 h-0.5 bg-gradient-to-r from-transparent via-teal-400 to-transparent shadow-[0_0_12px_#2dd4bf] animate-scan-beam" />

                {/* Targeting Reticle Corners */}
                <div className="pointer-events-none absolute inset-6 flex flex-col justify-between">
                  <div className="flex justify-between">
                    <div className="w-8 h-8 border-t-2 border-l-2 border-teal-400 rounded-tl-lg" />
                    <div className="w-8 h-8 border-t-2 border-r-2 border-teal-400 rounded-tr-lg" />
                  </div>
                  <div className="flex justify-between">
                    <div className="w-8 h-8 border-b-2 border-l-2 border-teal-400 rounded-bl-lg" />
                    <div className="w-8 h-8 border-b-2 border-r-2 border-teal-400 rounded-br-lg" />
                  </div>
                </div>

                {/* Scanner loading hint */}
                {scannerStarting && (
                  <div className="absolute inset-0 bg-slate-950/80 backdrop-blur-xs flex flex-col items-center justify-center gap-2">
                    <Loader2 size={26} className="animate-spin text-teal-400" />
                    <p className="text-xs text-slate-300 font-medium">Requesting camera access…</p>
                  </div>
                )}
              </div>

              <p className="text-center text-[11px] text-slate-400 mt-3 max-w-xs mx-auto">
                Make sure camera permissions are enabled in your browser settings.
              </p>
            </div>
          )}
        </div>

        {/* Initial Loading Skeleton */}
        {initialLoading && (
          <div className="space-y-3 mb-6">
            <div className="h-4 w-40 bg-slate-200 dark:bg-slate-800 rounded animate-pulse mb-3" />
            {[1, 2, 3].map((i) => (
              <div
                key={i}
                className="h-28 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0e222e] p-5 animate-pulse flex flex-col justify-between"
              >
                <div className="h-5 w-48 bg-slate-200 dark:bg-slate-800 rounded" />
                <div className="h-4 w-64 bg-slate-100 dark:bg-slate-800/60 rounded" />
                <div className="h-3 w-32 bg-slate-100 dark:bg-slate-800/60 rounded" />
              </div>
            ))}
          </div>
        )}

        {/* Remote Searching State */}
        {!initialLoading && searchingRemote && (
          <div className="flex flex-col items-center justify-center py-12">
            <Loader2 size={26} className="animate-spin text-teal-600 mb-2.5" />
            <p className="text-xs text-slate-500 dark:text-slate-400">Searching properties and checking live availability…</p>
          </div>
        )}

        {/* No Results State */}
        {!initialLoading && !searchingRemote && filteredHostels.length === 0 && (
          <div className="text-center py-12 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0e222e] p-8 mb-6 shadow-2xs">
            <div className="h-12 w-12 rounded-2xl bg-teal-50 dark:bg-teal-950/60 border border-teal-200/60 dark:border-teal-800/60 flex items-center justify-center mx-auto mb-3 text-teal-600 dark:text-teal-400">
              <Search size={22} />
            </div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 mb-1">
              No matching hostels found
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm mx-auto mb-4">
              {searchQuery.trim()
                ? `No properties matched "${searchQuery}". Try searching with individual words like city or area, or ask the owner for their Hostel ID.`
                : 'No hostels currently match the selected filter.'}
            </p>
            {searchQuery && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setSearchQuery('');
                  setSelectedFilter('all');
                }}
                className="text-xs font-medium rounded-xl border-slate-200 dark:border-slate-700"
              >
                Clear Search & Filters
              </Button>
            )}
          </div>
        )}

        {/* Search Results List — Entire Card Clickable with Viewport Navigation */}
        {!initialLoading && !searchingRemote && filteredHostels.length > 0 && (
          <div className="space-y-3 mb-6">
            <div className="flex items-center justify-between px-1">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                {searchQuery.trim() ? `Matching Hostels (${filteredHostels.length})` : `All Verified Hostels (${filteredHostels.length})`}
              </h2>
              <span className="text-[11px] text-slate-400 dark:text-slate-500">
                Tap anywhere on a card to view rooms
              </span>
            </div>

            <div className="grid gap-3">
              {filteredHostels.map((h) => (
                <Link
                  key={h.id}
                  href={`/hostels/${h.id}`}
                  role="button"
                  aria-label={`View hostel ${h.name}`}
                  className="group block rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0e222e] p-4 sm:p-5 hover:border-teal-500/70 dark:hover:border-teal-500/60 hover:shadow-md active:scale-[0.99] transition-all duration-200 cursor-pointer touch-manipulation"
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div className="min-w-0 flex-1 space-y-2">
                      {/* Name & Availability Pill */}
                      <div className="flex items-center gap-2.5 flex-wrap">
                        <div className="h-8 w-8 rounded-lg bg-teal-50 dark:bg-teal-950/60 border border-teal-200/50 dark:border-teal-800/50 flex items-center justify-center text-teal-600 dark:text-teal-400 shrink-0 group-hover:scale-105 transition-transform">
                          <Building2 size={16} />
                        </div>
                        <h3 className="text-base font-bold text-slate-900 dark:text-slate-100 group-hover:text-teal-600 dark:group-hover:text-teal-400 transition-colors truncate">
                          {h.name}
                        </h3>

                        {h.totalBeds === 0 ? (
                          <span className="inline-flex items-center rounded-full bg-slate-100 dark:bg-slate-800 px-2.5 py-0.5 text-[11px] font-medium text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                            Setup pending
                          </span>
                        ) : h.isFull ? (
                          <span className="inline-flex items-center rounded-full bg-rose-50 dark:bg-rose-950/40 px-2.5 py-0.5 text-[11px] font-semibold text-rose-700 dark:text-rose-400 border border-rose-200 dark:border-rose-900/50">
                            Fully Booked (0 free)
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 dark:bg-emerald-950/40 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-900/50">
                            <Bed size={12} />
                            {h.availableBeds} {h.availableBeds === 1 ? 'bed' : 'beds'} available
                          </span>
                        )}
                      </div>

                      {/* Location Information */}
                      {(h.city || h.address) && (
                        <div className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400 pl-0.5">
                          <MapPin size={13} className="text-teal-600/80 dark:text-teal-400/80 shrink-0" />
                          <span className="truncate">
                            {h.city ? `${h.city}${h.address ? ` · ${h.address}` : ''}` : (h.address || '')}
                          </span>
                        </div>
                      )}

                      {/* Hostel ID with Copy Button (does not trigger card navigation) */}
                      <div className="flex items-center gap-2 text-[11px] text-slate-400 dark:text-slate-500 pt-0.5">
                        <span className="font-mono bg-slate-100 dark:bg-slate-800/80 px-2 py-0.5 rounded-md text-[10px] text-slate-600 dark:text-slate-300">
                          ID: {h.id.slice(0, 8)}…{h.id.slice(-4)}
                        </span>
                        <button
                          type="button"
                          onClick={(e) => handleCopyId(e, h.id)}
                          title="Copy full Hostel ID"
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 hover:text-teal-600 transition-colors"
                        >
                          {copiedId === h.id ? (
                            <>
                              <Check size={11} className="text-emerald-600" />
                              <span className="text-[10px] text-emerald-600 font-medium">Copied</span>
                            </>
                          ) : (
                            <>
                              <Copy size={11} />
                              <span className="text-[10px]">Copy ID</span>
                            </>
                          )}
                        </button>
                      </div>
                    </div>

                    {/* View Hostel indicator */}
                    <div className="shrink-0 flex items-center justify-end sm:pl-3">
                      <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 text-xs font-semibold text-teal-600 dark:text-teal-400 border border-slate-200/80 dark:border-slate-700/80 group-hover:bg-teal-600 group-hover:text-white group-hover:border-teal-600 transition-all shadow-2xs">
                        <span>View Hostel</span>
                        <ArrowRight size={13} className="group-hover:translate-x-0.5 transition-transform" />
                      </span>
                    </div>
                  </div>
                </Link>
              ))}
            </div>
          </div>
        )}

        {/* Reassuring Footer Tip */}
        <div className="flex items-start justify-center gap-2 text-xs text-slate-500 dark:text-slate-400 max-w-xs sm:max-w-md mx-auto text-center mt-8">
          <Building2 size={14} className="shrink-0 mt-0.5 text-teal-600 dark:text-teal-400" />
          <span>Every verified property has a unique Hostel ID and QR code provided by the owner.</span>
        </div>
      </div>
    </div>
  );
}
