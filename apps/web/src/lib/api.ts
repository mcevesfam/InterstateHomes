import type { UserRole } from '@interstate/shared';
import { recordNetworkEvent } from './telemetry';

function generateRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function buildApiUrl(path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  const apiPath =
    normalized.startsWith('/api/') || normalized === '/api' ? normalized : `/api${normalized}`;

  // Server-side callers (if any) hit the internal API directly; browser callers always
  // use same-origin /api/* routed through Next.js runtime proxy (zero CORS, single image).
  if (typeof window === 'undefined') {
    const origin = (
      process.env.API_INTERNAL_URL ||
      process.env.NEXT_PUBLIC_API_URL ||
      'http://localhost:4000'
    ).replace(/\/+$/, '');
    return `${origin}${apiPath}`;
  }

  return apiPath;
}

function formatFieldLabel(field: string): string {
  return field
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .replace(/^./, (c) => c.toUpperCase());
}

function formatValidationDetails(details: unknown): string | null {
  if (!details || typeof details !== 'object') return null;
  const d = details as {
    fieldErrors?: Record<string, string[] | undefined>;
    formErrors?: string[];
  };
  const parts: string[] = [];

  if (Array.isArray(d.formErrors)) {
    for (const msg of d.formErrors) {
      if (typeof msg === 'string' && msg.trim()) {
        parts.push(msg.trim());
      }
    }
  }

  if (d.fieldErrors && typeof d.fieldErrors === 'object') {
    for (const [field, errs] of Object.entries(d.fieldErrors)) {
      if (Array.isArray(errs) && errs.length > 0) {
        const cleaned = errs.filter((e): e is string => typeof e === 'string' && e.trim().length > 0);
        if (cleaned.length > 0) {
          parts.push(`${formatFieldLabel(field)}: ${cleaned.join(', ')}`);
        }
      }
    }
  }

  return parts.length > 0 ? parts.join(' · ') : null;
}

export interface ApiError extends Error {
  status: number;
  data?: Record<string, unknown>;
}

export function isReauthRequiredError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const apiErr = err as Partial<ApiError>;
  return apiErr.status === 401 && apiErr.data?.error === 'ReauthRequired';
}

function buildDemoHeaders(
  headers: HeadersInit | undefined,
  role: UserRole,
  subCompanyId: string
): { requestHeaders: Headers; requestId: string; isBrowser: boolean } {
  const requestHeaders = new Headers(headers);
  if (!requestHeaders.has('x-demo-role')) {
    requestHeaders.set('x-demo-role', role);
  }
  if (!requestHeaders.has('x-demo-sub-id')) {
    requestHeaders.set('x-demo-sub-id', subCompanyId);
  }
  const isBrowser = typeof window !== 'undefined';
  const requestId =
    requestHeaders.get('x-request-id') || (isBrowser ? generateRequestId() : '');
  if (requestId && !requestHeaders.has('x-request-id')) {
    requestHeaders.set('x-request-id', requestId);
  }
  return { requestHeaders, requestId, isBrowser };
}

async function parseErrorResponse(res: Response): Promise< { message: string; errCode: string; errBody: Record<string, unknown> } > {
  const errBody = (await res.json().catch(() => ({ message: res.statusText }))) as Record<
    string,
    unknown
  >;
  const errCode = typeof errBody.error === 'string' ? errBody.error : '';
  const rawMessage = typeof errBody.message === 'string' ? errBody.message.trim() : '';
  const validationSummary = formatValidationDetails(errBody.details);

  let message: string;
  if (rawMessage && validationSummary) {
    message = `${rawMessage} (${validationSummary})`;
  } else if (validationSummary) {
    message = validationSummary;
  } else if (rawMessage) {
    message = rawMessage;
  } else if (errCode) {
    message = errCode;
  } else {
    message = 'API request failed';
  }

  return { message, errCode, errBody };
}

function extractFilenameFromContentDisposition(header: string | null): string | null {
  if (!header) return null;
  const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ''));
    } catch {
      // fall through to standard filename match
    }
  }
  const plainMatch = /filename="?([^";]+)"?/i.exec(header);
  return plainMatch?.[1]?.trim() || null;
}

function isSameOriginApiUrl(url: string): boolean {
  if (url.startsWith('/api/')) return true;
  if (typeof window !== 'undefined' && url.startsWith(`${window.location.origin}/api/`)) {
    return true;
  }
  return false;
}

