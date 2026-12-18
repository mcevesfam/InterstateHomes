import crypto from 'node:crypto';
import path from 'node:path';
import { S3Client, GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Storage } from '@google-cloud/storage';

const DEFAULT_EXPIRES_SECONDS = 300; // 5-minute private expiring links (Section 4.3)

export const ALLOWED_UPLOAD_MIME_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
]);

export const mockBufferStore = new Map<string, { buffer: Buffer; contentType: string }>();

export function sanitizeFileName(name: string): string {
  const base = path.posix.basename(name.replace(/\\/g, '/'));
  const cleaned = base
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '')
    .slice(0, 160);
  return cleaned.length > 0 ? cleaned : 'file';
}

export function validateAllowedMimeType(mime: string): boolean {
  const normalized = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  return ALLOWED_UPLOAD_MIME_TYPES.has(normalized);
}

export function isSafeStorageKey(key: string): boolean {
  if (!key || key.length > 500) return false;
  if (key.includes('\0') || key.includes('\\') || key.startsWith('/')) return false;
  if (key.includes('..')) return false;
  const segments = key.split('/');
  return segments.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

export function hasValidStorageKeyPrefix(key: string, expectedPrefix: string): boolean {
  if (!expectedPrefix || expectedPrefix.includes('..') || expectedPrefix.includes('\\')) {
    return false;
  }
  return isSafeStorageKey(key) && key.startsWith(expectedPrefix);
}

function getMockStorageSigningSecret(): string {
  const configured =
    process.env.SESSION_SECRET?.trim() || process.env.APP_ENCRYPTION_KEY?.trim();
  if (configured) return configured;
  const allowFallback =
    process.env.DEMO_MODE === 'true' ||
    process.env.NODE_ENV === 'test' ||
    (!process.env.DATABASE_URL?.trim() && process.env.NODE_ENV !== 'production');
  if (!allowFallback) {
    throw new Error(
      'SESSION_SECRET or APP_ENCRYPTION_KEY must be configured for storage URL signing.'
    );
  }
  return 'dev-mock-storage-hmac-secret-change-me';
}

export function signMockStorageOperation(
  action: 'upload' | 'download',
  storageKey: string,
  expiresAtEpochSec: number
): string {
  return crypto
    .createHmac('sha256', getMockStorageSigningSecret())
    .update(`${action}:${storageKey}:${expiresAtEpochSec}`)
    .digest('hex');
}

export function verifyMockStorageSignature(
  action: 'upload' | 'download',
  storageKey: string,
  expParam: string,
  sigParam: string
): boolean {
  if (!expParam || !sigParam) return false;
  const exp = Number(expParam);
  if (!Number.isInteger(exp) || exp < Math.floor(Date.now() / 1000)) {
    return false;
  }
  const expected = signMockStorageOperation(action, storageKey, exp);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(sigParam, 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

let gcsStorageSingleton: Storage | null = null;

function getGcsStorage(): Storage | null {
  if (!process.env.GCS_BUCKET) {
    return null;
  }
  if (!gcsStorageSingleton) {
    // Uses Cloud Run Workload Identity / Application Default Credentials (zero static keys).
    gcsStorageSingleton = new Storage();
  }
  return gcsStorageSingleton;
}

function getS3Client(): S3Client | null {
  if (!process.env.S3_BUCKET || !process.env.S3_ACCESS_KEY_ID || !process.env.S3_SECRET_ACCESS_KEY) {
    return null;
  }
  return new S3Client({
    region: process.env.S3_REGION ?? 'us-west-2',
    endpoint: process.env.S3_ENDPOINT || undefined,
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
    },
  });
}

export function getStorageProvider(): 'gcs' | 's3' | 'mock' {
  if (process.env.GCS_BUCKET) return 'gcs';
  if (process.env.S3_BUCKET && process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY) {
    return 's3';
  }
  return 'mock';
}

export function validateUploadSize(fileSizeBytes: number, maxMb = 250): void {
  const maxBytes = maxMb * 1024 * 1024;
  if (fileSizeBytes > maxBytes) {
    throw new Error(`File exceeds maximum allowed size of ${maxMb} MB.`);
  }
}

export async function getPresignedUploadUrl(
  storageKey: string,
  contentType = 'application/pdf',
  expiresIn = DEFAULT_EXPIRES_SECONDS
): Promise<{ url: string; storageKey: string; expiresIn: number }> {
  const gcs = getGcsStorage();
  if (gcs) {
    const [url] = await gcs
      .bucket(process.env.GCS_BUCKET!)
      .file(storageKey)
      .getSignedUrl({
        version: 'v4',
        action: 'write',
        expires: Date.now() + expiresIn * 1000,
        contentType,
      });
    return { url, storageKey, expiresIn };
  }

  const client = getS3Client();
  if (!client) {
    const exp = Math.floor(Date.now() / 1000) + expiresIn;
    const sig = signMockStorageOperation('upload', storageKey, exp);
    return {
      url: `/api/storage/mock-upload?key=${encodeURIComponent(storageKey)}&exp=${exp}&sig=${encodeURIComponent(sig)}`,
      storageKey,
      expiresIn,
    };
  }
  const command = new PutObjectCommand({
    Bucket: process.env.S3_BUCKET!,
    Key: storageKey,
    ContentType: contentType,
  });
  const url = await getSignedUrl(client, command, { expiresIn });
  return { url, storageKey, expiresIn };
}

export async function getPresignedDownloadUrl(
  storageKey: string,
  expiresIn = DEFAULT_EXPIRES_SECONDS
): Promise<{ url: string; expiresIn: number }> {
  const gcs = getGcsStorage();
  if (gcs) {
    const [url] = await gcs
      .bucket(process.env.GCS_BUCKET!)
      .file(storageKey)
      .getSignedUrl({
        version: 'v4',
        action: 'read',
        expires: Date.now() + expiresIn * 1000,
      });
    return { url, expiresIn };
  }

  const client = getS3Client();
  if (!client) {
    const exp = Math.floor(Date.now() / 1000) + expiresIn;
    const sig = signMockStorageOperation('download', storageKey, exp);
    return {
      url: `/api/storage/mock-download?key=${encodeURIComponent(storageKey)}&exp=${exp}&sig=${encodeURIComponent(sig)}`,
      expiresIn,
    };
  }
  const command = new GetObjectCommand({
    Bucket: process.env.S3_BUCKET!,
    Key: storageKey,
  });
  const url = await getSignedUrl(client, command, { expiresIn });
  return { url, expiresIn };
}

export async function uploadBufferToStorage(
  storageKey: string,
  buffer: Buffer,
  contentType: string
): Promise<{ provider: 'gcs' | 's3' | 'mock'; storageKey: string }> {
  const gcs = getGcsStorage();
  if (gcs) {
    await gcs.bucket(process.env.GCS_BUCKET!).file(storageKey).save(buffer, {
      contentType,
      resumable: false,
    });
    return { provider: 'gcs', storageKey };
  }

  const client = getS3Client();
  if (client) {
    await client.send(
      new PutObjectCommand({
        Bucket: process.env.S3_BUCKET!,
        Key: storageKey,
        Body: buffer,
        ContentType: contentType,
      })
    );
    return { provider: 's3', storageKey };
  }

  mockBufferStore.set(storageKey, { buffer, contentType });
  return { provider: 'mock', storageKey };
}

export class StorageObjectTooLargeError extends Error {
  readonly sizeBytes: number;
  readonly maxBytes: number;

  constructor(sizeBytes: number, maxBytes: number) {
    super(`Stored file (${sizeBytes} bytes) exceeds maximum allowed size of ${maxBytes} bytes.`);
    this.name = 'StorageObjectTooLargeError';
    this.sizeBytes = sizeBytes;
    this.maxBytes = maxBytes;
  }
}

export async function downloadBufferFromStorage(
  storageKey: string,
  opts?: { maxBytes?: number }
): Promise<{ buffer: Buffer; contentType: string } | null> {
  const gcs = getGcsStorage();
  if (gcs) {
    try {
      const file = gcs.bucket(process.env.GCS_BUCKET!).file(storageKey);
      const [meta] = await file.getMetadata();
      const sizeBytes = meta.size !== undefined ? Number(meta.size) : NaN;
      if (opts?.maxBytes !== undefined && Number.isFinite(sizeBytes) && sizeBytes > opts.maxBytes) {
        throw new StorageObjectTooLargeError(sizeBytes, opts.maxBytes);
      }
      const [buffer] = await file.download();
      return {
        buffer,
        contentType:
          typeof meta.contentType === 'string' ? meta.contentType : 'image/png',
      };
    } catch (err) {
      if (err instanceof StorageObjectTooLargeError) throw err;
      return null;
    }
  }

  const client = getS3Client();
  if (client) {
    try {
      if (opts?.maxBytes !== undefined) {
        const head = await client.send(
          new HeadObjectCommand({
            Bucket: process.env.S3_BUCKET!,
            Key: storageKey,
          })
        );
        if (head.ContentLength !== undefined && head.ContentLength > opts.maxBytes) {
          throw new StorageObjectTooLargeError(head.ContentLength, opts.maxBytes);
        }
      }
      const res = await client.send(
        new GetObjectCommand({
          Bucket: process.env.S3_BUCKET!,
          Key: storageKey,
        })
      );
      if (
        opts?.maxBytes !== undefined &&
        res.ContentLength !== undefined &&
        res.ContentLength > opts.maxBytes
      ) {
        throw new StorageObjectTooLargeError(res.ContentLength, opts.maxBytes);
      }
      if (!res.Body) return null;
      const bytes = await res.Body.transformToByteArray();
      return {
        buffer: Buffer.from(bytes),
        contentType: res.ContentType ?? 'image/png',
      };
    } catch (err) {
      if (err instanceof StorageObjectTooLargeError) throw err;
      return null;
    }
  }

  const mockEntry = mockBufferStore.get(storageKey);
  if (!mockEntry) return null;
  if (opts?.maxBytes !== undefined && mockEntry.buffer.byteLength > opts.maxBytes) {
    throw new StorageObjectTooLargeError(mockEntry.buffer.byteLength, opts.maxBytes);
  }
  return {
    buffer: mockEntry.buffer,
    contentType: mockEntry.contentType,
  };
}
