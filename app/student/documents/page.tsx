'use client';

import React from 'react';
import Link from 'next/link';
import { FileText, ArrowRight, Info } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';

export default function StudentDocumentsPage() {
  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-4 border-b border-slate-200/80 dark:border-[#1a3d52]">
        <div>
          <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Documents &amp; KYC
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
            Identity and hostel registration documents associated with your stay.
          </p>
        </div>
      </div>

      {/* Honest Empty State - no fabricated mock records or non-functional buttons */}
      <Card className="border border-slate-200/90 dark:border-[#1a3d52] bg-white dark:bg-[#0e222e] shadow-sm rounded-2xl">
        <CardContent className="p-8 sm:p-12 text-center space-y-4">
          <div className="h-14 w-14 rounded-2xl bg-teal-50 text-teal-700 border border-teal-200/60 dark:bg-teal-500/10 dark:text-teal-400 dark:border-teal-500/20 flex items-center justify-center mx-auto">
            <FileText className="h-7 w-7" />
          </div>
          <div className="space-y-1.5 max-w-md mx-auto">
            <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
              No Documents Available Online Yet
            </h2>
            <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
              Self-service KYC uploads and downloadable agreements are not yet enabled in the student portal. Please coordinate directly with your hostel office for document submission or verification.
            </p>
          </div>
          <div className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-slate-50 dark:bg-[#122b3b] border border-slate-200/80 dark:border-[#1a3d52] text-xs text-slate-600 dark:text-slate-300">
            <Info className="h-4 w-4 text-teal-600 dark:text-teal-400 shrink-0" />
            <span>Need your payment receipts? View paid invoices under Bills.</span>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
            <Link href="/student/dashboard">
              <Button variant="outline" className="rounded-xl border-slate-200 dark:border-[#1a3d52] text-slate-700 dark:text-slate-200 text-xs font-semibold">
                Back to Dashboard
              </Button>
            </Link>
            <Link href="/student/bills">
              <Button className="rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold inline-flex items-center gap-1.5">
                <span>View Fees &amp; Billing</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </Button>
            </Link>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
