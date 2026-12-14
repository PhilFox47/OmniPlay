import { createReadStream, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { walkFiles } from '../util/fsx.js'
import type { EngineInfo } from '../shared/api.js'
import type { JobContext } from '../jobs/manager.js'
import type { ArchiveSource, SourceEntry } from './archive.js'
import type { PackWriter } from './pack.js'
import { storyId, type HtmlStats } from './html.js'

const RUNTIME = fileURLToPath(new URL('../../../artemis-runtime/', import.meta.url))
const TRIAL_HASH = '7e777ababac64bf6ac8f7c1dc26d9d5776918312ec5441e0b88d596453f50dda'
export const ARTEMIS_ENTRY = '__artemis/index.html'

/** Only the exact laboratory candidate is admitted, and only if a runtime is shipped. */
export function artemisAvailable(hash: string | undefined): boolean {
  return hash === TRIAL_HASH && existsSync(join(RUNTIME, 'host.js')) && existsSync(join(RUNTIME, 'index.html'))
}

export function artemisSaveDir(engine: EngineInfo): string {
  return 'artemis-trial-' + storyId(engine.title ?? 'game').slice(0, 100) + '-' + engine.executableSha256!.slice(0, 12)
}

/** Native files are inert, individually range-addressable bytes. Never publish an uploaded
 * script as web code, and never import the user's original savedata. Only the trusted runtime
 * installed in the container provides executable browser modules. */
export async function packArtemis(src: ArchiveSource, engine: EngineInfo, pack: PackWriter, ctx: Pick<JobContext, 'signal' | 'progress'>, runtime = RUNTIME): Promise<HtmlStats> {
  const sources = src.entries.filter(e => e.path.startsWith(engine.root) && !e.path.endsWith('/'))
  const files: { path: string; url: string; size: number }[] = []
  const seen = new Set<string>()
  const entries: { entry: SourceEntry; path: string }[] = []
  for (const entry of sources) {
    const path = entry.path.slice(engine.root.length)
    if (!path || path.split('/').some(p => /^savedata$/i.test(p)) || /\.exe$/i.test(path)) continue
    if (path.split('/').some(p => !p || p === '.' || p === '..' || /[:\x00-\x1f]/.test(p))) throw Error('Invalid Artemis resource path')
    if (seen.has(path.toLowerCase())) throw Error('Duplicate Artemis resource path')
    seen.add(path.toLowerCase())
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) throw Error('Invalid Artemis resource size')
    entries.push({ entry, path })
  }
  const bases = entries.filter(e => !e.path.includes('/') && /\.pfs$/i.test(e.path))
  if (bases.length !== 1) throw Error('Expected one base Artemis PFS archive')
  const assets = await walkFiles(runtime)
  if (!assets.some(a => a.rel === 'index.html') || !assets.some(a => a.rel === 'host.js')) throw Error('Artemis runtime missing from image')
  const total = entries.reduce((n, e) => n + e.entry.size, 0) + assets.reduce((n, e) => n + e.size, 0)
  let done = 0
  const write = async (name: string, stream: NodeJS.ReadableStream) => {
    const w = await pack.begin(name)
    try {
      for await (const chunk of stream) {
        ctx.signal.throwIfAborted()
        const bytes = Buffer.from(chunk)
        await w.write(bytes)
        done += bytes.length
        ctx.progress('Packing Artemis resources', total ? done / total : 0)
      }
    } finally { await w.end() }
  }
  for (const [i, {entry, path}] of entries.entries()) {
    const url = 'native/' + i + '.bin'
    await write('__artemis/' + url, await entry.open())
    files.push({ path, url, size: entry.size })
  }
  for (const asset of assets) await write('__artemis/' + asset.rel, createReadStream(asset.full))
  const manifest = Buffer.from(JSON.stringify({ base: bases[0]!.path, executableSha256: engine.executableSha256, files }))
  await pack.add('__artemis/manifest.json', manifest)
  return { files: files.length + assets.length + 1, bytes: done + manifest.length, imagesConverted: 0, imageBytesBefore: 0, imageBytesAfter: 0 }
}
