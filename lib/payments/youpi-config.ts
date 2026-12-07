export function isPaymentGatewayEnabled(): boolean {
  return process.env.PAYMENT_GATEWAY_ENABLED?.trim().toLowerCase() === 'true';
}

export function getConfiguredPaymentGatewayProvider(): string {
  return (process.env.PAYMENT_GATEWAY_PROVIDER || 'disabled').trim().toLowerCase() || 'disabled';
}

export function resolvePaymentGatewayMode(): 'disabled' | 'sandbox' | 'live' {
  if (!isPaymentGatewayEnabled()) {
    return 'disabled';
  }
  const raw = (process.env.PAYMENT_GATEWAY_MODE || 'sandbox').trim().toLowerCase();
  return raw === 'live' ? 'live' : 'sandbox';
}

export function isYoupiProviderSelected(): boolean {
  const provider = getConfiguredPaymentGatewayProvider();
  return isPaymentGatewayEnabled() && (provider === 'youpi' || provider === 'youpi-pg');
}

export function resolveYoupiBaseUrl(): string | null {
  const raw =
    process.env.YOUPI_PG_BASE_URL ||
    process.env.PAYMENT_GATEWAY_BASE_URL ||
    '';
  const clean = raw.trim().replace(/\/+$/, '');
  return clean || null;
}

export function resolveYoupiAdminToken(): string | null {
  const raw = process.env.YOUPI_PG_ADMIN_TOKEN || '';
  const clean = raw.trim();
  return clean || null;
}
