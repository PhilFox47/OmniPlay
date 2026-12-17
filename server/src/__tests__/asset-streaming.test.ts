import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { renpyRuntime, sharedMirror } from './runtime-browser.js'

const source = readFileSync(new URL('../../../runtime/renplay-asset-streaming.js', import.meta.url), 'utf8')

type RequestState = { readyState: number; status: number; statusText: string }
type Streaming = {
  depth: number
  warm(path: string, tick?: number): number
  variants(paths: string[]): number
  warming(paths: string[]): number
  request(path: string, foreground: boolean): number
  restore(path: string, foreground: boolean): number
  promote(path: string): void
  release(id: number): void
  status(id: number): RequestState
  snapshot(): Record<string, number>
  close(): void
}
type Request = { path: string; signal: AbortSignal; answer(response: Response): void; fail(error: Error): void }

function frame(navigator: Record<string, unknown> = {}, budget = 32) {
  const calls: Request[] = []
  const files = new Map<string, Uint8Array>()
  const fetch = vi.fn((url: string, init: RequestInit) => new Promise<Response>((answer, fail) => {
    const signal = init.signal!
    calls.push({ path: new URL(url).pathname, signal, answer, fail })
    signal.addEventListener('abort', () => fail(new Error('Aborted')), { once: true })
  }))
  const api = runInNewContext(source + '\nrenpyAssetStreaming(options)', {
    URL, AbortController, Uint8Array, Map, Promise,
    options: {
      base: 'https://renplay.test/g/game/b1/', navigator, budget, fetch,
      fs: () => ({
        stat: (path: string) => {
          if (!files.has(path)) throw Error('Not found')
          return {}
        },
        writeFile: (path: string, bytes: Uint8Array) => files.set(path, new Uint8Array(bytes)),
      }),
      delay: setTimeout, cancel: clearTimeout,
    },
  }) as Streaming
  const answer = (index: number, values = [1, 2, 3]) => calls[index]!.answer(new Response(new Uint8Array(values), {
    headers: { 'content-length': String(values.length) },
  }))
  const wait = async (count: number) => vi.waitFor(() => expect(calls).toHaveLength(count))
  const idle = async () => vi.waitFor(() => expect(api.snapshot().active).toBe(0))
  return { api, calls, files, answer, wait, idle, fetch }
}

