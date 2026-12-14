import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Config } from './config.js'
import type { Db } from './db.js'
import type { JobContext } from './jobs/manager.js'
import { dirSize, exists } from './util/fsx.js'
import { renplayHeaders } from './util/net.js'
import { HttpError } from './util/paths.js'
import type { Purger } from './util/purge.js'

export interface EngineFile {
  size: number
  sha256: string
  url: string
}

export interface EngineEntry {
  version: string
  renpy: string
  python: number
  /** A public pre-release: picked only for a game made with a newer Ren'Py than every stable engine. */
  prerelease?: boolean
  files: Record<string, EngineFile>
}

interface EngineIndex {
  schema: number
  engines: EngineEntry[]
  /** Listed apart, so Renplay 4.6.3 and older, which read only `engines`, never build with one. */
  prereleases?: EngineEntry[]
}

/** Files a pack must have; the rest (license) is kept when present. */
export const ENGINE_FILES = {
  pre: 'renpy-pre.js',
  main: 'renpy.js',
  wasm: 'renpy.wasm.gz',
  data: 'renpy.data.gz',
  zip: 'renpy.zip',
  page: 'index.html',
  presplash: 'web-presplash.jpg',
}
const REQUIRED = Object.values(ENGINE_FILES)
const LEGACY_FILES = ['index.html', 'index.js', 'index.wasm', 'pythonhome-data.js', 'pythonhome.data', 'pyapp-data.js', 'pyapp.data', 'renpy.zip']
const LEGACY_ENGINE = '7.8.7'
const BUNDLED_LEGACY = fileURLToPath(new URL('../../legacy-engines/7.8.7/', import.meta.url))
const legacy = (version: string) => version.startsWith('7.')
const required = (version: string) => legacy(version) ? LEGACY_FILES : REQUIRED

/** The Python 2 web port is not the Ren'Py 8 Emscripten distribution. */
export function engineBrowserFiles(version: string): string[] {
  return legacy(version) ? LEGACY_FILES.filter(f => f !== 'index.html' && f !== 'renpy.zip') : [ENGINE_FILES.pre, ENGINE_FILES.main, ENGINE_FILES.wasm, ENGINE_FILES.data]
}
const INDEX_KEY = 'engines_index'
const INDEX_MAX_AGE = 6 * 3600_000
const VERSION_RE = /^\d+\.\d+(\.\d+)*$/

function cmp(a: string, b: string): number {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d) return d
  }
  return 0
}

/**
 * Ren'Py web engines, one pack per version from renplay-org/engines. A pack
 * is downloaded the first time a game needs it and removed when no installed
 * game uses it any more.
 */
export class EngineStore {
  private index: { at: number; engines: EngineEntry[] } | null = null
  private ensuring = new Map<string, Promise<string>>()
  private templates = new Map<string, string>()

  constructor(
    private readonly cfg: Config,
    private readonly db: Db,
    private readonly purger: Purger,
    private readonly legacyBundle = BUNDLED_LEGACY,
  ) {}

  dir(version: string): string {
    if (!VERSION_RE.test(version)) throw new HttpError(400, `Invalid engine version ${version}`)
    return join(this.cfg.enginesDir, version)
  }

  private async bundled(): Promise<EngineEntry | null> {
    try {
      const manifest = JSON.parse(await readFile(join(this.legacyBundle, 'manifest.json'), 'utf8')) as EngineEntry
      if (manifest.version !== LEGACY_ENGINE || manifest.python !== 2 || !LEGACY_FILES.every(n => manifest.files?.[n])) throw new Error('Invalid bundled Ren’Py 7 manifest')
      return { ...manifest, files: Object.fromEntries(Object.entries(manifest.files).map(([name, file]) => [name, { ...file, url: 'bundled:' + name }])) }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw e
    }
  }

  private async withBundled(engines: EngineEntry[]): Promise<EngineEntry[]> {
    const bundled = await this.bundled()
    return bundled ? [...engines.filter(e => e.version !== bundled.version), bundled] : engines
  }

