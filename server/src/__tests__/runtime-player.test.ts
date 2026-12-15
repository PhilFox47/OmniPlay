import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import request from 'supertest'
import { describe, expect, it } from 'vitest'
import { createApp } from '../app.js'
import { loadConfig } from '../config.js'

/** A game page's window in a frame, with just enough of the browser for the shared part. */
function page(stored: Record<string, string> = {}) {
  const listeners: Record<string, Array<(e: unknown) => void>> = {}
  const sent: Array<Record<string, unknown>> = []
  const parent = { postMessage: (msg: Record<string, unknown>) => sent.push(msg) }
  class AudioNode {
    connected: unknown[] = []
    connect(target: unknown) { this.connected.push(target); return target }
    disconnect() {}
  }
  class AudioDestinationNode extends AudioNode {
    context = { createGain: () => Object.assign(new AudioNode(), { gain: { value: -1 } }) }
  }
  const window: Record<string, unknown> = {
    __renplay: {}, parent, location: { origin: 'http://renplay.test' },
    localStorage: { getItem: (k: string) => stored[k] ?? null },
    addEventListener: (type: string, f: (e: unknown) => void) => (listeners[type] ??= []).push(f),
    AudioNode, AudioDestinationNode, Map,
  }
  window.window = window
  const fire = (type: string, e: Record<string, unknown>) => (listeners[type] ?? []).forEach((f) => f(e))
  return { window, sent, fire, AudioNode, AudioDestinationNode }
}

