const DISALLOWED_RECEIPT_SCHEME_RE = /^(?:javascript|data|vbscript|file):/i;
const SAFE_HTTP_URL_RE = /^https?:\/\/[^\s]+$/i;
const SAFE_RELATIVE_STORAGE_PATH_RE = /^\/?(?:storage\/v1\/object\/|payments\/receipts\/|receipts\/)[^\s]+$/i;
const RECEIPT_MARKER_RE = /\[Receipt:\s*([^\]]+?)\]/i;
const RECEIPT_MARKER_ALL_RE = /\s*\[Receipt:\s*[^\]]+?\]/gi;

/**
 * Extracts a safe receipt URL appended in `payments.notes` by `record_student_payment`
 * using the audited `[Receipt: URL]` format, rejecting unsafe URI schemes.
 */
export function extractReceiptUrlFromNotes(notes?: string | null): string | null {
  if (!notes) return null;
  const match = RECEIPT_MARKER_RE.exec(String(notes));
  if (!match || !match[1]) return null;

  const candidate = match[1].trim();
  if (!candidate || DISALLOWED_RECEIPT_SCHEME_RE.test(candidate)) {
    return null;
  }

  if (SAFE_HTTP_URL_RE.test(candidate) || SAFE_RELATIVE_STORAGE_PATH_RE.test(candidate)) {
    return candidate;
  }

  return null;
}

/**
 * Strips `[Receipt: URL]` markers from `payments.notes` so human notes remain readable
 * without duplicating the receipt URL string.
 */
export function stripReceiptMarkerFromNotes(notes?: string | null): string | null {
  if (!notes) return null;
  const cleaned = String(notes).replace(RECEIPT_MARKER_ALL_RE, '').trim();
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Determines whether an extracted receipt URL targets a PDF asset (ignoring query tokens).
 */
export function isPdfReceiptUrl(url?: string | null): boolean {
  if (!url) return false;
  const normalized = url.trim().split('#')[0].split('?')[0].toLowerCase();
  return normalized.endsWith('.pdf');
}
