import { describe, it, expect, afterEach } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { createReleaseBriefSampleRouter } from '../src/api/routes/release-brief-sample.js'
let server: Server | undefined
afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()))
  server = undefined
})
describe('free saved release brief', () => {
  it('contains labelled synthetic evidence and saved screenshot links, without a payment claim', () => {
    const sample = JSON.parse(readFileSync('samples/release-brief/preview.json', 'utf8'))
    expect(sample).toMatchObject({
      synthetic: true,
      liveAssessment: false,
      onChainPayments: 0,
      walletsCreated: 0,
      signaturesCreated: 0,
      productionCalls: 0,
    })
    expect(sample.before.decision).toBe('failed')
    expect(sample.after.decision).toBe('no_blockers_observed')
    expect(sample.after.repairReview.resolved.length).toBeGreaterThan(0)
    expect(sample.notice).toContain('Not customer evidence')
    for (const action of sample.before.actions)
      for (const evidence of action.evidence) {
        expect(evidence.screenshot).toMatch(/^\/samples\/release-brief\/broken\//)
        expect(existsSync(path.join('.', evidence.screenshot))).toBe(true)
      }
  })
  it('serves only fixed demonstration assets, with readable text and no active content', async () => {
    const app = express()
    app.use(createReleaseBriefSampleRouter())
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>((r) => server!.once('listening', r))
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const preview = await fetch(base + '/samples/release-brief/')
    expect(preview.status).toBe(200)
    expect(preview.headers.get('content-type')).toContain('text/plain')
    expect(preview.headers.get('content-security-policy')).toBe("default-src 'none'")
    expect(await preview.text()).toContain('synthetic')
    const json = await fetch(base + '/samples/release-brief/preview.json')
    expect(json.status).toBe(200)
    expect((await json.json()).liveAssessment).toBe(false)
    expect(
      (await fetch(base + '/samples/release-brief/fixed/annotations-desktop.png')).status,
    ).toBe(404)
    const image = await fetch(base + '/samples/release-brief/fixed/phonePortrait.png')
    expect(image.status).toBe(200)
    expect(image.headers.get('content-type')).toContain('image/png')
    expect((await fetch(base + '/samples/release-brief/arbitrary-file.json')).status).toBe(404)
  })
})
