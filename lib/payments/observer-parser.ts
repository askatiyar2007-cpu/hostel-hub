import { createHash } from 'crypto';
import { rupeesToPaiseBigInt } from './youpi-states';

export type ObserverEvidenceSource =
  | 'ANDROID_SMS'
  | 'ANDROID_NOTIFICATION'
  | 'GMAIL'
  | 'BANK_STATEMENT'
  | 'YOUPI_PG';

export type TransactionDirection = 'CREDIT' | 'DEBIT';

export type ObservationVerificationStatus =
  | 'NOTIFICATION_DETECTED'
  | 'POSSIBLE_PAYMENT_MATCH'
  | 'AWAITING_AUTHORITATIVE_VERIFICATION'
  | 'BANK_STATEMENT_MATCHED'
  | 'PAYMENT_RECONCILED'
  | 'REJECTED_DUPLICATE_MISMATCH';

export const VERIFICATION_STATUS_LABELS: Record<ObservationVerificationStatus, string> = {
  NOTIFICATION_DETECTED: 'Notification Detected',
  POSSIBLE_PAYMENT_MATCH: 'Possible Payment Match',
  AWAITING_AUTHORITATIVE_VERIFICATION: 'Awaiting Authoritative Verification',
  BANK_STATEMENT_MATCHED: 'Bank Statement Matched',
  PAYMENT_RECONCILED: 'Payment Reconciled',
  REJECTED_DUPLICATE_MISMATCH: 'Rejected / Duplicate / Mismatch',
};

export const OBSERVER_CONSENT_VERSION = '2026-12-v1';

export const SMS_OBSERVER_CONSENT_DISCLOSURE = {
  version: OBSERVER_CONSENT_VERSION,
  title: 'Android SMS Payment Notification Consent',
  whyNeeded:
    'Allows your paired Android device to detect incoming bank and UPI credit notifications sent to your hostel receiving account so pending rent payments show early confirmation status.',
  dataCollected: [
    'Credit transaction amount and INR currency',
    'UPI transaction reference / UTR (when present in bank alert)',
    'Alert timestamp, credit/debit direction, and bank/sender identifier',
    'Receiving VPA or masked account tail (when shown in alert)',
  ],
  dataExcluded: [
    'OTPs, CVVs, PINs, MPINs, login codes, and authentication SMS',
    'Personal conversations, chat messages, contacts, and promotional SMS',
    'Debit/outgoing personal expenses',
  ],
  storageSecurity:
    'Filtered directly on your phone before upload; only minimal credit metadata is transmitted over HTTPS and stored in access-controlled Supabase server tables (never as final paid proof).',
  revocationControl:
    'You can turn off Android SMS permissions in Android settings or revoke the paired device and consent anytime in StayKosh Web or Mobile.',
  androidPermissionsPlayNote:
    'READ_SMS and RECEIVE_SMS are Android restricted permissions. Google Play requires explicit Permissions Declaration approval (or default SMS role, which StayKosh does not assume). Internal/sideload development APK builds support SMS capture; Play-safe builds use NotificationListenerService on allowlisted UPI/bank apps without SMS permissions. SMS Retriever API cannot read bank credit SMS because banks do not embed your app hash.',
} as const;

export const GMAIL_OBSERVER_CONSENT_DISCLOSURE = {
  version: OBSERVER_CONSENT_VERSION,
  title: 'Gmail Payment Email Observation Consent',
  whyNeeded:
    'Allows StayKosh server polling to search strictly for incoming bank/UPI credit alert emails and attach provisional transaction references to pending rent orders.',
  dataCollected: [
    'Connected Gmail address (via userinfo.email)',
    'Bank/UPI credit amount, UTR/transaction reference, timestamp, and bank domain',
    'Minimal redacted header metadata (max 140 chars) strictly for credit alerts matching authorized bank senders',
  ],
  dataExcluded: [
    'OTP emails, verification codes, passwords, and login alerts',
    'Personal emails, non-financial threads, and all email attachments',
    'Full mailbox download or raw HTML/body archival',
  ],
  storageSecurity:
    'No Gmail password is ever requested or stored. OAuth refresh tokens are protected with AES-256-GCM authenticated encryption server-side and never sent to browsers.',
  revocationControl:
    'Click Disconnect & Revoke anytime to revoke the Google OAuth token remotely, wipe encrypted server tokens, and stop polling immediately.',
  scopesRequested: [
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/userinfo.email',
  ] as const,
  scopeLimitationNote:
    'Gmail API does not provide a narrower OAuth scope that only reads bank emails. Applying a Gmail search filter (q=...) limits queries in StayKosh code, NOT the underlying permission token itself. Production public use of gmail.readonly requires Google OAuth App Verification, a Limited-Use Privacy Policy, and CASA Tier 2 security assessment.',
} as const;