describe('smart image streaming', () => {
  it('preloads bytes without writing files, then restores the original synchronously', async () => {
    const f = frame()
    expect(f.api.warm('images/scene #1.png')).toBe(1)
    expect(f.api.warm('images/scene #1.png')).toBe(0)
    await f.wait(1)
    expect(f.calls[0]!.path).toBe('/g/game/b1/game/images/scene%20%231.png')
    f.answer(0)
    await f.idle()
    expect(f.files.size).toBe(0)
    expect(f.api.restore('images/scene #1.png', true)).toBe(1)
    expect(f.files.get('/game/images/scene #1.png')).toEqual(new Uint8Array([1, 2, 3]))
    f.files.delete('/game/images/scene #1.png')
    expect(f.api.restore('images/scene #1.png', true)).toBe(1)
    expect(f.fetch).toHaveBeenCalledTimes(1)
    expect(f.api.snapshot()).toMatchObject({ cacheHits: 2, prefetchedHits: 1, bytes: 3 })
    f.api.close()
  })

  it('merges speculative and alias requests, completing each only after the file exists', async () => {
    const f = frame()
    f.api.warm('bg.png')
    const one = f.api.request('bg.png', false)
    const two = f.api.request('bg.png', true)
    expect(f.api.status(one).readyState).toBe(1)
    await f.wait(1)
    f.answer(0)
    await f.idle()
    expect(f.api.status(one)).toMatchObject({ readyState: 4, status: 200 })
    expect(f.api.status(two)).toMatchObject({ readyState: 4, status: 200 })
    expect(f.files.get('/game/bg.png')).toEqual(new Uint8Array([1, 2, 3]))
    expect(f.api.snapshot().deduplicated).toBe(2)
    f.api.release(one)
    f.api.release(two)
    f.api.close()
  })

  it('reserves mobile download slots and promotes a queued prediction above other predictions', async () => {
    const f = frame({ userAgent: 'iPhone' })
    expect(f.api.depth).toBe(48)
    f.api.warm('a.png')
    f.api.warm('b.png')
    f.api.warm('c.png')
    await f.wait(1)
    f.api.request('d.png', true)
    f.api.request('e.png', true)
    await f.wait(3)
    f.api.promote('c.png')
    expect(f.calls.map(r => r.path.split('/').pop())).toEqual(['a.png', 'd.png', 'e.png'])
    f.answer(1)
    await f.wait(4)
    expect(f.calls[3]!.path).toMatch(/c\.png$/)
    f.answer(0)
    f.answer(2)
    f.answer(3)
    await f.wait(5)
    expect(f.calls[4]!.path).toMatch(/b\.png$/)
    f.answer(4)
    await f.idle()
    f.api.close()
  })

  it('warms layers in parallel after a mobile transfer and leaves room for visible images', async () => {
    const f = frame({ platform: 'MacIntel', maxTouchPoints: 5 })
    for (const path of ['intro', 'body', 'face', 'background']) f.api.warm(path)
    await f.wait(1)
    f.answer(0)
    await f.wait(3)
    expect(f.api.warming(['intro', 'face'])).toBe(1)
    const id = f.api.request('visible', true)
    await f.wait(4)
    expect(f.calls[3]!.path).toMatch(/visible$/)
    f.answer(1)
    f.answer(2)
    f.answer(3)
    await f.wait(5)
    expect(f.api.status(id).status).toBe(200)
    f.answer(4)
    await f.idle()
    expect(f.api.warming(['intro', 'face'])).toBe(0)
    f.api.close()
  })

  it('buffers a long mobile sequence, then prioritizes a new branch and immediate draws', async () => {
    const f = frame({ userAgent: 'Android', deviceMemory: 8, connection: { effectiveType: '4g' } })
    for (let i = 0; i < 98; i++) expect(f.api.warm(String(i), 1)).toBe(1)
    expect(f.api.warm('overflow', 1)).toBe(0)
    await f.wait(2)
    expect(f.api.snapshot()).toMatchObject({ depth: 160, queued: 96, active: 2 })
    f.api.warm('50', 2)
    expect(f.api.warm('branch', 2)).toBe(1)
    f.answer(0)
    await f.wait(4)
    expect(f.calls.slice(2).map(c => c.path.split('/').pop())).toEqual(['50', 'branch'])
    f.answer(1)
    await f.wait(6)
    f.api.request('visible', true)
    await f.wait(7)
    expect(f.calls[6]!.path).toMatch(/visible$/)
    expect(f.api.snapshot()).toMatchObject({ buffered: 2, speculative: 4, active: 5 })
    expect(f.api.restore('0', true)).toBe(1)
    expect(f.api.snapshot().buffered).toBe(1)
    f.api.close()
    await f.idle()
  })

  it('uses device limits for depth and starts cautiously on estimated 3G', () => {
    for (const [nav, depth] of [
      [{ deviceMemory: 8 }, 256], [{ deviceMemory: 4 }, 48],
      [{ connection: { effectiveType: '3g' } }, 256], [{ connection: { effectiveType: '2g' } }, 32],
    ] as const) {
      const f = frame(nav)
      expect(f.api.depth).toBe(depth)
      if ('connection' in nav && nav.connection.effectiveType === '3g') expect(f.api.snapshot().speculative).toBe(1)
      if (depth === 32) expect(f.api.warm('image')).toBe(0)
      f.api.close()
    }
  })

  it('keeps Android lookahead with coarse RAM or CPU reports and warms alternatives last', async () => {
    for (const hardware of [{ deviceMemory: 4 }, { hardwareConcurrency: 2 }]) {
      const f = frame({ userAgent: 'Android', ...hardware })
      expect(f.api.snapshot()).toMatchObject({ depth: 160, queueLimit: 96 })
      expect(f.api.variants(['a', 'b', 'c', 'c', '../unsafe'])).toBe(3)
      f.api.request('visible', true)
      f.api.warm('c', 1)
      await f.wait(2)
      expect(f.calls.map(c => c.path.split('/').pop())).toEqual(['visible', 'c'])
      f.answer(0)
      f.answer(1)
      await f.wait(3)
      expect(f.calls[2]!.path).toMatch(/a$/)
      f.answer(2)
      await f.wait(4)
      f.answer(3)
      await f.idle()
      expect(f.api.restore('b', true)).toBe(1)
      expect(f.api.snapshot()).toMatchObject({ variantBytes: 6, variantHits: 1 })
      f.api.close()
    }
  })

  it('skips extra alternatives outside Android, on small devices and on restricted connections', () => {
    for (const nav of [{}, { userAgent: 'Android', deviceMemory: 2 },
      { userAgent: 'Android', connection: { saveData: true } },
      { userAgent: 'Android', connection: { effectiveType: '2g' } }]) {
      const f = frame(nav)
      expect(f.api.variants(['a', 'b'])).toBe(0)
      f.api.close()
    }
  })

  it('buffers streamed predictions without a content length only up to the byte limit', async () => {
    const f = frame({}, 3)
    f.api.warm('small')
    f.api.warm('large')
    await f.wait(2)
    f.calls[0]!.answer(new Response(new Uint8Array(3)))
    f.calls[1]!.answer(new Response(new Uint8Array(4)))
    await f.idle()
    expect(f.api.snapshot()).toMatchObject({ cacheBytes: 3, cacheEntries: 1 })
    expect(f.api.restore('small', true)).toBe(1)
    expect(f.api.warming(['large'])).toBe(0)
    expect(f.api.restore('large', true)).toBe(0)
    f.api.close()
  })

  it('bounds cache bytes, evicts least-recently-used entries, and respects files made by the game', async () => {
    const f = frame({}, 6)
    for (const [index, path] of ['a.png', 'b.png', 'c.png'].entries()) {
      if (index === 2) {
        expect(f.api.restore('a.png', true)).toBe(1)
        f.files.delete('/game/a.png')
      }
      f.api.warm(path)
      await f.wait(index + 1)
      f.answer(index)
      await f.idle()
    }
    expect(f.api.snapshot()).toMatchObject({ cacheBytes: 6, cacheEntries: 2 })
    expect(f.api.restore('b.png', true)).toBe(0)
    f.files.set('/game/a.png', new Uint8Array([99]))
    expect(f.api.restore('a.png', true)).toBe(0)
    expect(f.files.get('/game/a.png')).toEqual(new Uint8Array([99]))
    f.api.close()
    expect(f.api.snapshot().cacheBytes).toBe(0)
  })

  it('retries temporary native failures without blocking the engine, but not permanent errors', async () => {
    const f = frame()
    const first = f.api.request('retry.png', true)
    await f.wait(1)
    f.calls[0]!.answer(new Response('busy', { status: 503 }))
    expect(f.api.status(first).readyState).toBe(1)
    await f.wait(2)
    f.answer(1)
    await f.idle()
    expect(f.api.status(first).status).toBe(200)
    expect(f.api.snapshot().retries).toBe(1)
    const missing = f.api.request('missing.png', true)
    await f.wait(3)
    f.calls[2]!.answer(new Response('missing', { status: 404 }))
    await f.idle()
    expect(f.api.status(missing)).toMatchObject({ readyState: 4, status: 404 })
    expect(f.files.has('/game/missing.png')).toBe(false)
    expect(f.fetch).toHaveBeenCalledTimes(3)
    f.api.close()
  })

  it('does not warm oversized images or more images when data saving is enabled', async () => {
    const f = frame({}, 6)
    f.api.warm('large.png')
    await f.wait(1)
    f.answer(0, [1, 2, 3, 4, 5, 6, 7])
    await f.idle()
    expect(f.api.snapshot().cacheBytes).toBe(0)
    const id = f.api.request('large.png', true)
    await f.wait(2)
    f.answer(1, [1, 2, 3, 4, 5, 6, 7])
    await f.idle()
    expect(f.api.status(id).status).toBe(200)
    expect(f.files.get('/game/large.png')).toHaveLength(7)
    f.api.close()

    const saver = frame({ connection: { saveData: true } })
    expect(saver.api.depth).toBe(32)
    expect(saver.api.warm('a.png')).toBe(0)
    expect(saver.api.request('../other/game.png', true)).toBe(-1)
    expect(saver.api.request('a\\b.png', true)).toBe(-1)
    saver.api.close()
  })

  it('never shares bytes between frames and discards requests when the frame signs out', async () => {
    const a = frame()
    a.api.warm('image.png')
    await a.wait(1)
    a.answer(0)
    await a.idle()
    const b = frame()
    expect(b.api.restore('image.png', true)).toBe(0)
    b.api.request('image.png', true)
    await b.wait(1)
    b.api.close()
    expect(b.calls[0]!.signal.aborted).toBe(true)
    await b.idle()
    expect(b.api.snapshot().cacheBytes).toBe(0)
    a.api.close()
  })
})

it('installs the compatible Python adapter after the first frame without rebuilding a game', async () => {
  const page = renpyRuntime({
    userId: 1, indexedDB: sharedMirror(), fetch: async () => new Response(JSON.stringify({ files: [] })),
  })
  page.window.AbortController = AbortController
  page.window.renpy_exec = vi.fn(async () => true)
  page.window.__renplayLate()
  page.window.presplashEnd()
  await vi.waitFor(() => expect(page.runtime.assets().installed).toBe(true))
  expect(page.window.renpy_exec.mock.calls.some(([code]: [string]) =>
    code.includes('__renplayAssetStreaming') && code.includes('loader.file_open_callbacks') && code.includes('_omniplay_prediction.__dict__'))).toBe(true)
})
