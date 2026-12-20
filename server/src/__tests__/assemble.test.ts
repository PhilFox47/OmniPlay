import { mkdtempSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'
import yazl from 'yazl'
import { createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { Writable } from 'node:stream'
import type { JobContext } from '../jobs/manager.js'
import { openZip, readAll } from '../pipeline/archive.js'
import yauzl from 'yauzl'
import { assemble, copyZipEntries } from '../pipeline/assemble.js'
import { PackReader, PackWriter, writeIndex } from '../pipeline/pack.js'
import { buildRules, excluder, makePlaceholder, parseRules } from '../pipeline/progressive.js'

const ctx = { id: 't', params: {}, signal: new AbortController().signal, progress() {}, log() {}, checkAbort() {} } as JobContext

async function engineZip(dir: string): Promise<string> {
  const z = new yazl.ZipFile()
  z.addBuffer(Buffer.from('print("main")'), 'main.py')
  z.addBuffer(Buffer.from('renpy'), 'renpy/__init__.pyc')
  z.end()
  const p = join(dir, 'renpy.zip')
  await pipeline(z.outputStream, createWriteStream(p))
  return p
}

describe('assemble', () => {
  it('builds game.zip like Ren’Py’s web build, from packs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'asm-'))
    const png = await sharp({ create: { width: 1280, height: 720, channels: 3, background: '#335' } }).png().toBuffer()
    const rules = parseRules(buildRules(['images/menu.png']))
    const assets = new PackWriter(join(dir, 'assets.pack'))
    const zipPack = new PackWriter(join(dir, 'zip.pack'))
    await assets.add('images/bg.png', png)
    await assets.add('audio/theme.ogg', Buffer.from('OggS'))
    const w = await assets.begin('movies/intro.webm')
    await w.write(Buffer.from('we'))
    await w.write(Buffer.from('bm'))
    await w.end()
    expect(assets.alias('images/bg copy.png', 'images/bg.png')).toBe(true)
    await zipPack.add('images/menu.png', png)
    await zipPack.add('gui/button.png', png)
    await zipPack.add('script.rpyc', Buffer.from('RENPY RPC2'))
    await assets.close()
    await zipPack.close()
    const ph = (await makePlaceholder(png))!
    const placeholders = new Map([
      ['images/bg.png', ph],
      ['images/bg copy.png', ph],
    ])
    const res = await assemble({
      dir,
      renpyZip: await engineZip(dir),
      zipPack: { path: join(dir, 'zip.pack'), index: zipPack.index },
      assets: assets.index,
      rules,
      placeholders,
      extra: new Map([['zz_patch.rpy', Buffer.from('init: pass')]]),
      rootFiles: new Map([['characters/sample.chr', Buffer.from('original')]]),
      ctx,
    })
    expect(res.streamed.files).toBe(4)

    const src = await openZip(join(dir, 'game.zip'))
    const names = src.entries.map((e) => e.path).sort()
    expect(names).toEqual(
      [
        '_placeholders/images/bg copy.png',
        'characters/sample.chr',
        '_placeholders/images/bg.png',
        'game/00_omniplay_compat.rpy',
        'game/gui/button.png',
        'game/images/menu.png',
        'game/renplay_web.rpy',
        'game/renpyweb_remote_files.txt',
        'game/script.rpyc',
        'game/zz_patch.rpy',
        'main.py',
        'renpy/__init__.pyc',
      ].sort(),
    )
    expect((await readAll(await src.entries.find(e => e.path === 'characters/sample.chr')!.open())).toString()).toBe('original')
    const compat = (await readAll(await src.entries.find((e) => e.path === 'game/renplay_web.rpy')!.open())).toString()
    expect(compat).toMatch(/^python early:$/m)
    const early = (await readAll(await src.entries.find(e => e.path === 'game/00_omniplay_compat.rpy')!.open())).toString()
    expect(early).toMatch(/^python early:$/m)
    expect(early).toContain('renpy.python.py_compile = py_compile')
    expect(compat).not.toContain('renpy.python.py_compile = py_compile')
    const list = (await readAll(await src.entries.find((e) => e.path === 'game/renpyweb_remote_files.txt')!.open())).toString()
    expect(list).toBe('audio/theme.ogg\nmusic -\nimages/bg copy.png\nimage 1280,720\nimages/bg.png\nimage 1280,720\nmovies/intro.webm\nvideo -\n')
    expect((await readAll(await src.entries.find((e) => e.path === 'game/gui/button.png')!.open())).equals(png)).toBe(true)
    src.close()

    // Folders of streamed files exist after unpacking (the engine needs them).
    const dirs: string[] = []
    await new Promise<void>((resolve) => {
      yauzl.open(join(dir, 'game.zip'), { lazyEntries: true }, (_e, z) => {
        z!.on('entry', (e) => {
          if (e.fileName.endsWith('/')) dirs.push(e.fileName)
          z!.readEntry()
        })
        z!.on('end', () => resolve())
        z!.readEntry()
      })
    })
    expect(dirs.sort()).toEqual(['game/audio/', 'game/images/', 'game/movies/'])

    // The assets pack serves every streamed file back, aliases included.
    await writeIndex(join(dir, 'assets.json'), assets.index)
    const reader = new PackReader(join(dir, 'assets.pack'), join(dir, 'assets.json'))
    expect((await reader.read('movies/intro.webm'))?.toString()).toBe('webm')
    expect((await reader.read('images/bg copy.png'))?.equals(png)).toBe(true)
  })

  it('packs thousands of streaming folders without overflowing the ZIP writer stack', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'asm-folders-'))
    try {
      const assets = new Map<string, [number, number]>()
      for (let i = 0; i < 8000; i++) assets.set(`voices/${i}/line.ogg`, [i, 1])
      const result = await assemble({
        dir, renpyZip: await engineZip(dir), assets, rules: parseRules('+ voice game/**'),
        zipPack: { path: join(dir, 'zip.pack'), index: new Map() }, placeholders: new Map(), ctx,
      })
      expect(result.streamed.files).toBe(8000)
      execFileSync('python3', ['-I', '-c', [
        'import sys, zipfile',
        'with zipfile.ZipFile(sys.argv[1]) as z:',
        '    assert all(z.getinfo("game/voices/%d/" % i).is_dir() for i in range(8000))',
        '    assert z.read("main.py") and z.testzip() is None',
      ].join('\n'), join(dir, 'game.zip')])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it.each([true, false])('adapts only the recognized desktop singleton source and drops its stale bytecode (recognized: %s)', async recognized => {
    const dir = mkdtempSync(join(tmpdir(), 'asm-singleton-'))
    try {
      const known = 'import sys\nclass SingleInstance:\n    def __init__(self, flavor_id=""):\n        self.initialized = False\n        import fcntl\n        fcntl.lockf(self.fp, fcntl.LOCK_EX | fcntl.LOCK_NB)\n    def __del__(self):\n        if not self.initialized:\n            return\n'
      const source = recognized ? known : 'class SingleInstance: pass\n'
      const name = 'python-packages/singleton.py'
      const zipPack = new PackWriter(join(dir, 'zip.pack'))
      await zipPack.add(name, Buffer.from(source))
      await zipPack.add(name + 'o', Buffer.from('old'))
      await zipPack.add(name + 'c', Buffer.from('old'))
      await zipPack.close()
      const options = { dir, renpyZip: await engineZip(dir), zipPack: { path: join(dir, 'zip.pack'), index: zipPack.index }, assets: new Map(), rules: [], placeholders: new Map(), ctx }
      await assemble(options)
      const zip = await openZip(join(dir, 'game.zip'))
      try {
        const entry = zip.entries.find(e => e.path === 'game/' + name)!
        const body = (await readAll(await entry.open())).toString()
        expect(body.includes('# OmniPlay browser singleton compatibility')).toBe(recognized)
        if (recognized) execFileSync('python3', ['-I', '-c', 'import sys\nsys.platform = "emscripten"\nexec(sys.stdin.read())\nassert not SingleInstance().initialized'], { input: body })
        else expect(body).toBe(source)
        expect(zip.entries.some(e => e.path === 'game/' + name + 'o')).toBe(!recognized)
        expect(zip.entries.some(e => e.path === 'game/' + name + 'c')).toBe(!recognized)
      } finally { zip.close() }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('copies many zip entries as streams, with only one source body active at a time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'asm-backpressure-'))
    try {
      const source = new yazl.ZipFile()
      const data = Buffer.alloc(128 << 10, 0x61)
      for (let i = 0; i < 30; i++) source.addBuffer(data, `with spaces/file ${i}`, { compress: i % 2 === 0 })
      source.end()
      const path = join(dir, 'source.zip')
      await pipeline(source.outputStream, createWriteStream(path))
      const dest = new yazl.ZipFile()
      const addBuffer = vi.spyOn(dest, 'addBuffer')
      const original = dest.addReadStream.bind(dest)
      let active = 0
      let peak = 0
      const addStream = vi.spyOn(dest, 'addReadStream').mockImplementation((stream, name, options) => {
        active++
        peak = Math.max(peak, active)
        stream.once('end', () => { active-- })
        original(stream, name, options)
      })
      const written = pipeline(dest.outputStream, new Writable({
        highWaterMark: 1024,
        write(_chunk, _encoding, cb) { setImmediate(cb) },
      }))
      expect((await copyZipEntries(path, dest)).size).toBe(30)
      dest.end()
      await written
      expect(addStream).toHaveBeenCalledTimes(30)
      expect(addBuffer).not.toHaveBeenCalled()
      expect(peak).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('matches exclude globs relative to game/', () => {
    const ex = excluder(['**/*.psd', 'game/old/**'])
    expect(ex('images/a.psd')).toBe(true)
    expect(ex('old/x.png')).toBe(true)
    expect(ex('images/a.png')).toBe(false)
  })
})
