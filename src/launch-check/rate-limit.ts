const WINDOW_MS = 10 * 60_000
const MAX_KEYS = 4096

export class LaunchRateLimit {
  private window = -1
  private readonly counts = new Map<string, number>()

  take(key: string, limit: number, now = Date.now()): boolean {
    const window = Math.floor(now / WINDOW_MS)
    if (this.window !== window) {
      this.window = window
      this.counts.clear()
    }
    const count = this.counts.get(key)
    if (count === undefined && this.counts.size >= MAX_KEYS) return false
    if ((count ?? 0) >= limit) return false
    this.counts.set(key, (count ?? 0) + 1)
    return true
  }
}
