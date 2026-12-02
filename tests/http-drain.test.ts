import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test } from 'vitest'
import { drainHttp } from '../src/http-drain.js'

test('an accepted request retains its resources until its response drains', async () => {
  let entered!: () => void
  let finish!: () => void
  const enteredRequest = new Promise<void>((resolve) => { entered = resolve })
  const finishRequest = new Promise<void>((resolve) => { finish = resolve })
  let resourcesOpen = true
  const server = createServer((_request, response) => {
    entered()
    void finishRequest.then(() => response.end(resourcesOpen ? 'resources open' : 'closed early'))
  })
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await listening
  const { port } = server.address() as AddressInfo
  const response = fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) })
  try {
    await enteredRequest
    const shutdown = drainHttp(server, async () => { resourcesOpen = false })
    expect(server.listening).toBe(false)
    expect(resourcesOpen).toBe(true)
    finish()
    expect(await (await response).text()).toBe('resources open')
    expect(await shutdown).toBe(true)
    expect(resourcesOpen).toBe(false)
  } finally {
    finish()
    server.closeAllConnections()
    if (server.listening) server.close()
  }
})

test('a stuck request cannot prevent shutdown cleanup indefinitely', async () => {
  let entered!: () => void
  const started = new Promise<void>((resolve) => { entered = resolve })
  const server = createServer(() => { entered() })
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await listening
  const { port } = server.address() as AddressInfo
  const response = fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) })
    .then(() => 'answered', () => 'closed')
  await started
  let released = false
  const result = await drainHttp(server, async () => { released = true }, 20)
  expect(result).toBe(false)
  expect(released).toBe(true)
  expect(await response).toBe('closed')
})