export const AUTHORIZED_BANK_EMAIL_DOMAINS = Object.freeze([
  'bank.in',
  'hdfcbank.net',
  'hdfcbank.com',
  'icicibank.com',
  'sbi.co.in',
  'onlinesbi.com',
  'axisbank.com',
  'kotak.com',
  'yesbank.in',
  'indusind.com',
  'paytmbank.com',
  'paytm.com',
  'federalbank.co.in',
  'idfcfirstbank.com',
  'rblbank.com',
  'aubank.in',
  'canarabank.com',
  'bobibanking.com',
  'pnb.co.in',
  'unionbankofindia.co.in',
  'phonepe.com',
  'google.com',
]);

export const GMAIL_PAYMENT_SEARCH_QUERY =
  'newer_than:7d (credited OR received OR UPI OR UTR OR "payment received" OR "money received") -OTP -"one time password" -"verification code" -debited';

const MAX_SCAN_CHARS = 4096;

const SENSITIVE_NON_PAYMENT_RE =
  /\b(?:otp|one[\s-]?time[\s-]?password|verification\s+code|auth(?:entication)?\s+code|login\s+code|passcode|2fa|cvv|mpin|upi\s*pin|atm\s*pin|secret\s+code)\b/i;

const BANK_OR_UPI_INDICATOR_RE =
  /\b(?:upi|utr|rrn|imps|neft|rtgs|a\/c|acct|account|bank|hdfc|icici|sbi|axis|kotak|yes\s*bank|paytm|phonepe|gpay|google\s*pay|bhim|vpa|ypi[a-z0-9]{6,35})\b|@[a-z0-9]{2,}/i;

const PERSONAL_PHONE_SENDER_RE = /^(?:\+?\d[\d\s-]{8,}\d)$/;

const KNOWN_SENDER_CODES = [
  'HDFCBK',
  'HDFC',
  'ICICIB',
  'ICICI',
  'SBIINB',
  'SBIPSG',
  'SBIUPI',
  'SBI',
  'AXISBK',
  'AXIS',
  'KOTAKB',
  'KOTAK',
  'YESBNK',
  'YESB',
  'INDUSB',
  'PYTM',
  'PAYTM',
  'PHONEPE',
  'GPAY',
  'FEDBNK',
  'IDFCFB',
  'PNBSMS',
  'BOBSMS',
  'CANBNK',
  'AIRBNK',
  'JIOPAY',
  'IDBIBK',
  'UNIONB',
  'INDUSB',
  'BARODA',
];

export interface ParsedTransactionNotification {
  amountPaise: bigint;
  amountRupees: string;
  direction: TransactionDirection;
  utrNormalized: string | null;
  upiTrRef: string | null;
  senderOrBank: string | null;
  senderVpa: string | null;
  receivingVpa: string | null;
  receivingAccountLast4: string | null;
  observedAt: string;
  redactedSnippet: string;
  fingerprint: string;
}

export interface NotificationRejectResult {
  accepted: false;
  reason:
    | 'EMPTY_MESSAGE'
    | 'IGNORED_OTP_OR_SENSITIVE'
    | 'IGNORED_NON_TRANSACTION'
    | 'IGNORED_DEBIT_OR_FAILED'
    | 'UNPARSEABLE_AMOUNT'
    | 'UNAUTHORIZED_SENDER_DOMAIN';
}

export type ParseTransactionOutcome =
  | { accepted: true; parsed: ParsedTransactionNotification }
  | NotificationRejectResult;

export {
  normalizeStudentUtrInput,
  validateStudentUtrInput,
  maskTransactionReference,
} from './utr-utils';

