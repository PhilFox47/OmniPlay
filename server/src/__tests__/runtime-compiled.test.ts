import { expect, it, vi } from 'vitest'
import { renpyRuntime, sharedMirror } from './runtime-browser.js'

it('restores compiled files together, refreshes changed versions and ignores truncated bundles', async () => {
  let stored: Response | undefined
  const storage = { open: async () => ({
    match: async () => stored?.clone(),
    put: async (_key: string, value: Response) => { stored = value },
  }) }
  const indexedDB = sharedMirror()
  const launch = async (version: string) => {
    const caches = ['screens.rpyb', 'bytecode-312.rpyb', 'rpyc/chapter.rpyc'].map(name => ({ name, v: version }))
    const fetch = vi.fn(async (url: unknown) => {
      if (String(url).endsWith('/boot')) return Response.json({ saveDir: 'Game', files: [], lazy: [] })
      return new Response(String(url).includes('screens') ? 'a' : 'bc')
    })
    const page = renpyRuntime({ userId: 1, fetch, indexedDB, compiled: { storage, version, caches } })
    await page.boot()
    expect(Array.from(page.window.FS.readFile('/game/cache/screens.rpyb'))).toEqual([97])
    expect(Array.from(page.window.FS.readFile('/game/cache/bytecode-312.rpyb'))).toEqual([98, 99])
    page.window.FS.writeFile('/game/chapter.rpy', new Uint8Array([0]))
    page.window.Module.print('Loading script')
    expect(Array.from(page.window.FS.readFile('/game/chapter.rpyc'))).toEqual([98, 99])
    return fetch.mock.calls.filter(([url]) => String(url).startsWith('cache/')).length
  }
  expect(await launch('1')).toBe(3)
  expect(await launch('1')).toBe(0)
  expect(await launch('2')).toBe(3)
  stored = new Response('bad', { headers: { 'x-version': '2' } })
  expect(await launch('2')).toBe(3)
  expect(await launch('2')).toBe(0)
})
