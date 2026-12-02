import type { Server } from 'node:http'

/** Keep the request dependencies alive until every accepted request has drained. */
export async function drainHttp(server: Server, releaseResources: () => Promise<void>, timeoutMs = 90_000): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<boolean>((resolve, reject) => {
      timer = setTimeout(() => {
        resolve(false)
        server.closeAllConnections()
      }, timeoutMs)
      timer.unref()
      server.close((error) => {
        if (error) reject(error)
        else resolve(true)
      })
    })
  } finally {
    clearTimeout(timer)
    await releaseResources()
  }
}
