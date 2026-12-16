import { basename } from 'node:path'
import { HttpError, cleanRelPath } from '../util/paths.js'
import { readAll, type ArchiveSource, type SourceEntry } from './archive.js'
import { pythonOf } from './detect.js'
import { detectLayout } from './project.js'
import { readRpaIndex } from './rpa.js'
import type { ConversionStrategy } from '../shared/conversions.js'

const ORIGINAL_ARCHIVES = ['audio.rpa', 'fonts.rpa', 'images.rpa', 'scripts.rpa']
const script = /\.(?:rpyc?|rpymc?)$/i
const rpa = /\.rpa$/i
const privateData = /^game\/(?:saves(?:\/|$)|cache\/(?!build_info\.json$)|firstrun$)|(?:^|\/)(?:persistent|security_keys\.txt)$|\.save$/i
const rootData = /^(?:characters\/[A-Za-z0-9_-]+\.chr|progressive_download\.txt|web-icon\.png|web-presplash[^/]*|hxppy thxughts\.png|CAN YOU HEAR ME\.txt|have a nice weekend!|i{4,116}\.txt)$/
const engineData = /^(?:renpy\/|lib\/|python\d+\.dll$)/
const allowed = (path: string) => !privateData.test(path) && (path.startsWith('game/') || rootData.test(path) || engineData.test(path))
const scriptKey = (name: string) => name.toLowerCase().replace(/(\.rpym?)c$/, '$1')

/** A conservative signature of the original PC distribution, not a claim of
 * publisher authenticity. The chosen archive is subsequently pinned by hash. */
export function ddlcBaseRoot(entries: SourceEntry[]): string | null {
  const layout = detectLayout(entries)
  if (layout?.kind !== 'project') return null
  const root = layout.root
  const paths = new Set(entries.map(e => e.path))
  return ORIGINAL_ARCHIVES.every(name => paths.has(root + 'game/' + name)) &&
    ['monika','sayori','natsuki','yuri'].every(name => paths.has(root + 'characters/' + name + '.chr')) &&
    paths.has(root + 'renpy/__init__.py') ? root : null
}

function relativeEntries(src: ArchiveSource, root: string, flat = false): Map<string, SourceEntry> {
  const files = new Map<string, SourceEntry>(), seen = new Set<string>()
  for (const entry of src.entries) {
    if (!entry.path.startsWith(root) || entry.path.includes('__MACOSX/')) continue
    let name = cleanRelPath(entry.path.slice(root.length))
    if (flat && !rootData.test(name) && !engineData.test(name)) name = 'game/' + name
    if (!allowed(name)) continue
    const key = name.toLowerCase()
    if (seen.has(key)) throw new HttpError(400, 'The mod archive contains duplicate or case-colliding paths')
    seen.add(key)
    files.set(name, { ...entry, path: name })
  }
  return files
}

function modRoot(entries: SourceEntry[]): { root: string; flat: boolean } {
  const layout = detectLayout(entries)
  if (layout?.kind === 'web') throw new HttpError(400, 'Use the mod PC archive, not a web build')
  if (layout?.kind === 'project') return { root: layout.root, flat: false }
  // Many older mods ship the contents of game/ directly, optionally wrapped
  // in one folder named after the mod. Reject ambiguous competing roots.
  const candidates = new Map<string, number>()
  for (const entry of entries) {
    if (entry.path.includes('__MACOSX/')) continue
    if (!(script.test(entry.path) || rpa.test(entry.path))) continue
    const root = entry.path.slice(0, entry.path.lastIndexOf('/') + 1)
    candidates.set(root, (candidates.get(root) ?? 0) + 1)
  }
  const ranked = [...candidates].sort((a,b) => b[1]-a[1] || a[0].length-b[0].length)
  if (!ranked.length || ranked.length > 1 && ranked[0]![1] === ranked[1]![1]) throw new HttpError(400, 'The mod has no clear game folder. Use an archive with a single Ren’Py project')
  return { root: ranked[0]![0], flat: true }
}

/** Build a read-only virtual source. Mod files override inherited files, even
 * across differently named RPA archives. Original scripts are only inherited
 * for classic overlays. Never inherit desktop saves, caches or firstrun. */
