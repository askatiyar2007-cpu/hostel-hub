export function normalizeStudentUtrInput(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/[\s-]+/g, '')
    .toUpperCase();
}

export function validateStudentUtrInput(
  raw: string
): { valid: true; normalized: string } | { valid: false; error: string } {
  const normalized = normalizeStudentUtrInput(raw);
  if (!normalized) {
    return { valid: false, error: 'Please enter the UTR / bank transaction reference from your UPI app.' };
  }
  if (normalized.length < 8 || normalized.length > 35) {
    return {
      valid: false,
      error: 'UTR / reference number must be between 8 and 35 characters (typically 12 digits in UPI apps).',
    };
  }
  if (!/^[A-Z0-9]{8,35}$/.test(normalized) || !/[0-9]/.test(normalized)) {
    return {
      valid: false,
      error: 'Enter a valid alphanumeric UTR / transaction reference containing digits (no special symbols).',
    };
  }
  return { valid: true, normalized };
}

export function maskTransactionReference(ref: string | null | undefined): string | null {
  if (!ref || typeof ref !== 'string') return null;
  const clean = ref.trim().toUpperCase();
  if (!clean) return null;
  if (clean.length <= 4) return '****';
  if (clean.length <= 8) return `${'*'.repeat(clean.length - 4)}${clean.slice(-4)}`;
  return `${clean.slice(0, 2)}${'*'.repeat(Math.min(8, clean.length - 6))}${clean.slice(-4)}`;
}
