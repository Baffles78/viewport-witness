import express from 'express'
import http from 'http'
import { afterEach, describe, expect, it } from 'vitest'
import { createInfoRouter } from '../src/api/routes/info.js'
import { makeConfig, makeRunner, makeStore } from './helpers/info-server.js'

const open: http.Server[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
})

async function ready(sandbox: 'on' | 'off' | 'unknown') {
  const app = express()
  app.use(createInfoRouter(makeStore(), makeRunner(sandbox), makeConfig()))
  const server = http.createServer(app)
  open.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  const response = await fetch(`http://127.0.0.1:${port}/ready`)
  return { status: response.status, body: await response.json() as Record<string, unknown> }
}

describe('/ready browser sandbox', () => {
  it('reports the sandbox on', async () => {
    expect(await ready('on')).toEqual({ status: 200, body: expect.objectContaining({ browserSandbox: 'on' }) })
  })

  it('makes the auto fallback visible instead of silent', async () => {
    expect((await ready('off')).body).toMatchObject({ ready: true, browserSandbox: 'off' })
  })
})