export async function combineDdlc(base: ArchiveSource, mod: ArchiveSource, requested: ConversionStrategy): Promise<{ source: ArchiveSource; strategy: 'overlay' | 'assets'; inherited: number; saveDirHint?: string }> {
  const root = ddlcBaseRoot(base.entries)
  if (root === null) throw new HttpError(400, 'Choose an original DDLC PC archive with the four original RPA archives and character files')
  const layout = modRoot(mod.entries)
  const original = relativeEntries(base, root)
  const modifications = relativeEntries(mod, layout.root, layout.flat)
  const modPaths = [...modifications.keys()]
  const modPython = pythonOf(modPaths, '')
  const ownRuntime = modifications.has('renpy/vc_version.py') || modifications.has('renpy/__init__.py') || modPython !== undefined
  const modScripts = new Set<string>(), packedModPaths = new Set<string>()
  let scriptArchive = false
  for (const [name, entry] of modifications) {
    if (!name.startsWith('game/')) continue
    const rel = name.slice(5)
    if (script.test(rel)) modScripts.add(scriptKey(rel))
    if (rpa.test(rel)) {
      const index = await readRpaIndex(entry)
      if (!index) throw new HttpError(400, 'Cannot inspect mod archive ' + basename(name))
      for (const file of index.files) packedModPaths.add('game/' + file.name.toLowerCase())
      entry.omit = new Set(index.files.filter(file => privateData.test('game/' + file.name)).map(file => file.name))
      const names = index.files.filter(file => script.test(file.name)).map(file => scriptKey(file.name))
      if (names.length && /(?:^|\/)scripts\.rpa$/i.test(rel)) scriptArchive = true
      for (const n of names) modScripts.add(n)
    }
  }
  if (!modScripts.size) throw new HttpError(400, 'No Ren’Py scripts were found in the mod')
  const strategy = requested === 'auto' ? (ownRuntime ? 'assets' : scriptArchive ? 'overlay' : 'assets') : requested
  // MAS 0.12 inherits the original GUI definitions and checks all four
  // archive names. Retain the compatible GUI dependency, not vanilla story
  // scripts, without changing the existing conversion strategy or identity.
  const legacyMas = modPython !== 3 && ['0imports.rpy','definitions.rpy','splash.rpy','script-ch30.rpy','zz_dockingstation.rpy'].every(n => modScripts.has(n))
  // A legacy replacement chapter may still reference original effects.
  // Keep the specific dependencies, not the original story.
  const helpers = new Set<string>(legacyMas ? ['gui.rpy'] : [])
  const opening = modifications.get('game/script-ch00.rpy')
  if (modPython !== 3 && opening && opening.size <= 4 << 20) {
    const source = (await readAll(await opening.open(), 4 << 20)).toString('utf-8')
    if (/\bwith\s+dissolve_scene_full\b/.test(source)) helpers.add('transforms.rpy')
    if (/\bshow\s+screen\s+tear\s*\(/.test(source)) helpers.add('effects.rpy')
  }
  for (const helper of helpers) if (modScripts.has(helper)) helpers.delete(helper)
  const names = new Set([...modifications.keys()].map(n => n.toLowerCase()))
  const entries = [...modifications.values()]
  let inherited = 0
  for (const [name, entry] of original) {
    const overridden = names.has(name.toLowerCase()) || packedModPaths.has(name.toLowerCase())
    // An overridden scripts.rpa can still supply an explicitly needed helper.
    const helperArchive = overridden && name === 'game/scripts.rpa' && helpers.size > 0
    if (overridden && !helperArchive) continue
    if (engineData.test(name) && ownRuntime) continue
    if (name.startsWith('game/')) {
      const rel = name.slice(5)
      // DDLC ships singleton as a loose Python helper, not inside scripts.rpa.
      // Old mods can replace every script and still import it in python early.
      // Inherit only the known source, not stale bytecode or desktop libraries.
      const legacyHelper = rel === 'python-packages/singleton.py' && modPython !== 3
      if (strategy === 'assets' && !legacyHelper && !((legacyMas || helpers.size > 0) && rel === 'scripts.rpa') && !helpers.has(scriptKey(rel)) && !['audio.rpa','fonts.rpa','images.rpa'].includes(rel.toLowerCase())) continue
      if (script.test(rel) && modScripts.has(scriptKey(rel))) continue
      // Loose mod scripts must not coexist with inherited compiled versions
      // of the same script inside the original archive (or vice versa).
      if (rpa.test(rel)) {
        const index = await readRpaIndex(entry)
        if (!index) throw new HttpError(400, 'Cannot inspect inherited archive ' + basename(name))
        const omit = new Set(index.files.filter(file => privateData.test('game/' + file.name) || (helperArchive ? !helpers.has(scriptKey(file.name)) : script.test(file.name) && (modScripts.has(scriptKey(file.name)) || strategy === 'assets' && !helpers.has(scriptKey(file.name))))).map(file => file.name))
        if (helperArchive && omit.size === index.files.length) continue
        const helperPath = 'game/_omniplay_base_dependencies.rpa'
        if (helperArchive && (names.has(helperPath) || packedModPaths.has(helperPath))) throw new HttpError(400, 'The mod archive conflicts with an inherited dependency archive')
        entries.push({ ...entry, path: helperArchive ? helperPath : name, inherited: true, omit })
        inherited++
        continue
      }
    }
    // Base metadata must not become the mod's title or version.
    if (name === 'game/cache/build_info.json') continue
    entries.push({ ...entry, inherited: true })
    inherited++
  }
  return { source: { kind: 'zip', entries, close() { try { mod.close() } finally { base.close() } } }, strategy, inherited, ...(legacyMas ? { saveDirHint: 'Monika After Story' } : {}) }
}
