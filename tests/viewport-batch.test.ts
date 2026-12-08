import { expect, it, vi } from 'vitest'
import { runViewportBatch } from '../src/worker/viewport-batch.js'

const { checkViewport } = vi.hoisted(() => ({ checkViewport: vi.fn() }))
vi.mock('../src/worker/browser.js', () => ({ runViewportCheck: checkViewport }))

it('does not finish aborted viewport work while another worker is still cleaning up', async () => {
  const controller = new AbortController()
  let finishSlow!: () => void
  const slow = new Promise<void>((resolve) => {
    finishSlow = resolve
  })
  checkViewport.mockReset()
  checkViewport.mockImplementationOnce(
    () =>
      new Promise<void>((_resolve, reject) => {
        controller.signal.addEventListener('abort', () => reject(new Error('cancelled')), {
          once: true,
        })
      }),
  )
  checkViewport.mockImplementationOnce(() => slow)
  const store = { recordScreenshot: vi.fn() }
  const result = runViewportBatch(
    {} as Parameters<typeof runViewportBatch>[0],
    store as unknown as Parameters<typeof runViewportBatch>[1],
    'unused',
    'job-id',
    'https://example.com',
    controller.signal,
    [],
  )
  const settled = vi.fn()
  void result.then(settled, settled)
  controller.abort()
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(settled).not.toHaveBeenCalled()
  expect(checkViewport).toHaveBeenCalledTimes(2)
  finishSlow()
  await expect(result).rejects.toThrow('job_aborted')
  expect(store.recordScreenshot).not.toHaveBeenCalled()
})
