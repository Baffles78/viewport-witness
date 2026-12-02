import type { Server } from 'node:http'

/** Keep the request dependencies alive until every accepted request has drained. */
export async function drainHttp(server: Server, releaseResources: () => Promise<void>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error)
      else resolve()
    })
  })
  await releaseResources()
}
