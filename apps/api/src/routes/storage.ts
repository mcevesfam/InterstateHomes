import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { DEFAULT_SYSTEM_SETTINGS, canAccess } from '@interstate/shared';
import { demoStore } from '../data/demo-store.js';
import { getDb } from '../db/client.js';
import { systemSettings } from '../db/schema/index.js';
import { isUsingDemoStore } from '../security/auth-plugin.js';
import {
  downloadBufferFromStorage,
  getStorageProvider,
  isSafeStorageKey,
  sanitizeFileName,
  uploadBufferToStorage,
  validateAllowedMimeType,
  validateUploadSize,
  verifyMockStorageSignature,
} from '../services/storage.js';

const MOCK_UPLOAD_CAP_MB = 50;

async function getMaxPlanUploadMb(): Promise<number> {
  if (isUsingDemoStore()) {
    return demoStore.settings.maxPlanUploadMb;
  }
  const db = getDb();
  const [row] = await db
    .select({ maxPlanUploadMb: systemSettings.maxPlanUploadMb })
    .from(systemSettings)
    .where(eq(systemSettings.id, 'default'))
    .limit(1);
  return row?.maxPlanUploadMb ?? DEFAULT_SYSTEM_SETTINGS.maxPlanUploadMb;
}

export async function registerStorageRoutes(app: FastifyInstance) {
  app.put(
    '/api/storage/mock-upload',
    {
      bodyLimit: MOCK_UPLOAD_CAP_MB * 1024 * 1024,
      schema: {
        tags: ['Storage'],
        summary: 'Mock binary PUT upload endpoint when GCS/S3 is not configured',
      },
    },
    async (request, reply) => {
      if (getStorageProvider() !== 'mock') {
        return reply.status(404).send({
          error: 'MockStorageDisabled',
          message: 'Mock storage upload is only enabled when storage provider is mock.',
        });
      }

      if (!request.actor?.authenticated) {
        return reply.status(401).send({
          error: 'Unauthorized',
          message: 'Authentication required.',
        });
      }

      const canUpload =
        canAccess(request.actor.role, 'plans:intake') ||
        canAccess(request.actor.role, 'quotes:issue') ||
        canAccess(request.actor.role, 'quotes:respond_own') ||
        canAccess(request.actor.role, 'compliance:review') ||
        canAccess(request.actor.role, 'compliance:upload_own');
      if (!canUpload) {
        return reply.status(403).send({ error: 'Forbidden' });
      }

      const query = request.query as { key?: unknown; exp?: unknown; sig?: unknown };
      const key = typeof query.key === 'string' ? query.key.trim() : '';
      if (!isSafeStorageKey(key)) {
        return reply.status(400).send({
          error: 'InvalidStorageKey',
          message: 'A valid storage key without path traversal is required.',
        });
      }

      const exp = typeof query.exp === 'string' ? query.exp.trim() : '';
      const sig = typeof query.sig === 'string' ? query.sig.trim() : '';
      if (!verifyMockStorageSignature('upload', key, exp, sig)) {
        return reply.status(403).send({
          error: 'InvalidOrExpiredSignature',
          message: 'Mock upload URL signature is missing, invalid, or expired.',
        });
      }

      const rawContentType = String(request.headers['content-type'] ?? '');
      const normalizedContentType = rawContentType.split(';')[0]?.trim().toLowerCase() ?? '';
      if (!validateAllowedMimeType(normalizedContentType)) {
        return reply.status(400).send({
          error: 'UnsupportedMediaType',
          message:
            'Only PDF, PNG, JPEG, and WebP files are allowed (application/pdf, image/png, image/jpeg, image/webp).',
        });
      }

      if (!Buffer.isBuffer(request.body) || request.body.length === 0) {
        return reply.status(400).send({
          error: 'EmptyUploadBody',
          message: 'A non-empty binary file payload is required.',
        });
      }

      const configuredMaxMb = Math.min(await getMaxPlanUploadMb(), MOCK_UPLOAD_CAP_MB);
      const maxMb =
        key.startsWith('compliance/') || key.includes('/quotes/')
          ? Math.min(configuredMaxMb, 25)
          : configuredMaxMb;
      try {
        validateUploadSize(request.body.length, maxMb);
      } catch (err) {
        return reply.status(413).send({
          error: 'PayloadTooLarge',
          message: err instanceof Error ? err.message : 'File exceeds maximum upload size.',
        });
      }

      await uploadBufferToStorage(key, request.body, normalizedContentType);

      return reply.status(200).send({
        ok: true,
        storageKey: key,
        contentType: normalizedContentType,
        fileSizeBytes: request.body.length,
      });
    }
  );

  app.get(
    '/api/storage/mock-download',
    {
      schema: {
        tags: ['Storage'],
        summary: 'Mock binary GET download endpoint when GCS/S3 is not configured',
      },
    },
    async (request, reply) => {
      if (getStorageProvider() !== 'mock') {
        return reply.status(404).send({
          error: 'MockStorageDisabled',
          message: 'Mock storage download is only enabled when storage provider is mock.',
        });
      }

      if (!request.actor?.authenticated) {
        return reply.status(401).send({
          error: 'Unauthorized',
          message: 'Authentication required.',
        });
      }

      if (request.actor.role === 'homeowner') {
        return reply.status(403).send({ error: 'Forbidden' });
      }

      const query = request.query as {
        key?: unknown;
        exp?: unknown;
        sig?: unknown;
        filename?: unknown;
        download?: unknown;
      };
      const key = typeof query.key === 'string' ? query.key.trim() : '';
      if (!isSafeStorageKey(key)) {
        return reply.status(400).send({
          error: 'InvalidStorageKey',
          message: 'A valid storage key without path traversal is required.',
        });
      }

      const exp = typeof query.exp === 'string' ? query.exp.trim() : '';
      const sig = typeof query.sig === 'string' ? query.sig.trim() : '';
      if (!verifyMockStorageSignature('download', key, exp, sig)) {
        return reply.status(403).send({
          error: 'InvalidOrExpiredSignature',
          message: 'Mock download URL signature is missing, invalid, or expired.',
        });
      }

      const stored = await downloadBufferFromStorage(key);
      if (!stored) {
        return reply.status(404).send({
          error: 'FileNotFound',
          message: 'Requested file was not found in mock storage.',
        });
      }

      const rawName =
        typeof query.filename === 'string' && query.filename.trim()
          ? query.filename
          : key.split('/').pop() || 'file';
      const safeName = sanitizeFileName(rawName);
      const isAttachment = query.download === '1' || query.download === 'true';

      reply.header('Content-Type', stored.contentType);
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header(
        'Content-Disposition',
        `${isAttachment ? 'attachment' : 'inline'}; filename="${safeName}"`
      );
      return reply.send(stored.buffer);
    }
  );
}
