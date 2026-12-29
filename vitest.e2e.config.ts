import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    testTimeout: 180000,
    hookTimeout: 60000,
    include: ['tests/e2e.test.ts', 'tests/interaction-observations.e2e.ts', 'tests/page-checks.e2e.ts', 'tests/evidence-enrichment.e2e.ts', 'tests/browser-coverage.e2e.ts', 'tests/visible-selector-count.e2e.ts', 'tests/capture-readiness.e2e.ts', 'tests/public-pages.e2e.ts', 'tests/legal-page.e2e.ts', 'tests/launch-check.e2e.ts', 'tests/paid-network.e2e.ts', 'tests/wrong-page.e2e.ts'],
    exclude: ['node_modules', 'dist'],
  },
})