describe('the runtime both kinds of game share', () => {
  it('reports an early legacy engine exit with its diagnostics instead of losing the error screen', () => {
    const source = readFileSync(new URL('../../../runtime/renplay-legacy-errors.js', import.meta.url), 'utf-8')
    const p = page()
    Object.assign(p.window, { inFrame: true, post: (type: string, data: object) => p.sent.push({ type, ...data }), console: { error() {} } })
    runInNewContext(source + "\nvar m = {}; var errors = legacyErrors(m); m.printErr('ImportError: sets'); errors.exited();", p.window)
    expect(p.sent).toEqual([{ type: 'error', message: expect.stringContaining('ImportError: sets') }])
  })

  it('captures the legacy Bye status before teardown, filters import noise and forwards real errors once', () => {
    const source = readFileSync(new URL('../../../runtime/renplay-legacy-errors.js', import.meta.url), 'utf-8')
    const p = page()
    const forwarded: string[] = []
    const statuses: string[] = []
    const files: Record<string, string> = { '/traceback.txt': 'Startup traceback', '/log.txt': 'Loading script' }
    Object.assign(p.window, {
      inFrame: true, post: (type: string, data: object) => p.sent.push({ type, ...data }), console: { error() {}, log() {} },
      FS: { stat: (path: string) => { if (!(path in files)) throw Error('missing'); return { size: files[path]!.length } }, readFile: (path: string) => files[path], readdir: () => ['.', '..', 'sample.chr'] },
      forwarded, statuses, onQuit: () => { p.sent.push({ type: 'quit' }); delete files['/traceback.txt'] },
    })
    runInNewContext(source + "\nvar m = { printErr: function(s) { forwarded.push(s) }, setStatus: function(s) { statuses.push(s) } }; legacyErrors(m, onQuit); m.printErr('import os # builtin'); m.printErr('# cleanup[1] os'); m.printErr('ImportError: sets'); m.setStatus('Bye!'); m.onExit(0);", p.window)
    expect(forwarded).toEqual(['ImportError: sets'])
    expect(statuses).toEqual(['Bye!'])
    expect(p.sent).toEqual([{ type: 'error', message: expect.stringContaining('Startup traceback') }, { type: 'quit' }])
    expect(p.sent[0]?.message).toContain('/characters: sample.chr')
    expect(p.sent[0]?.message).toContain('ImportError: sets')
    expect(p.sent[0]?.message).not.toContain('cleanup')
  })

  it('does not turn a normal legacy exit after startup into an error', () => {
    const source = readFileSync(new URL('../../../runtime/renplay-legacy-errors.js', import.meta.url), 'utf-8')
    const p = page()
    Object.assign(p.window, { inFrame: true, post: (type: string, data: object) => p.sent.push({ type, ...data }), console: { error() {}, log() {} } })
    runInNewContext(source + "\nvar m = { setStatus: function() {} }; var e = legacyErrors(m, function() { post('quit', {}) }); e.ready(); m.setStatus('Bye!'); m.onExit(0);", p.window)
    expect(p.sent).toEqual([{ type: 'quit' }])
  })

  it('is served with Ren\'Py\'s runtime in one function: nothing global, Renplay\'s keys caught first, muted from the stored choice', async () => {
    const root = mkdtempSync(join(tmpdir(), 'renplay-runtime-'))
    process.env['DATA_DIR'] = join(root, 'data')
    process.env['GAMES_DIR'] = join(root, 'games')
    const app = await createApp(loadConfig(), { startJobs: false })
    try {
      const res = await request(app.app).get('/renplay/runtime.js').expect(200)
      expect(res.headers['content-type']).toMatch(/javascript/)
      expect(res.headers['cache-control']).toContain('immutable')

      const p = page({ 'renplay:muted': '1' })
      runInNewContext(res.text, p.window)
      runInNewContext(res.text, p.window)
      expect(Object.keys(p.window).filter((k) => /^(post|cfg|muted|setAudioMuted|isMuted)$/.test(k))).toEqual([])

      // The menu key is caught before the game sees it, by its physical key, and reported once however long it is held.
      const press = (code: string, extra: Record<string, unknown> = {}) => {
        const caught = { prevented: false, stopped: false }
        p.fire('keydown', { code, repeat: false, preventDefault: () => (caught.prevented = true), stopImmediatePropagation: () => (caught.stopped = true), ...extra })
        return caught
      }
      expect(press('Backquote')).toEqual({ prevented: true, stopped: true })
      press('Backquote', { repeat: true })
      // Loaded twice, it still reports once.
      expect(p.sent).toEqual([{ type: 'renplay:key', key: 'menu', game: undefined, userId: undefined }])
      p.sent.length = 0
      // The backslash is the game's own until the player says it has a guide. A key with Ctrl is never taken.
      expect(press('Backslash')).toEqual({ prevented: false, stopped: false })
      expect(press('Backquote', { ctrlKey: true })).toEqual({ prevented: false, stopped: false })
      expect(p.sent).toEqual([])
      p.fire('message', { source: p.window.parent, data: { type: 'renplay:keys', guide: true } })
      expect(press('IntlBackslash')).toEqual({ prevented: true, stopped: true })
      expect(p.sent).toEqual([{ type: 'renplay:key', key: 'guide', game: undefined, userId: undefined }])

      const source = new p.AudioNode(), out = new p.AudioDestinationNode()
      source.connect(out)
      const gain = source.connected[0] as InstanceType<typeof p.AudioNode> & { gain: { value: number } }
      expect(gain.gain.value).toBe(0)
      expect(gain.connected).toEqual([out])
    } finally {
      app.close()
    }
  })

  it('measures the frame rate once, half a minute after the game is ready, for the usage report', () => {
    const source = readFileSync(new URL('../../../runtime/renplay-player.js', import.meta.url), 'utf-8')
    /** A page whose browser draws a frame every `every` milliseconds. */
    const measure = (every: number, visibility: () => string = () => 'visible') => {
      const p = page()
      const timers: Array<{ at: number; run: () => void }> = []
      const frames: Array<(now: number) => void> = []
      let now = 0
      Object.assign(p.window, {
        document: { get visibilityState() { return visibility() } },
        setTimeout: (run: () => void, ms: number) => timers.push({ at: now + ms, run }),
        requestAnimationFrame: (run: (t: number) => void) => frames.push(run),
      })
      runInNewContext(`(function () { ${source}\n post('ready'); post('ready') })()`, p.window)
      // Nothing is measured before the half minute is over.
      for (const t of timers.splice(0).filter((t) => t.at <= 30_000)) t.run()
      while (frames.length && now < 40_000) {
        const frame = frames.shift()!
        now += every
        frame(now)
      }
      return p.sent.filter((m) => m['type'] === 'renplay:perf')
    }
    expect(measure(1000 / 60)).toEqual([{ type: 'renplay:perf', fps: 60, game: undefined, userId: undefined }])
    expect(measure(1000 / 24)).toEqual([{ type: 'renplay:perf', fps: 24, game: undefined, userId: undefined }])
    // A page nobody sees is not measured.
    expect(measure(1000 / 60, () => 'hidden')).toEqual([])
  })
})
