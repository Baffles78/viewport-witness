import { Router } from 'express'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
const root = join(dirname(fileURLToPath(import.meta.url)), '../../../samples/release-brief')
export function createReleaseBriefSampleRouter(): Router {
  const router = Router()
  const serve = (url: string, file: string, type?: string) =>
    router.get(url, (_req, res) => {
      res.setHeader('Content-Security-Policy', "default-src 'none'")
      res.setHeader('X-Content-Type-Options', 'nosniff')
      if (type) res.type(type)
      res.sendFile(join(root, file), (error) => {
        if (error && !res.headersSent) res.status(404).json({ error: 'sample_unavailable' })
      })
    })
  serve('/samples/release-brief/', 'preview.md', 'text/plain')
  serve('/samples/release-brief/preview.md', 'preview.md', 'text/plain')
  serve('/samples/release-brief/preview.json', 'preview.json')
  for (const version of ['broken', 'fixed'])
    for (const file of [
      'report.json',
      'phonePortrait.png',
      'phoneLandscape.png',
      'desktop.png',
      'annotations-phonePortrait.png',
      'annotations-phoneLandscape.png',
      'annotations-desktop.png',
    ])
      serve(`/samples/release-brief/${version}/${file}`, `${version}/${file}`)
  return router
}
