import { createClient as createSupabaseClient, type SupabaseClient } from '@supabase/supabase-js';

export class PaymentServiceConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PaymentServiceConfigError';
  }
}

/**
 * Returns a strict service-role Supabase client for privileged payment gateway operations.
 * Fail-closed: NEVER falls back to NEXT_PUBLIC_SUPABASE_ANON_KEY when SUPABASE_SERVICE_ROLE_KEY is missing.
 */
export function getPaymentServiceClient(): SupabaseClient {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();

  if (!supabaseUrl) {
    throw new PaymentServiceConfigError(
      'Server configuration error: NEXT_PUBLIC_SUPABASE_URL is required for payment operations.'
    );
  }

  if (!serviceRoleKey) {
    throw new PaymentServiceConfigError(
      'Server configuration error: SUPABASE_SERVICE_ROLE_KEY is required for payment gateway operations (anon fallback disabled).'
    );
  }

  if (anonKey && serviceRoleKey === anonKey) {
    throw new PaymentServiceConfigError(
      'Server configuration error: SUPABASE_SERVICE_ROLE_KEY must not match NEXT_PUBLIC_SUPABASE_ANON_KEY.'
    );
  }

  return createSupabaseClient(supabaseUrl, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}
