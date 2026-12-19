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

it('restores Python 2 caches after extraction only for the same account and legacy build', async () => {
  const indexedDB = sharedMirror()
  const fetch = vi.fn(async () => Response.json({ saveDir: 'Game', files: [], lazy: [] }))
  async function launch(userId = 1, legacyBuild = 'b1') {
    const page = renpyRuntime({ userId, legacyBuild, fetch, indexedDB })
    await page.boot()
    await vi.waitFor(() => expect(page.runtime.startup.compiledMs).toBeDefined())
    const fs = page.window.FS
    expect(() => fs.stat('/game/cache/bytecode-27.rpyb')).toThrow()
    fs.writeFile('/game/chapter.rpy', new Uint8Array([0]))
    page.window.Module.print('Extracted in 1.2s')
    return page
  }
  const first = await launch()
  const adapter = '/game/00_omniplay_surface_capture'
  expect(new TextDecoder().decode(first.window.FS.readFile(adapter + '.rpy'))).toContain('post_init.append(install_surface_capture)')
  first.window.FS.writeFile(adapter + '.rpyc', new Uint8Array([99]))
  const files = ['cache/bytecode-27.rpyb', 'cache/pyanalysis.rpyb', 'cache/screens.rpyb', 'chapter.rpyc']
  files.forEach((name, i) => first.window.FS.writeFile('/game/' + name, new Uint8Array([i])))
  first.window.FS.writeFile('/game/other.rpyc', new Uint8Array([9]))
  first.window.presplashEnd()
  first.runDelayed(1000)
  await vi.waitFor(() => expect(first.window.console.log).toHaveBeenCalledWith('[renplay] stored legacy compiled files', 4))
  const second = await launch()
  expect(second.runtime.startup.compiledSource).toBe('local')
  expect(() => second.window.FS.stat(adapter + '.rpyc')).toThrow()
  files.forEach((name, i) => expect(Array.from(second.window.FS.readFile('/game/' + name))).toEqual([i]))
  expect((await launch(2)).runtime.startup.compiledFiles).toBe(0)
  expect((await launch(1, 'b2')).runtime.startup.compiledFiles).toBe(0)
})

it('seeds the server from an older local cache and reuses the download on another device', async () => {
  const pc = sharedMirror(), phone = sharedMirror()
  let bundle: Blob | undefined, downloads = 0
  const fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith('/boot')) return Response.json({ saveDir: 'Game', files: [], lazy: [] })
    if (init?.method === 'PUT') { bundle = init.body as Blob; return new Response(null, { status: 204 }) }
    downloads++
    return new Response(bundle)
  })
  async function launch(indexedDB: unknown, available?: boolean) {
    const legacyBundle = available === undefined ? undefined : { available, version: 'v1' }
    const page = renpyRuntime({ userId: 1, legacyBuild: 'b1', legacyBundle, indexedDB, fetch })
    await page.boot()
    await vi.waitFor(() => expect(page.runtime.startup.compiledMs).toBeDefined())
    page.window.Module.print('Extracted in 1.0s')
    return page
  }
  async function finish(page: Awaited<ReturnType<typeof launch>>) {
    page.window.presplashEnd()
    page.runDelayed(1000)
    await vi.waitFor(() => expect(page.window.console.log).toHaveBeenCalledWith('[renplay] stored legacy compiled files', 1))
  }
  const first = await launch(pc)
  first.window.FS.writeFile('/game/cache/bytecode-27.rpyb', new Uint8Array([5, 6]))
  await finish(first)
  expect(bundle).toBeUndefined()
  const upgraded = await launch(pc, false)
  upgraded.window.presplashEnd()
  upgraded.runDelayed(1000)
  await vi.waitFor(() => expect(bundle).toBeDefined())
  const fresh = await launch(phone, true)
  expect(fresh.runtime.startup.compiledSource).toBe('server')
  expect(Array.from(fresh.window.FS.readFile('/game/cache/bytecode-27.rpyb'))).toEqual([5, 6])
  await finish(fresh)
  expect((await launch(phone, true)).runtime.startup.compiledSource).toBe('local')
  expect(downloads).toBe(1)
  bundle = new Blob(['truncated'])
  expect((await launch(sharedMirror(), true)).runtime.startup.compiledSource).toBe('cold')
})