  async available(force = false): Promise<EngineEntry[]> {
    this.index ??= this.db.getSetting<{ at: number; engines: EngineEntry[] } | null>(INDEX_KEY, null)
    if (!force && this.index && Date.now() - this.index.at < INDEX_MAX_AGE) return this.withBundled(this.index.engines)
    try {
      const res = await fetch(this.cfg.enginesUrl, { signal: AbortSignal.timeout(15_000), headers: renplayHeaders(this.cfg.enginesUrl) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const idx = (await res.json()) as EngineIndex
      const listed = [...(idx.engines ?? []), ...(idx.prereleases ?? []).map((e) => ({ ...e, prerelease: true }))]
      const engines = listed.filter((e) => VERSION_RE.test(e.version) && required(e.version).every((f) => e.files?.[f]?.url))
      this.index = { at: Date.now(), engines }
      this.db.setSetting(INDEX_KEY, this.index)
    } catch (e) {
      if (!this.index) {
        const bundled = await this.bundled()
        if (bundled) return [bundled]
        throw new Error(`Cannot load the engine index from ${this.cfg.enginesUrl}: ${(e as Error).message}`)
      }
    }
    return this.withBundled(this.index.engines)
  }

  async installed(): Promise<Array<{ version: string; bytes: number }>> {
    let names: string[] = []
    try {
      names = await readdir(this.cfg.enginesDir)
    } catch {
      return []
    }
    const out = []
    for (const n of names) {
      if (!VERSION_RE.test(n) || !(await exists(join(this.cfg.enginesDir, n, '.ready')))) continue
      out.push({ version: n, bytes: (await dirSize(join(this.cfg.enginesDir, n))).bytes })
    }
    return out.sort((a, b) => cmp(b.version, a.version))
  }

  /**
   * Picks the engine for a game: an explicit version (recipe or user), the
   * configured default, or the newest stable engine of the game's Ren'Py major.
   * A pre-release engine is picked only for a game made with a newer Ren'Py
   * than every stable engine, and then the lowest one that is new enough.
   */
  async pick(requested: string | undefined, gameRenpy: string | undefined, python?: 2 | 3): Promise<string> {
    const engines = await this.available().catch(() => [] as EngineEntry[])
    const installed = (await this.installed()).map((e) => e.version)
    const known = new Set([...engines.map((e) => e.version), ...installed])
    // An installed engine the index does not list counts as stable.
    const prereleases = new Set(engines.filter((e) => e.prerelease).map((e) => e.version))
    const sourceMajor = Number((gameRenpy ?? '').split('.')[0]) || undefined
    const wantsLegacy = python === 2 || (sourceMajor !== undefined && sourceMajor <= 7 && python !== 3)
    const knownGeneration = wantsLegacy ? 7 : python === 3 || sourceMajor !== undefined ? 8 : undefined
    // A configured default is a preference within the detected generation.
    // Only an explicit per-game selection can cross Python generations.
    const preferred = this.cfg.defaultEngine
    const want = requested || (preferred && (!knownGeneration || legacy(preferred) === (knownGeneration === 7)) ? preferred : '')
    if (want) {
      if (!known.has(want)) throw new Error(`Engine ${want} is not available (have: ${[...known].join(', ') || 'none'})`)
      return want
    }
    // Never silently run a detected Python 2 game in Python 3.
    const major = wantsLegacy ? 7 : Math.max(8, sourceMajor ?? 8)
    const inMajor = [...known].filter((v) => Number(v.split('.')[0]) === major).sort(cmp)
    const stable = inMajor.filter((v) => !prereleases.has(v))
    const best = stable[stable.length - 1]
    // The game's own version has a build number after the release (8.6.0.26110123).
    const made = gameRenpy?.split('.').slice(0, 3).join('.')
    if (made && (!best || cmp(made, best) > 0)) {
      const needed = inMajor.find((v) => prereleases.has(v) && cmp(v, made) >= 0)
      if (needed) return needed
    }
    if (!best) throw new Error(`No Ren'Py ${major} engine is available`)
    return best
  }

  /** New builds use the current bundled Python package even when the shared
   * browser binaries of this engine were installed by an older image. */
  async projectZip(version: string, dir: string): Promise<string> {
    return version === LEGACY_ENGINE && await this.bundled()
      ? join(this.legacyBundle, ENGINE_FILES.zip) : join(dir, ENGINE_FILES.zip)
  }

  async ready(version: string): Promise<boolean> {
    return exists(join(this.dir(version), '.ready'))
  }

  async ensure(version: string, ctx?: JobContext): Promise<string> {
    const dir = this.dir(version)
    if (await this.ready(version)) return dir
    let p = this.ensuring.get(version)
    if (!p) {
      p = this.download(version, ctx).finally(() => this.ensuring.delete(version))
      this.ensuring.set(version, p)
    }
    return p
  }

  private async download(version: string, ctx?: JobContext): Promise<string> {
    const bundled = version === LEGACY_ENGINE ? await this.bundled() : null
    const entry = bundled ?? (await this.available()).find((e) => e.version === version)
    if (!entry) throw new Error(`Engine ${version} is not in the engine index`)
    const dir = this.dir(version)
    const tmp = `${dir}.tmp-${Date.now().toString(36)}`
    await mkdir(tmp, { recursive: true })
    try {
      const files = Object.entries(entry.files)
      const total = files.reduce((n, [, f]) => n + f.size, 0)
      let done = 0
      for (const [name, f] of files) {
        if (!/^[A-Za-z0-9._-]+$/.test(name)) continue
        if (bundled) {
          const source = join(this.legacyBundle, name)
          const data = await readFile(source)
          if (data.length !== f.size || createHash('sha256').update(data).digest('hex') !== f.sha256) throw new Error(`Bundled engine file ${name} does not match its checksum`)
          await copyFile(source, join(tmp, name))
          done += data.length
          ctx?.progress(`Installing Ren'Py ${version} engine`, total ? done / total : 0)
          continue
        }
        ctx?.log(`Downloading engine ${version}: ${name}`)
        const res = await fetch(f.url, { signal: ctx?.signal, redirect: 'follow', headers: renplayHeaders(f.url) })
        if (!res.ok || !res.body) throw new Error(`Engine download failed: HTTP ${res.status} for ${name}`)
        const hash = createHash('sha256')
        const body = Readable.fromWeb(res.body as any)
        body.on('data', (c: Buffer) => {
          hash.update(c)
          done += c.length
          ctx?.progress(`Downloading Ren'Py ${version} engine`, total ? done / total : 0)
        })
        await pipeline(body, createWriteStream(join(tmp, name)))
        if (hash.digest('hex') !== f.sha256) throw new Error(`Engine file ${name} does not match its checksum`)
      }
      await writeFile(join(tmp, '.ready'), JSON.stringify({ version, renpy: entry.renpy, python: entry.python, at: new Date().toISOString() }))
      await rm(dir, { recursive: true, force: true })
      await rename(tmp, dir)
      ctx?.log(`Engine ${version} (Ren'Py ${entry.renpy}) installed`)
      return dir
    } catch (e) {
      await rm(tmp, { recursive: true, force: true }).catch(() => {})
      throw e
    }
  }

  /** The engine's page template (index.html of a Ren'Py web build). */
  async template(version: string): Promise<string> {
    let t = this.templates.get(version)
    if (!t) {
      t = await readFile(join(this.dir(version), 'index.html'), 'utf-8')
      this.templates.set(version, t)
    }
    return t
  }

  /**
   * The engines the library's builds run on, each with the titles of those games. The one rule for
   * which packs to keep. A game whose folder is missing keeps its build and its engine, so it plays
   * again when the folder comes back. A caller that may not show every game passes only the ones it
   * may.
   */
  inUse(games = this.db.allGames()): Map<string, string[]> {
    const used = new Map<string, string[]>()
    for (const g of games) if (g.engine && g.build) used.set(g.engine, [...(used.get(g.engine) ?? []), g.title])
    return used
  }

  /** Removes engine packs no build uses. */
  async prune(): Promise<string[]> {
    const used = this.inUse()
    const removed: string[] = []
    for (const e of await this.installed()) {
      if (used.has(e.version)) continue
      this.templates.delete(e.version)
      await this.purger.purge(this.dir(e.version))
      removed.push(e.version)
    }
    // Leftovers of interrupted downloads.
    try {
      for (const n of await readdir(this.cfg.enginesDir)) {
        if (n.includes('.tmp-') || !VERSION_RE.test(n)) {
          const st = await stat(join(this.cfg.enginesDir, n)).catch(() => null)
          if (st && Date.now() - st.mtimeMs > 3600_000) await this.purger.purge(join(this.cfg.enginesDir, n))
        }
      }
    } catch {}
    return removed
  }
}
