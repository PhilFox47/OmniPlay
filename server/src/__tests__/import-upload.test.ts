import { rm } from 'node:fs/promises'
import type { Request, Response } from 'express'
import { expect, it, vi } from 'vitest'
import { saveImport } from '../saves/import-upload.js'
import { HttpError } from '../util/paths.js'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, rm: vi.fn(actual.rm) }
})

it('retains the import budget during cleanup but releases it before reporting a rejected upload', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const cleanup = vi.mocked(rm)
  cleanup.mockImplementation(async (...args) => { await gate; return actual.rm(...args) })
  const rejected = new HttpError(400, 'Invalid archive')
  const handler = saveImport('files', async () => { throw rejected })
  const req = { get: () => undefined, headers: {} } as unknown as Request
  const res = {} as Response
  const first = vi.fn(), second = vi.fn(), third = vi.fn()
  const pending = [handler(req, res, first), handler(req, res, second)]
  try {
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(2))
    expect(first).not.toHaveBeenCalled()
    expect(second).not.toHaveBeenCalled()
    await handler(req, res, third)
    expect(third).toHaveBeenCalledWith(expect.objectContaining({ status: 429 }))
  } finally {
    release()
    await Promise.all(pending)
    cleanup.mockRestore()
  }
  expect(first).toHaveBeenCalledWith(rejected)
  expect(second).toHaveBeenCalledWith(rejected)
  const retry = vi.fn()
  await handler(req, res, retry)
  expect(retry).toHaveBeenCalledWith(rejected)
})
