const REMINDER_MS = 15 * 60_000

/** Alert before paid admission fills up, and remind operators if the backlog persists. */
export function createPaymentHoldMonitor(limit: number, alert: (count: number) => void) {
  const milestones = [Math.ceil(limit / 4), Math.ceil(limit / 2), limit]
  let previous = 0
  let nextAlert = 0
  return (count: number, now = Date.now()): void => {
    const level = milestones.filter((threshold) => count >= threshold).length
    if (level > 0 && (level > previous || now >= nextAlert)) {
      nextAlert = now + REMINDER_MS
      alert(count)
    }
    previous = level
  }
}
