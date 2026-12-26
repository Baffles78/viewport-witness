import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { startServer, servers, makeConfig } from './helpers/info-server.js'

interface ServerManifest {
  name: string
  description: string
  version: string
}

describe('official MCP Registry manifest', () => {
  it('keeps Registry-bounded fields valid', () => {
    const manifest = JSON.parse(readFileSync('server.json', 'utf8')) as ServerManifest
    expect(manifest.name).toBe('io.github.Baffles78/viewport-witness')
    expect(manifest.version).toBe('0.2.3')
    expect(manifest.description).toBe(
      'Website QA, assertions, visual comparison, Markdown extraction and passive security checks via x402.',
    )
    expect(manifest.description.length).toBeLessThanOrEqual(100)
  })
})

describe('served registry manifest', () => {
  it('/.well-known/mcp.json matches server.json name, description and version', async () => {
    const manifest = JSON.parse(readFileSync('server.json', 'utf8')) as ServerManifest
    const { port } = await startServer(makeConfig())
    const served = (await (await fetch(`http://127.0.0.1:${port}/.well-known/mcp.json`)).json()) as ServerManifest
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
    expect(served.name).toBe(manifest.name)
    expect(served.description).toBe(manifest.description)
    expect(served.version).toBe(manifest.version)
  })
})
