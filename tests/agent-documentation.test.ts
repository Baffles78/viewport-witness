import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { CLIENT_VERSION } from '../src/client-distribution.js'
import { toolCatalog } from '../src/discovery/descriptor.js'

const read = (path: string) => readFileSync(path, 'utf8')

it('lists every tool once with the published default price in the plugin skill', async () => {
  const keys = [
    'PRICE_USDC',
    'VERIFY_PRICE_USDC',
    'COMPARE_PRICE_USDC',
    'EXTRACT_PRICE_USDC',
    'SECURITY_PRICE_USDC',
  ]
  for (const key of keys) vi.stubEnv(key, undefined)
  const catalog = await import('../src/config.js')
    .then(({ config }) => toolCatalog(config))
    .finally(() => vi.unstubAllEnvs())
  const rows = read('plugin/viewport-witness/SKILL.md')
    .split('\n')
    .filter((line) => line.startsWith('| `'))
  expect(rows).toHaveLength(catalog.length)
  for (const { name, priceUsdc } of catalog) {
    const price = priceUsdc === null ? 'Free' : '$' + priceUsdc + ' USDC'
    expect(rows.filter((row) => row.startsWith('| `' + name + '` | ' + price + ' |'))).toHaveLength(
      1,
    )
  }
})

it('links to the pinned client and distinguishes its engine from the service', () => {
  const service = JSON.parse(read('package.json'))
  const client = JSON.parse(read('client/package.json'))
  expect(client.version).toBe(CLIENT_VERSION)
  for (const file of ['README.md', 'docs/AGENT-CLIENT.md']) {
    expect(read(file)).toContain('/releases/tag/client-v' + CLIENT_VERSION)
    expect(read(file)).toContain('Node.js ' + service.engines.node.slice(2))
  }
  expect(read('README.md')).toContain('Node.js ' + client.engines.node.slice(2))
})