async function performApiRequest(
  path: string,
  options: RequestInit & { role?: UserRole; subCompanyId?: string } = {},
  { setJsonContentType }: { setJsonContentType: boolean }
): Promise<Response> {
  const { role = 'estimator_approver', subCompanyId = 'sub-red-cliffs', headers, ...rest } = options;

  const { requestHeaders, requestId, isBrowser } = buildDemoHeaders(headers, role, subCompanyId);
  if (
    setJsonContentType &&
    rest.body !== undefined &&
    !(rest.body instanceof FormData) &&
    !requestHeaders.has('Content-Type')
  ) {
    requestHeaders.set('Content-Type', 'application/json');
  }

  const startMs = isBrowser ? performance.now() : 0;
  const method = (rest.method ?? 'GET').toUpperCase();
  const targetUrl = buildApiUrl(path);

  let res: Response;
  try {
    res = await fetch(targetUrl, {
      ...rest,
      credentials: 'include',
      headers: requestHeaders,
      cache: 'no-store',
    });
  } catch (err) {
    if (isBrowser) {
      recordNetworkEvent({
        timestamp: new Date().toISOString(),
        requestId: requestId || 'network-error',
        method,
        path,
        status: 0,
        durationMs: Math.round(performance.now() - startMs),
        ok: false,
        errorMessage: err instanceof Error ? err.message : 'Network failure',
      });
    }
    throw err;
  }

  const durationMs = isBrowser ? Math.round(performance.now() - startMs) : 0;
  const echoedRequestId = res.headers.get('x-request-id') || requestId || 'unknown';

  if (!res.ok) {
    const { message, errCode, errBody } = await parseErrorResponse(res);

    if (isBrowser) {
      const normalizedPath = (path.split('?')[0] ?? '').replace(/\/+$/, '');
      const isExpectedChallenge =
        res.status === 422 ||
        (res.status === 401 &&
          (errCode === 'ReauthRequired' ||
            errBody?.error === 'ReauthRequired' ||
            normalizedPath.endsWith('/sign') ||
            normalizedPath.endsWith('/approve')));

      if (!isExpectedChallenge) {
        recordNetworkEvent({
          timestamp: new Date().toISOString(),
          requestId: echoedRequestId,
          method,
          path,
          status: res.status,
          durationMs,
          ok: false,
          errorMessage: message,
        });
      }

      if (res.status === 401 && (errCode === 'SessionExpired' || errCode === 'SessionTimeout')) {
        window.dispatchEvent(new Event('interstate:session-expired'));
      }
    }

    throw Object.assign(new Error(message), {
      status: res.status,
      data: errBody,
    }) as ApiError;
  }

  if (isBrowser) {
    recordNetworkEvent({
      timestamp: new Date().toISOString(),
      requestId: echoedRequestId,
      method,
      path,
      status: res.status,
      durationMs,
      ok: true,
    });
  }

  return res;
}

export async function apiFetch<T>(
  path: string,
  options: RequestInit & { role?: UserRole; subCompanyId?: string } = {}
): Promise<T> {
  const res = await performApiRequest(path, options, { setJsonContentType: true });

  if (res.status === 204) {
    return undefined as T;
  }

  return res.json() as Promise<T>;
}

export async function downloadApiFile(
  path: string,
  fallbackFileName: string,
  options: RequestInit & { role?: UserRole; subCompanyId?: string } = {}
): Promise<void> {
  const res = await performApiRequest(path, options, { setJsonContentType: false });

  const blob = await res.blob();
  if (typeof document !== 'undefined') {
    const resolvedName =
      extractFilenameFromContentDisposition(res.headers.get('content-disposition')) ||
      fallbackFileName;
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = resolvedName;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }
}

export async function uploadFileToPresignedUrl(
  uploadUrl: string,
  file: Blob | File,
  options: {
    contentType?: string;
    role?: UserRole;
    subCompanyId?: string;
    signal?: AbortSignal;
  } = {}
): Promise<void> {
  const isMockSameOrigin = isSameOriginApiUrl(uploadUrl);
  const contentType =
    options.contentType ||
    (file instanceof File && file.type ? file.type : '') ||
    (file.type || 'application/octet-stream');

  if (isMockSameOrigin) {
    const { role = 'estimator_approver', subCompanyId = 'sub-red-cliffs' } = options;
    const { requestHeaders, requestId, isBrowser } = buildDemoHeaders(
      { 'Content-Type': contentType },
      role,
      subCompanyId
    );
    const startMs = isBrowser ? performance.now() : 0;
    const targetUrl = buildApiUrl(uploadUrl);
    const res = await fetch(targetUrl, {
      method: 'PUT',
      body: file,
      credentials: 'include',
      headers: requestHeaders,
      signal: options.signal,
    });
    const durationMs = isBrowser ? Math.round(performance.now() - startMs) : 0;
    const echoedRequestId = res.headers.get('x-request-id') || requestId || 'unknown';
    if (!res.ok) {
      const { message, errBody } = await parseErrorResponse(res);
      if (isBrowser) {
        recordNetworkEvent({
          timestamp: new Date().toISOString(),
          requestId: echoedRequestId,
          method: 'PUT',
          path: uploadUrl.split('?')[0] || uploadUrl,
          status: res.status,
          durationMs,
          ok: false,
          errorMessage: message,
        });
      }
      throw Object.assign(new Error(message), {
        status: res.status,
        data: errBody,
      }) as ApiError;
    }
    if (isBrowser) {
      recordNetworkEvent({
        timestamp: new Date().toISOString(),
        requestId: echoedRequestId,
        method: 'PUT',
        path: uploadUrl.split('?')[0] || uploadUrl,
        status: res.status,
        durationMs,
        ok: true,
      });
    }
    return;
  }

  // External GCS/S3 signed URL: never forward credentials or internal demo headers
  const res = await fetch(uploadUrl, {
    method: 'PUT',
    body: file,
    credentials: 'omit',
    headers: {
      'Content-Type': contentType,
    },
    signal: options.signal,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    throw Object.assign(new Error(text || `Upload failed with HTTP ${res.status}`), {
      status: res.status,
    }) as ApiError;
  }
}

export function formatCurrency(cents: number | null | undefined): string {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) return '—';
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 0,
  }).format(cents / 100);
}

export function formatCurrencyExact(cents: number | null | undefined): string {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) return '—';
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(cents / 100);
}
