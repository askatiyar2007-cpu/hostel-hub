import { NextRequest, NextResponse } from 'next/server';
import { getPaymentServiceClient } from '@/lib/payments/service-client';
import {
  handleLocalGmailOAuthCallback,
  isSafeGmailReturnUrl,
} from '@/lib/payments/gmail-observer';

export async function GET(req: NextRequest) {
  try {
    const url = new URL(req.url);
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const error = url.searchParams.get('error');

    const serviceClient = getPaymentServiceClient();
    const result = await handleLocalGmailOAuthCallback(serviceClient, {
      code,
      state,
      error,
      fallbackOrigin: url.origin,
    });

    if (result.returnUrl && isSafeGmailReturnUrl(result.returnUrl, [url.origin])) {
      const dest = new URL(result.returnUrl);
      dest.searchParams.set('gmailObserver', result.connected ? 'connected' : 'declined');
      return NextResponse.redirect(dest.toString(), { status: 302 });
    }

    return NextResponse.json({
      connected: result.connected,
      connectedEmail: result.connectedEmail,
      message: result.connected
        ? 'Gmail observer OAuth connected cleanly. You may return to StayKosh Owner Dashboard.'
        : 'Gmail observer OAuth was declined by the owner. No access tokens were stored.',
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Gmail OAuth callback failed';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