export function redactSensitiveObservationText(input: string | null | undefined): string {
  if (!input || typeof input !== 'string') return '';
  return input
    .replace(/\b(\d{4})\d{4,10}(\d{4})\b/g, '$1****$2')
    .replace(/(?:a\/c|account|acct)[\s:*-]*(?:[xX*]{0,12}(\d{4})|\d{6,18})/gi, 'A/c ****$1')
    .replace(/\b(?:\+?91[\s-]?)?([6-9]\d)\d{4}(\d{4})\b/g, '+91-$1****$2')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

export function isAuthorizedBankEmailSender(sender: string | null | undefined): boolean {
  if (!sender || typeof sender !== 'string') return false;
  const angleMatch = sender.match(/<([^>]+)>/);
  const email = (angleMatch ? angleMatch[1] : sender).trim().toLowerCase();
  const atIdx = email.lastIndexOf('@');
  if (atIdx <= 0) return false;
  const domain = email.slice(atIdx + 1).trim();
  if (!domain) return false;
  return AUTHORIZED_BANK_EMAIL_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`));
}

export function extractAmountInPaise(text: string): { amountPaise: bigint; amountRupees: string } | null {
  const normalized = text.replace(/\s+/g, ' ').slice(0, MAX_SCAN_CHARS);
  // Remove available/closing balance phrases first so account balance is never mistaken for transaction amount
  const balanceStripped = normalized
    .replace(
      /(?:(?:avl|avail|available|tot|total|ledger|clear|curr|current|closing)(?:\s*(?:bal|balance|limit))?|bal|balance)\b[\s:=-]*(?:(?:rs\.?|inr|₹)\s*)?[\d,]+(?:\.\d{1,2})?/gi,
      ' '
    )
    .trim();

  const tryAmount = (raw: string | undefined): { amountPaise: bigint; amountRupees: string } | null => {
    if (!raw) return null;
    const clean = raw.replace(/,/g, '').trim();
    if (!/^\d{1,9}(?:\.\d{1,2})?$/.test(clean)) return null;
    try {
      const paise = rupeesToPaiseBigInt(clean);
      if (paise <= 0n) return null;
      const whole = paise / 100n;
      const frac = paise % 100n;
      return {
        amountPaise: paise,
        amountRupees: `${whole}.${frac.toString().padStart(2, '0')}`,
      };
    } catch {
      return null;
    }
  };

  const creditDirect =
    balanceStripped.match(
      /(?:credited\s*(?:with|by|for)?|received|deposit(?:ed)?)\s*[:=-]?\s*(?:(?:rs\.?|inr)|₹)\s*([\d,]+(?:\.\d{1,2})?)/i
    ) ||
    balanceStripped.match(
      /(?:(?:rs\.?|inr)|₹)\s*([\d,]+(?:\.\d{1,2})?)\s*(?:(?:has\s+been|is)\s+)?(?:credited|received|deposited)/i
    );
  const directParsed = tryAmount(creditDirect?.[1]);
  if (directParsed) return directParsed;

  const prefixMatch = balanceStripped.match(/(?:(?:rs\.?|inr)|₹)[\s:=-]*([\d,]+(?:\.\d{1,2})?)/i);
  const prefixParsed = tryAmount(prefixMatch?.[1]);
  if (prefixParsed) return prefixParsed;

  const suffixMatch = balanceStripped.match(/(?:^|[^\w.])([\d,]+(?:\.\d{1,2})?)[\s:=-]*(?:(?:rs\.?|inr)|₹)/i);
  const suffixParsed = tryAmount(suffixMatch?.[1]);
  if (suffixParsed) return suffixParsed;

  const creditNumMatch =
    balanceStripped.match(/(?:credited|received|deposit|cr)[\s\w:.-]{0,20}?([\d,]+(?:\.\d{1,2})?)/i) ||
    balanceStripped.match(/([\d,]+(?:\.\d{1,2})?)[\s\w:.-]{0,20}?(?:credited|received|deposit|cr)/i);
  return tryAmount(creditNumMatch?.[1] || creditNumMatch?.[2]);
}

function cleanExtractedUtrCandidate(raw: string): string {
  let clean = raw.trim().replace(/^[-_\/:]+|[-_\/:]+$/g, '').toUpperCase();
  // Strip trailing bank / channel suffixes attached to numeric UTR/RRN (e.g. "635180018301-ICICI")
  clean = clean.replace(/^(\d{8,24})[-_\/][A-Z][A-Z0-9_-]*$/, '$1');
  // Strip explicit trailing bank / rail token from alphanumeric UTR references
  clean = clean.replace(
    /-(?:ICICI|HDFC|SBI|AXIS|KOTAK|YESBANK|YESB|YES|PNB|BOB|IDFC|INDUS|FEDBNK|FEDERAL|CANARA|UNION|BARODA|PAYTM|PHONEPE|GPAY|BANK|UPI|IMPS|NEFT|RTGS|CR|DR)(?:_[A-Z0-9]+)?$/i,
    ''
  );
  return clean.replace(/[-_]+$/g, '');
}

export function extractBankIdentifiers(text: string): {
  utrNormalized: string | null;
  upiTrRef: string | null;
  senderVpa: string | null;
  receivingVpa: string | null;
  receivingAccountLast4: string | null;
} {
  const trMatch = text.match(/\b(YPI[A-Z0-9]{6,35})\b/i);
  const upiTrRef = trMatch ? trMatch[1].toUpperCase() : null;

  let utr: string | null = null;
  const utrPatterns = [
    /(?:upi\s*ref(?:erence)?\s*(?:no\.?|num|id)?|utr(?:\s*no\.?)?|rrn(?:\s*no\.?)?|txn\s*(?:id|ref|#)?|transaction\s*(?:id|ref)|ref(?:\.?\s*no\.?|\s*(?:no\.?|num|id)|\s*[:=#-]))\s*[:=#-]?\s*(?:is\s+)?([a-zA-Z0-9\-_]{6,35})/i,
    /\b(?:upi|imps|neft)[-\/:](?:[0-9]+\/|cr\/|p2[am]\/)?([a-zA-Z0-9\-_]{8,35})/i,
    /\b([0-9]{12})\b/,
  ];

  for (const pat of utrPatterns) {
    const match = text.match(pat);
    if (match?.[1]) {
      const candidate = cleanExtractedUtrCandidate(match[1]);
      if (candidate !== upiTrRef && /[0-9]/.test(candidate) && candidate.length >= 8) {
        utr = candidate;
        break;
      }
    }
  }

  if (upiTrRef && utr === upiTrRef) {
    const d12 = text.match(/\b([0-9]{12})\b/);
    utr = d12 ? d12[1] : null;
  }

  // Extract explicit receiving/destination VPA vs sender VPA
  const toVpaMatch = text.match(
    /(?:to\s+(?:vpa|upi(?:\s*id)?)|credited\s+to|in(?:to)?\s+(?:vpa|upi))\s*[:=-]?\s*([a-z0-9._-]{2,64}@[a-z0-9.-]{2,32})/i
  );
  const fromVpaMatch = text.match(
    /(?:from\s+(?:vpa|upi(?:\s*id)?|payer)?|by\s+(?:vpa)?|sender\s+vpa)\s*[:=-]?\s*(?:[a-z\s]{1,40}[(\[])?([a-z0-9._-]{2,64}@[a-z0-9.-]{2,32})/i
  );

  const receivingVpa = toVpaMatch?.[1] ? toVpaMatch[1].toLowerCase().replace(/[.,;]+$/, '') : null;
  const senderVpa = fromVpaMatch?.[1] ? fromVpaMatch[1].toLowerCase().replace(/[.,;]+$/, '') : null;

  const acctTailMatch = text.match(/(?:a\/c|account|acct)[\s:.-]*(?:[xX*]{2,12}|no\.?\s*[xX*]{0,12})?(\d{4})\b/i);
  const receivingAccountLast4 = acctTailMatch?.[1] || null;

  return {
    utrNormalized: utr,
    upiTrRef,
    senderVpa,
    receivingVpa,
    receivingAccountLast4,
  };
}

function resolveSenderOrBankName(sender: string | null | undefined, text: string): string | null {
  const cleanSender = typeof sender === 'string' ? sender.trim() : '';
  const combined = `${cleanSender} ${text}`.toUpperCase();
  for (const code of KNOWN_SENDER_CODES) {
    if (combined.includes(code)) return code;
  }
  if (!cleanSender) return null;
  if (cleanSender.includes('@')) {
    const domain = cleanSender.split('@')[1]?.replace(/>$/, '').trim();
    return domain ? domain.slice(0, 48) : null;
  }
  return cleanSender.slice(0, 32);
}

export function computeObservationFingerprint(input: {
  source: ObserverEvidenceSource;
  amountPaise: bigint;
  direction: TransactionDirection;
  utrNormalized?: string | null;
  upiTrRef?: string | null;
  senderOrBank?: string | null;
  observedAt: string;
}): string {
  const minuteBucket = input.observedAt.slice(0, 16); // YYYY-MM-DDTHH:MM
  const canonical = [
    input.source,
    input.direction,
    input.amountPaise.toString(),
    (input.utrNormalized || '').toUpperCase(),
    (input.upiTrRef || '').toUpperCase(),
    (input.senderOrBank || '').toUpperCase(),
    minuteBucket,
  ].join('|');
  return createHash('sha256').update(canonical).digest('hex');
}

export function parseTransactionNotification(input: {
  source: ObserverEvidenceSource;
  text: string;
  subject?: string | null;
  sender?: string | null;
  receivedAt?: Date | string | number | null;
  enforceBankDomain?: boolean;
}): ParseTransactionOutcome {
  const combined = [input.subject || '', input.text || '']
    .filter((s) => typeof s === 'string' && s.trim().length > 0)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SCAN_CHARS);

  if (!combined) {
    return { accepted: false, reason: 'EMPTY_MESSAGE' };
  }

  // Strictly reject OTPs, PINs, CVVs, verification codes immediately without storing them
  if (SENSITIVE_NON_PAYMENT_RE.test(combined)) {
    return { accepted: false, reason: 'IGNORED_OTP_OR_SENSITIVE' };
  }

  if (input.source === 'GMAIL' && input.enforceBankDomain !== false) {
    if (!isAuthorizedBankEmailSender(input.sender)) {
      return { accepted: false, reason: 'UNAUTHORIZED_SENDER_DOMAIN' };
    }
  }

  if (input.source === 'ANDROID_SMS' && input.sender && PERSONAL_PHONE_SENDER_RE.test(input.sender.trim())) {
    return { accepted: false, reason: 'IGNORED_NON_TRANSACTION' };
  }

  const hasKnownBankCode =
    typeof input.sender === 'string' &&
    KNOWN_SENDER_CODES.some((code) => input.sender!.toUpperCase().includes(code));

  if (!hasKnownBankCode && !BANK_OR_UPI_INDICATOR_RE.test(combined)) {
    return { accepted: false, reason: 'IGNORED_NON_TRANSACTION' };
  }

  // Reject failed/declined or outgoing debit alerts before credit check
  const failedRe = /\b(?:failed|declined|unsuccessful|reversed\s+back\s+due\s+to\s+failure|expired)\b/i;
  if (failedRe.test(combined)) {
    return { accepted: false, reason: 'IGNORED_DEBIT_OR_FAILED' };
  }

  const creditRe =
    /\b(?:credited|credit|received|deposit(?:ed)?|payment\s+received|money\s+received|upi\/cr|transferred\s+to\s+(?:your\s+)?(?:a\/c|account|wallet)|added\s+to\s+(?:your\s+)?(?:account|wallet))\b/i;
  const debitIdx = combined.search(
    /\b(?:debited|debit|withdrawn|deducted|spent|paid\s+(?:rs\.?|inr|₹)|sent\s+(?:rs\.?|inr|₹))\b/i
  );
  const creditIdx = combined.search(creditRe);
  if (debitIdx !== -1 && (creditIdx === -1 || debitIdx < creditIdx)) {
    return { accepted: false, reason: 'IGNORED_DEBIT_OR_FAILED' };
  }

  if (!creditRe.test(combined)) {
    return { accepted: false, reason: 'IGNORED_NON_TRANSACTION' };
  }

  const amount = extractAmountInPaise(combined);
  if (!amount) {
    return { accepted: false, reason: 'UNPARSEABLE_AMOUNT' };
  }

  const ids = extractBankIdentifiers(combined);
  const normalizedReceivedAt =
    typeof input.receivedAt === 'string' && /^\d{10,16}$/.test(input.receivedAt.trim())
      ? Number(input.receivedAt.trim())
      : input.receivedAt;
  const parsedDate = normalizedReceivedAt ? new Date(normalizedReceivedAt) : new Date();
  const observedAt = Number.isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString();
  const senderOrBank = resolveSenderOrBankName(input.sender, combined);

  const fingerprint = computeObservationFingerprint({
    source: input.source,
    amountPaise: amount.amountPaise,
    direction: 'CREDIT',
    utrNormalized: ids.utrNormalized,
    upiTrRef: ids.upiTrRef,
    senderOrBank,
    observedAt,
  });

  return {
    accepted: true,
    parsed: {
      amountPaise: amount.amountPaise,
      amountRupees: amount.amountRupees,
      direction: 'CREDIT',
      utrNormalized: ids.utrNormalized,
      upiTrRef: ids.upiTrRef,
      senderOrBank,
      senderVpa: ids.senderVpa,
      receivingVpa: ids.receivingVpa,
      receivingAccountLast4: ids.receivingAccountLast4,
      observedAt,
      redactedSnippet: redactSensitiveObservationText(combined),
      fingerprint,
    },
  };
}
