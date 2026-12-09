export type PublicError = {
  code: string;
  message: string;
  requestId: string;
  details?: unknown;
};

const SAFE_FAILURE =
  'The operation could not be completed. No success receipt was issued.';
const SERVICE_UNAVAILABLE = new Set(['queue_full', 'recovery_required', 'closed', 'mail_busy', 'mail_unavailable']);

export function classifyError(
  error: unknown,
  requestId: string,
): { status: number; body: { error: PublicError } } {
  const err = error as {
    status?: number;
    statusCode?: number;
    code?: string;
    message?: string;
  };
  const status = err.status ?? err.statusCode ?? 500;
  const safeStatus = status >= 400 && status <= 599 ? status : 500;
  if (safeStatus === 503 && err.code && SERVICE_UNAVAILABLE.has(err.code))
    return {
      status: 503,
      body: {
        error: {
          code: err.code,
          message: err.message || 'The service is unavailable. Retry this request shortly.',
          requestId,
        },
      },
    };
  const code =
    safeStatus >= 500
      ? 'internal_error'
      : err.code || (safeStatus === 400 ? 'invalid_request' : 'internal_error');
  const message = safeStatus >= 500 ? SAFE_FAILURE : err.message || 'The request was refused';
  return { status: safeStatus, body: { error: { code, message, requestId } } };
}
