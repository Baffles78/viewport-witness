import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { withClientScratch } from './client-scratch.mjs'

test('removes only its own scratch on success and on ordinary failure', async () => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'vw-scratch-test-'))
  try {
    const tarball = path.join(root, 'release.tgz')
    await fs.writeFile(tarball, 'release evidence')
    let finished
    let rejected
    const originalError = new Error('original smoke failure')
    await withClientScratch(root, 'smoke-', async (neighbor) => {
      await fs.writeFile(path.join(neighbor, 'running'), 'neighbor')
      const result = await withClientScratch(root, 'smoke-', async (dir) => {
        finished = dir
        await fs.mkdir(path.join(dir, 'cache'))
        await fs.writeFile(path.join(dir, 'cache', 'package'), 'rebuildable')
        return 42
      })
      assert.equal(result, 42)
      await assert.rejects(
        withClientScratch(root, 'stage-', async (dir) => {
          rejected = dir
          await fs.writeFile(path.join(dir, 'fixture'), 'rebuildable')
          throw originalError
        }),
        (error) => error === originalError,
      )
      await assert.rejects(fs.access(finished), { code: 'ENOENT' })
      await assert.rejects(fs.access(rejected), { code: 'ENOENT' })
      assert.equal(await fs.readFile(path.join(neighbor, 'running'), 'utf8'), 'neighbor')
      assert.equal(await fs.readFile(tarball, 'utf8'), 'release evidence')
    })
  } finally {
    // The individual files and dirs are removed by their owners, not by a tree sweep.
    await fs.unlink(path.join(root, 'release.tgz'))
    await fs.rmdir(root)
  }
})

test('keeps scratch on uncertain worker shutdown and preserves the failure', async () => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'vw-scratch-test-'))
  let retained
  try {
    await assert.rejects(
      withClientScratch(root, 'smoke-', async (dir, keep) => {
        retained = dir
        keep()
        throw new Error('worker timed out')
      }),
      /worker timed out/,
    )
    assert.ok((await fs.stat(retained)).isDirectory())
  } finally {
    if (retained) await fs.rmdir(retained)
    await fs.rmdir(root)
  }
})
