// Self-hosted fonts, the small tab icon and the one script used by the public HTML pages.
// A fixed list, never a directory listing.
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Router } from 'express'

const assetsPath = join(dirname(fileURLToPath(import.meta.url)), '../../../assets')

const FILES: Record<string, string> = {
  'site.js': '1h',
  'icon-64.png': '30d',
  'fonts/archivo.woff2': '30d',
  'fonts/ibm-plex-mono.woff2': '30d',
}

export function createSiteAssetsRouter(): Router {
  const router = Router()
  for (const [file, maxAge] of Object.entries(FILES))
    router.get(`/assets/${file}`, (_req, res) => {
      res.sendFile(join(assetsPath, file), { maxAge })
    })
  return router
}
