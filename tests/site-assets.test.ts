import http from 'node:http'
import { readFileSync } from 'node:fs'
import express from 'express'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSiteAssetsRouter } from '../src/api/routes/site-assets.js'
import { deploymentGuide, deploymentGuideHtml } from '../src/deployment-guide.js'

describe('site assets', () => {
  let server: http.Server
  let base: string
  beforeAll(async () => {
    server = http.createServer(express().use(createSiteAssetsRouter()))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  })
  afterAll(() => new Promise((resolve) => server.close(resolve)))

  it('serves the script and fonts with a type nosniff accepts and a cache lifetime', async () => {
    for (const [path, type, cache] of [
      ['/assets/site.js', 'javascript', 'public, max-age=3600'],
      ['/assets/icon-64.png', 'image/png', 'public, max-age=2592000'],
      ['/assets/fonts/archivo.woff2', 'font/woff2', 'public, max-age=2592000'],
      ['/assets/fonts/ibm-plex-mono.woff2', 'font/woff2', 'public, max-age=2592000'],
    ] as const) {
      const res = await fetch(base + path)
      expect(res.status, path).toBe(200)
      expect(res.headers.get('content-type'), path).toContain(type)
      expect(res.headers.get('cache-control'), path).toBe(cache)
    }
  })

  it('serves nothing else from the assets folder', async () => {
    for (const path of [
      '/assets/',
      '/assets/fonts/',
      '/assets/fonts/OFL-Archivo.txt',
      '/assets/..%2fpackage.json',
    ])
      expect((await fetch(base + path)).status, path).toBe(404)
  })

  it('ships every asset the pages and the image need', () => {
    expect(readFileSync('Dockerfile', 'utf8')).toMatch(/COPY \S+ assets\/ \.\/assets\//)
    for (const html of [
      readFileSync('agents.html', 'utf8'),
      readFileSync('samples/release-demo/index.html', 'utf8'),
      readFileSync('samples/example/index.html', 'utf8'),
      deploymentGuideHtml(deploymentGuide()),
    ])
      for (const [, path] of html.matchAll(/["(](\/assets\/[^")]+)/g))
        expect([
          '/assets/site.js',
          '/assets/icon-64.png',
          '/assets/fonts/archivo.woff2',
          '/assets/fonts/ibm-plex-mono.woff2',
        ]).toContain(path)
  })
})
