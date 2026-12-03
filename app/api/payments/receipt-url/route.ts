import { NextRequest, NextResponse } from 'next/server';
import { createClient, supabaseServer } from '@/lib/supabase/server';
import { extractReceiptUrlFromNotes } from '@/lib/utils/payment-receipt';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function extractPaymentsStoragePath(receiptRef: string | null): string | null {
  if (!receiptRef) return null;
  const trimmed = receiptRef.trim();
  if (!trimmed) return null;

  const withoutQuery = trimmed.split('?')[0].split('#')[0];
  const objectMatch = withoutQuery.match(/\/storage\/v1\/object\/(?:public|sign)\/payments\/(.+)$/i);
  if (objectMatch?.[1]) {
    return decodeURIComponent(objectMatch[1]).replace(/^\/+/, '');
  }

  const directMatch = withoutQuery.match(/^\/?(?:payments\/)?(receipts\/.+)$/i);
  if (directMatch?.[1]) {
    return decodeURIComponent(directMatch[1]).replace(/^\/+/, '');
  }

  return null;
}

export async function POST(req: NextRequest) {
  try {
    if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
      return NextResponse.json(
        { error: 'Storage signing service not configured' },
        { status: 500 }
      );
    }

    const supabase = createClient(req);
    const {
      data: { user },
      error: authErr,
    } = await supabase.auth.getUser();

    if (authErr || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json().catch(() => null);
    const paymentId = typeof body?.paymentId === 'string' ? body.paymentId.trim() : '';
    if (!UUID_RE.test(paymentId)) {
      return NextResponse.json({ error: 'Invalid paymentId' }, { status: 400 });
    }

    const { data: payment, error: paymentErr } = await supabaseServer
      .from('payments')
      .select('id, hostel_id, student_id, notes, student_fees_id, fee_id')
      .eq('id', paymentId)
      .maybeSingle();

    if (paymentErr || !payment) {
      return NextResponse.json({ error: 'Payment not found' }, { status: 404 });
    }

    const { data: profile } = await supabaseServer
      .from('profiles')
      .select('id, role')
      .eq('user_id', user.id)
      .maybeSingle();

    let isAuthorized = profile?.role === 'super_admin';

    if (!isAuthorized) {
      const { data: superRole } = await supabaseServer
        .from('user_roles')
        .select('role')
        .eq('user_id', user.id)
        .eq('role', 'super_admin')
        .maybeSingle();
      if (superRole) isAuthorized = true;
    }

    if (!isAuthorized && payment.hostel_id) {
      const { data: hostel } = await supabaseServer
        .from('hostels')
        .select('owner_id')
        .eq('id', payment.hostel_id)
        .maybeSingle();
      if (hostel?.owner_id === user.id) isAuthorized = true;
    }

    if (!isAuthorized && (payment.student_fees_id || payment.fee_id)) {
      const feeId = payment.student_fees_id || payment.fee_id;
      const { data: feeRow } = await supabaseServer
        .from('student_fees')
        .select('hostels(owner_id)')
        .eq('id', feeId)
        .maybeSingle();
      const ownerId = (feeRow as { hostels?: { owner_id?: string } } | null)?.hostels?.owner_id;
      if (ownerId === user.id) isAuthorized = true;
    }

    if (!isAuthorized && payment.student_id) {
      const { data: student } = await supabaseServer
        .from('students')
        .select('profile_id')
        .eq('id', payment.student_id)
        .maybeSingle();
      if (student?.profile_id && profile?.id && student.profile_id === profile.id) {
        isAuthorized = true;
      }
    }

    if (!isAuthorized) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const receiptRef = extractReceiptUrlFromNotes(payment.notes);
    const storagePath = extractPaymentsStoragePath(receiptRef);
    if (!storagePath || storagePath.includes('..')) {
      return NextResponse.json(
        { error: 'No private receipt storage object found for this payment' },
        { status: 404 }
      );
    }

    const { data: signed, error: signErr } = await supabaseServer.storage
      .from('payments')
      .createSignedUrl(storagePath, 3600);

    if (signErr || !signed?.signedUrl) {
      return NextResponse.json(
        { error: 'Unable to generate signed receipt URL' },
        { status: 500 }
      );
    }

    return NextResponse.json({ signedUrl: signed.signedUrl, expiresIn: 3600 });
  } catch (err) {
    console.error('[Payments:receipt-url] Error signing receipt URL:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
