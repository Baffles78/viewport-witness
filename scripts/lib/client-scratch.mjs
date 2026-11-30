import { promises as fs } from 'node:fs'
import path from 'node:path'

export async function withClientScratch(output, prefix, run) {
  // This helper owns only the unique staging directory it creates, not the output folder.
  const parent = await fs.realpath(output)
  const dir = await fs.mkdtemp(path.join(parent, prefix))
  let owner
  let keep = false
  try {
    owner = await fs.lstat(dir, { bigint: true })
    return await run(dir, () => {
      keep = true
    })
  } finally {
    if (keep) {
      console.warn(`Client scratch retained because a process may still be using it: ${dir}`)
    } else {
      try {
        const current = await fs.lstat(dir, { bigint: true })
        const relative = path.relative(parent, await fs.realpath(dir))
        if (
          !owner ||
          !current.isDirectory() ||
          current.isSymbolicLink() ||
          owner.ino !== current.ino ||
          owner.dev !== current.dev ||
          relative !== path.basename(dir) ||
          !relative.startsWith(prefix)
        )
          throw new Error('scratch ownership or location changed')
        await fs.rm(dir, { recursive: true, force: false })
      } catch (error) {
        if (error.code !== 'ENOENT')
          console.warn(`Client scratch retained at ${dir}: ${error.message}`)
      }
    }
  }
}
