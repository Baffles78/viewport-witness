import type { ReleaseManifest } from './release-check.js'

export function releaseJobId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value))
    throw new Error('Invalid accepted job identity')
  return value
}

/** Fixed route/body selection, bound by the runner's existing manifest hash and checkpoint. */
export function releaseProduct(manifest: ReleaseManifest) {
  const ids = manifest.baselineJobIds
  if (
    ids !== undefined &&
    (!Array.isArray(ids) ||
      ids.length !== manifest.pages.length ||
      ids.some(
        (id) => typeof id !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id),
      ))
  )
    throw new Error('Comparisons need one valid baseline job ID per page')
  return {
    kind: ids ? 'compare' : 'check',
    path: ids ? '/v1/compare' : '/v1/checks',
    body: (url: string, index: number) => ({
      url,
      ...(ids ? { baselineJobId: ids[index]!.toLowerCase() } : {}),
    }),
  }
}
