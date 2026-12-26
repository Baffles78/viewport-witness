type PollAction = { stop?: true; reason?: string; delay: number }

export function releasePollAction(body: Record<string, unknown>, interval: number): PollAction {
  const delay = typeof body.retryAfterSeconds === 'number' && Number.isInteger(body.retryAfterSeconds)
    && body.retryAfterSeconds > 0 && body.retryAfterSeconds <= 300 ? Math.max(interval, body.retryAfterSeconds * 1000) : interval
  const outcome = body.paymentOutcome
  const confirmed = outcome === 'not_charged' ? ' The payment was not charged.'
    : outcome === 'settled' ? ' The payment was settled.' : ''
  if (body.error === 'report_unavailable' && body.nextAction === 'stop') {
    return { stop: true, delay, reason: 'The report is permanently unavailable.' + confirmed
      + ' Contact support with this job ID and do not repay.' }
  }
  if (body.status === 'failed') {
    if (body.nextAction !== 'poll_same_job')
      return { stop: true, delay, reason: 'The job failed permanently.' + confirmed + ' Keep this job ID and do not repay.' }
    const releasing = outcome === 'releasing' ? ' Its payment is being released and will not be collected.' : confirmed
    return { delay, reason: 'The check failed.' + releasing + ' Final status is not confirmed yet. Keep this job ID and do not repay.' }
  }
  if (body.error === 'report_temporarily_unavailable')
    return { delay, reason: 'The report could not be read just now; keep polling the same job.' + confirmed }
  if (body.status === 'payment_pending')
    return { delay, reason: 'Payment is being confirmed. Keep this job ID and do not repay.' }
  if (body.status === 'retryable')
    return { delay, reason: 'The worker is recovering the same job; retain its ID and do not repay.' }
  return { delay }
}
