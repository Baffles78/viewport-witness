/** File-system errors that may pass on a retry; anything else about a report (missing, damaged, changed) is final. */
const TRANSIENT_READ_ERRORS = new Set(['EIO', 'EMFILE', 'ENFILE', 'EBUSY', 'EAGAIN', 'EINTR', 'ETIMEDOUT', 'ENOMEM'])

export function isTransientReadError(error: unknown): boolean {
  return TRANSIENT_READ_ERRORS.has((error as { code?: string } | null)?.code ?? '')
}
