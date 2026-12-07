import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const ENCRYPTED_PREFIX = 'enc:v1:';
const ENCRYPTED_FORMAT_RE = /^enc:v1:([0-9a-f]{24}):([0-9a-f]{32}):([0-9a-f]+)$/;
const HEX_KEY_RE = /^[0-9a-f]{64}$/i;

export class MerchantCredentialCryptoError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(message: string, code = 'MERCHANT_CREDENTIAL_CRYPTO_ERROR', statusCode = 500) {
    super(message);
    this.name = 'MerchantCredentialCryptoError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function normalizeEncryptionKeyHex(rawKey: string | undefined | null): string {
  const clean = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!HEX_KEY_RE.test(clean)) {
    throw new MerchantCredentialCryptoError(
      'PAYMENT_CREDENTIALS_ENCRYPTION_KEY must be a 64-character hex string (32 bytes for AES-256-GCM).',
      'INVALID_CREDENTIALS_ENCRYPTION_KEY'
    );
  }
  return clean.toLowerCase();
}

export function resolveConfiguredEncryptionKeys(overrideKeyHex?: string): {
  primaryKeyHex: string;
  previousKeyHexes: string[];
} {
  const primaryRaw = overrideKeyHex ?? process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY;
  if (!primaryRaw || !primaryRaw.trim()) {
    throw new MerchantCredentialCryptoError(
      'PAYMENT_CREDENTIALS_ENCRYPTION_KEY is not configured; per-merchant credential storage is disabled (fail-closed).',
      'MISSING_CREDENTIALS_ENCRYPTION_KEY'
    );
  }

  const primaryKeyHex = normalizeEncryptionKeyHex(primaryRaw);
  const prevRaw = process.env.PAYMENT_CREDENTIALS_ENCRYPTION_KEY_PREVIOUS || '';
  const previousKeyHexes: string[] = [];
  for (const part of prevRaw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    previousKeyHexes.push(normalizeEncryptionKeyHex(trimmed));
  }

  return { primaryKeyHex, previousKeyHexes };
}

export function isEncryptedSecretFormat(value: string | null | undefined): boolean {
  return typeof value === 'string' && ENCRYPTED_FORMAT_RE.test(value.trim());
}

/**
 * Encrypts a merchant API credential or webhook signing secret using AES-256-GCM.
 * Format: `enc:v1:<iv_hex_24>:<authTag_hex_32>:<cipher_hex>`
 */
export function encryptMerchantSecret(plaintext: string, masterKeyHex?: string): string {
  const clean = typeof plaintext === 'string' ? plaintext.trim() : '';
  if (!clean || clean.length < 16) {
    throw new MerchantCredentialCryptoError(
      'Merchant credential or webhook secret must be at least 16 characters.',
      'WEAK_MERCHANT_SECRET',
      400
    );
  }

  const { primaryKeyHex } = resolveConfiguredEncryptionKeys(masterKeyHex);
  const key = Buffer.from(primaryKeyHex, 'hex');
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });

  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${ENCRYPTED_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts a stored `enc:v1:...` secret using primary key with fallback to configured previous keys.
 * Fails closed on any integrity/authentication tag mismatch.
 */
export function decryptMerchantSecret(encryptedPayload: string, masterKeyHex?: string): string {
  const cleanPayload = typeof encryptedPayload === 'string' ? encryptedPayload.trim() : '';
  const match = ENCRYPTED_FORMAT_RE.exec(cleanPayload);
  if (!match) {
    throw new MerchantCredentialCryptoError(
      'Stored credential does not match expected enc:v1 encrypted payload format.',
      'INVALID_ENCRYPTED_PAYLOAD'
    );
  }

  const { primaryKeyHex, previousKeyHexes } = resolveConfiguredEncryptionKeys(masterKeyHex);
  const candidateKeys = [primaryKeyHex, ...previousKeyHexes];
  const iv = Buffer.from(match[1], 'hex');
  const authTag = Buffer.from(match[2], 'hex');
  const cipherText = Buffer.from(match[3], 'hex');

  for (const keyHex of candidateKeys) {
    try {
      const decipher = createDecipheriv(ALGORITHM, Buffer.from(keyHex, 'hex'), iv, {
        authTagLength: AUTH_TAG_LENGTH,
      });
      decipher.setAuthTag(authTag);
      const decrypted = Buffer.concat([decipher.update(cipherText), decipher.final()]).toString('utf8');
      if (decrypted) return decrypted;
    } catch {
      // Try next rotation key
    }
  }

  throw new MerchantCredentialCryptoError(
    'Unable to decrypt stored merchant credential with configured encryption keys.',
    'CREDENTIAL_DECRYPTION_FAILED'
  );
}

/**
 * Extracts non-secret key identifier from `yp_live_<keyId>.<secret>` or `yp_test_<keyId>.<secret>`.
 */
export function extractYoupiKeyId(apiKey: string | null | undefined): string | null {
  if (typeof apiKey !== 'string') return null;
  const trimmed = apiKey.trim();
  const match = /^(yp_(?:live|test)_[A-Za-z0-9_-]+)\.[A-Za-z0-9._-]+$/.exec(trimmed);
  if (match) return match[1];
  return null;
}

export function validateYoupiApiKeyFormat(apiKey: string | null | undefined): string {
  const clean = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!/^yp_(?:live|test)_[A-Za-z0-9_-]{4,}\.[A-Za-z0-9._-]{16,}$/.test(clean)) {
    throw new MerchantCredentialCryptoError(
      'Invalid YouPI merchant API key format; expected yp_live_<keyId>.<secret> or yp_test_<keyId>.<secret>.',
      'INVALID_YOUPI_API_KEY_FORMAT',
      400
    );
  }
  return clean;
}

export function validateYoupiWebhookSecretFormat(secret: string | null | undefined): string {
  const clean = typeof secret === 'string' ? secret.trim() : '';
  if (clean.length < 24 || /^yp_(?:live|test)_/.test(clean)) {
    throw new MerchantCredentialCryptoError(
      'Webhook signing secret must be dedicated (at least 24 characters and distinct from yp_* API keys).',
      'INVALID_WEBHOOK_SECRET_FORMAT',
      400
    );
  }
  return clean;
}
