export async function readJson(response: Response): Promise<Record<string, unknown>> {
  const limit = 2 * 1024 * 1024
  const body = response.body
  if (!body) throw new Error('No response body')
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > limit) {
          await reader.cancel()
          throw new Error('Response exceeds report limit')
        }
        chunks.push(value)
      }
    }
  } finally {
    reader.releaseLock()
  }
  const text = Buffer.concat(chunks).toString('utf8')
  const value: unknown = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Malformed response')
  return value as Record<string, unknown>
}
