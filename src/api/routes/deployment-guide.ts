import { randomUUID } from 'node:crypto'
import { Router } from 'express'
import type { Config } from '../../config.js'
import type { JobStore } from '../../db.js'
import { acquisitionSource } from '../../deployment-attribution.js'
import { deploymentGuide, deploymentGuideHtml } from '../../deployment-guide.js'
import { quickstartRunHash } from '../../quickstart-attribution.js'
import { growthSource } from '../../growth.js'
import { ga4CspSources, ga4OptedOut } from '../../ga4.js'

export function createDeploymentGuideRouter(store: JobStore, cfg: Config): Router {
  const router = Router()
  router.get('/quickstart', (req, res) => {
    const analytics = !ga4OptedOut(req)
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" +
        (analytics ? ga4CspSources() : ''),
    )
    res.vary('Accept')
    const journey = req.method === 'GET' && req.query.tracking === undefined ? randomUUID() : undefined
    const guide = deploymentGuide(journey)
    res.once('finish', () => {
      try {
        if (res.statusCode === 200 && journey)
          store.demand.startGuide(
            quickstartRunHash(journey),
            acquisitionSource(req.get('referer'), req.query.source),
            growthSource(req.headers['x-viewportwitness-source']),
            cfg.PAYMENT_MODE,
          )
      } catch {
        /* Optional measurement cannot break a guide response. */
      }
    })
    if (req.accepts(['html', 'json']) === 'json') res.json(guide)
    else res.type('html').send(deploymentGuideHtml(guide, analytics))
  })
  return router
}
