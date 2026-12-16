import { mkdir, rename, rm, stat, unlink } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { viewer } from '../accounts/context.js'
import { archiveIdentity, keepDownloads } from '../library/archives.js'
import { baseOf, newBuildId, type BuildInfo, type Builds } from '../games/builds.js'
import type { Catalog } from '../catalog/catalog.js'
import type { ContentMode } from '../content/mode.js'
import type { BuildSettings, RecipeMatch } from '../shared/recipe.js'
import type { Config } from '../config.js'
import { parseJson, type BuildOptions, type Db, type GameRow, type GameSource } from '../db.js'
import { type EngineStore } from '../engines.js'
import type { JobContext, JobManager } from '../jobs/manager.js'
import type { Overlays } from '../games/mods.js'
import { dirSize, exists, sha1, sha256File } from '../util/fsx.js'
import { projectPathAllowed, projectPolicyFor } from '../shared/project-files.js'
import { HttpError, cleanRelPath, isSlug, safeJoin } from '../util/paths.js'
import { extractWithBsdtar, openDir, openZip, readAll, sniffArchive, type ArchiveSource, type SourceEntry } from './archive.js'
import { assemble, RangeStream } from './assemble.js'
import { nameVersionFromSource, pythonOf, renpyVersionFromVc, saveDirFromRpyc, saveDirFromSource, vcNeedsInit } from './detect.js'
import { defaultImagePolicy, imageConcurrency } from './optimize.js'
import { PackWriter, writeIndex } from './pack.js'
import { DEFAULT_PROGRESSIVE_RULES, buildRules, excluder, parseRules } from './progressive.js'
import { detectEngine } from './family.js'
import type { ArchiveInfo, EngineInfo } from '../shared/api.js'
import { extractHtml, storyId, versionFromName } from './html.js'
import { artemisSaveDir, packArtemis } from './artemis.js'
import { detectLayout, extractProject } from './project.js'
import { combineDdlc, ddlcBaseRoot } from './conversion.js'
import { archiveNeeded, conversionOf } from '../library/conversions.js'
import { storyFilesPolicy } from '../shared/project-files.js'
import type { ConversionRequest } from '../shared/conversions.js'
import { readRpaIndex, splitRpa } from './rpa.js'

export interface ImportParams {
  /** An archive in the archives folder (copied there, or uploaded). */
  source: { kind: 'archive'; path: string }
  /** Install into this game (update or reinstall). */
  game?: string
  /** Explicitly create another independent Ren'Py installation. */
  separate?: boolean
  conversion?: ConversionRequest
  recipeId?: string
  /** Engine version to build with instead of the recipe's or the newest matching one. */
  engine?: string
  reapplyMods?: boolean
  /** The person who started it: Choose artwork opens for them alone. */
  by?: number
}

/** Queues an install for the signed-in person. */
export function enqueueImport(jobs: JobManager, params: Omit<ImportParams, 'by'>): string {
  return jobs.enqueue('import', params.game ?? '', { ...params, engine: params.engine || undefined, by: viewer()?.user.id } satisfies ImportParams)
}

export interface ImportDeps {
  cfg: Config
  db: Db
  builds: Builds
  engines: EngineStore
  overlays: Overlays
  catalog: Catalog
  content: ContentMode
}

/**
 * The library entry an install goes into: the one asked for, the one linked to the matched
 * recipe, or one with the same save folder. Seasons and spin-offs often share a save folder (that
 * is how a sequel reads the earlier saves), so a game already linked to another recipe is never
 * taken over through its save folder.
 */
export function existingGame(db: Db, game: string | undefined, recipeId: string | undefined, saveDir: string | undefined, separate = false): GameRow | null {
  if (separate) return null
  if (game) return db.getGame(game)
  const byRecipe = recipeId ? db.gameByRecipe(recipeId) : null
  if (byRecipe && !byRecipe.separate_installation) return byRecipe
  if (!saveDir) return null
  return db.gamesBySaveDir(saveDir).find((g) => !g.separate_installation && (!recipeId || !g.recipe_id || g.recipe_id === recipeId)) ?? null
}

export async function runImport(ctx: JobContext<ImportParams>, deps: ImportDeps): Promise<unknown> {
  const result = await install(ctx, deps)
  // After install() closed the archive: on NFS, deleting an open file leaves a hidden copy behind.
  // Keep the original archive for experimental native-engine reinstalls and rollback.
  if (!ctx.params.separate && !ctx.params.conversion && !(result && typeof result === 'object' && 'ddlcBase' in result && result.ddlcBase) && !(result && typeof result === 'object' && 'family' in result && result.family === 'artemis')) await deleteSource(ctx, deps)
  return result
}

/** Removes only a completed, unchanged upload. Failure only costs space. */
export async function deleteSource(ctx: JobContext<ImportParams>, deps: ImportDeps): Promise<void> {
  if (keepDownloads(deps.cfg, deps.db)) return
  const rel = cleanRelPath(ctx.params.source.path)
  if (archiveNeeded(deps.db, rel)) return
  const path = safeJoin(deps.cfg.archivesDir, rel)
  try {
    const st = await stat(path)
    if (!st.isFile() || !deps.db.isUploadedArchive(rel, archiveIdentity(st))) return
    await unlink(path)
    deps.db.deleteArchive(rel)
    ctx.log(`Deleted ${rel} (${(st.size / 1e9).toFixed(2)} GB) from the archives folder; add it again to reinstall`)
  } catch (e) {
    ctx.log(`Could not delete ${rel}: ${(e as Error).message}`)
  }
}

async function install(ctx: JobContext<ImportParams>, deps: ImportDeps): Promise<unknown> {
  const { cfg, db, builds, engines, catalog, content } = deps
  const p = ctx.params
  const target = p.game ? db.getGame(p.game) : null
  const previousConversion = target ? conversionOf(target.source) : undefined
  if (p.game && p.conversion && !previousConversion) throw new HttpError(409, 'A mod cannot replace another game')
  if (previousConversion && !p.conversion) throw new HttpError(409, 'Use the mod reinstall or update workflow')
  if (previousConversion && p.conversion?.baseArchive !== previousConversion.baseArchive) throw new HttpError(409, 'Use a new installation to change the mod base')
  if (p.conversion && p.recipeId) throw new HttpError(400, 'A mod installation has its own identity, not a base game recipe')
  if (p.separate && p.game) throw new HttpError(409, 'Choose a separate installation or an update target, not both')
  const work = join(cfg.workDir, ctx.id)
  await rm(work, { recursive: true, force: true })
  await mkdir(work, { recursive: true })
  let src: ArchiveSource | null = null, conversionSaveDir: string | undefined
  try {
    // 1. Source archive.
    const source: GameSource = {}
    const archivePath = safeJoin(cfg.archivesDir, cleanRelPath(p.source.path))
    if (!(await exists(archivePath))) throw new Error(`Archive not found: ${p.source.path}`)
    source.archive = relative(cfg.archivesDir, archivePath)
    const st = await stat(archivePath)
    source.size = st.size
    const known = db.getArchive(source.archive)
    if (known?.sha256 && known.size === st.size && known.mtime_ms === Math.floor(st.mtimeMs)) source.sha256 = known.sha256
    ctx.log(`Source: ${source.archive} (${(st.size / 1e9).toFixed(2)} GB)`)

    // 2. Recipe.
    let match: RecipeMatch | null = null
    if (p.recipeId) {
      const recipe = catalog.recipe(p.recipeId)
      if (!recipe) throw new Error(`Recipe ${p.recipeId} is not in the catalog`)
      const auto = catalog.match({ name: source.archive, size: source.size, sha256: source.sha256 })
      match = auto?.recipe.id === recipe.id ? auto : { recipe, release: null, exact: false }
    } else if (!p.conversion) {
      match = catalog.match({ name: source.archive, size: source.size, sha256: source.sha256 })
    }
    // The route refuses adult games up front; this catches a switch to off while the job waited.
    if (content.hidesRecipe(match?.recipe.nsfw) || (p.recipeId && catalog.isAdultId(p.recipeId) && content.hidesRecipe(true))) throw new Error('This is an adult game, and adult games are off on this Renplay.')
    if (match) ctx.log(`Recipe: ${match.recipe.id}${match.release ? ` (${match.release.version}, ${match.release.status})` : ' (unlisted version)'}`)
    const settings = match ? catalog.settings(match.recipe, match.release) : {}

    // 3. Open.
    ctx.progress('Opening archive')
    const type = await sniffArchive(archivePath)
    if (type === 'zip') src = await openZip(archivePath)
    else if (type === '7z' || type === 'rar' || type === 'tar') {
      ctx.progress('Unpacking archive', 0, `${type} archives are unpacked to scratch space first`)
      await extractWithBsdtar(archivePath, join(work, 'raw'), ctx.signal, (l) => ctx.log(l))
      src = await openDir(join(work, 'raw'))
    } else throw new Error('Unsupported archive format (expected zip, 7z, rar or tar)')
    if (p.conversion) {
      if (catalog.archiveHidden(source.archive, source.size)) throw new HttpError(404, 'Mod archive not found')
      const baseRel = cleanRelPath(p.conversion.baseArchive)
      if (baseRel === source.archive) throw new HttpError(400, 'Choose a different original DDLC archive')
      const basePath = safeJoin(cfg.archivesDir, baseRel)
      const baseStat = await stat(basePath).catch(() => null)
      if (!baseStat?.isFile() || catalog.archiveHidden(baseRel, baseStat.size)) throw new HttpError(404, 'Original DDLC archive not found')
      if (await sniffArchive(basePath) !== 'zip') throw new HttpError(400, 'Use the original DDLC PC ZIP as the base')
      const baseSha256 = await sha256File(basePath)
      if (previousConversion && baseSha256 !== previousConversion.baseSha256) throw new HttpError(409, 'The original archive has changed. Install a new mod copy or restore the original archive')
      source.sha256 = await sha256File(archivePath)
      const priorSource = target ? parseJson<GameSource>(target.source, {}) : undefined
      if (priorSource && priorSource.archive === source.archive && priorSource.sha256 && priorSource.sha256 !== source.sha256) throw new HttpError(409, 'The mod archive changed. Upload the update under a new filename')
      const base = await openZip(basePath)
      try {
        const combined = await combineDdlc(base, src, p.conversion.strategy)
        src = combined.source
        conversionSaveDir = combined.saveDirHint
        source.conversion = { kind: 'ddlc', baseArchive: baseRel, baseSha256, strategy: combined.strategy, title: p.conversion.title }
        ctx.log('DDLC mod: ' + combined.strategy + ', inherited ' + combined.inherited + ' entries from ' + baseRel)
      } catch (e) { base.close(); throw e }
    } else if (ddlcBaseRoot(src.entries) !== null) source.ddlcBase = true
    const layout = detectLayout(src.entries)
    if (!layout) {
      if (p.separate) throw new HttpError(409, 'Separate installations are for Ren’Py games only')
      const other = await detectEngine(src.entries, null)
      if (other?.family === 'artemis' && other.installable && other.entry) {
        if (content.hidesRecipe(true)) throw new Error('This experimental game is hidden by the content settings.')
        return await installHtml(ctx, deps, { src, engine: other, source, match: null, settings: {}, work, archiveName: basename(archivePath) })
      }
      // HTML games and Unity and Godot web builds are web pages already: same path.
      if ((other?.family === 'html' || other?.kind === 'unity-webgl' || other?.kind === 'godot-web') && other.installable && other.entry) {
        return await installHtml(ctx, deps, { src, engine: other, source, match, settings, work, archiveName: basename(archivePath) })
      }
      if (other) throw new Error(`This is a ${other.label} game. ${other.reason ?? ''}`.trim())
      throw new Error('No game found in the archive (no Ren’Py game/ folder with scripts, no page or game pack)')
    }
    if (layout.kind === 'web') throw new Error('This is a web build. Use the game’s PC download. Renplay builds the web version itself.')

    // 4. Engine, from the recipe or the game's own Ren'Py version.
    const python = pythonOf(src.entries.map((e) => e.path), layout.root)
    const gameRenpy = await renpyVersionOf((p) => src!.entries.find((e) => e.path === layout.root + p), python)
    const previousEngine = (p.game ? db.getGame(p.game) : match ? db.gameByRecipe(match.recipe.id) : null)?.engine
    const madeWith = gameRenpy ?? match?.release?.madeWith
    const sourceMajor = Number((madeWith ?? '').split('.')[0]) || undefined
    const generation = python === 2 || (sourceMajor !== undefined && sourceMajor <= 7 && python !== 3) ? 7
      : python === 3 || sourceMajor !== undefined ? 8 : undefined
    const recipeEngine = settings.engine
    const compatibleRecipe = recipeEngine && (!generation || recipeEngine.startsWith('7.') === (generation === 7)) ? recipeEngine : undefined
    const engine = await engines.pick(p.engine ?? (previousEngine || compatibleRecipe), madeWith, python)
    const legacy = engine.startsWith('7.')
    if (legacy) ctx.log('Experimental native Python 2.7 browser runtime. Ren’Py 6 games run through Ren’Py 7 compatibility. Some older scripts and platform-specific libraries may still fail.')
    ctx.log(`Game made with Ren'Py ${madeWith ?? 'unknown'}, Python ${python ?? 'unknown'}. Building with engine ${engine}`)
    if (!legacy && gameRenpy && Number(gameRenpy.split('.')[0]) < Number(engine.split('.')[0])) {
      ctx.log(`Made with an older Ren'Py: most such games work on the newer engine, but Python 2 code in the game can fail while playing. Report problems to the catalog.`)
    }
    const engineDir = await engines.ensure(engine, ctx)

    // 5. Extract and optimize.
    const options: BuildOptions = {
      optimizeImages: settings.optimize ?? true,
      imageQuality: settings.quality ?? cfg.imageQuality,
    }
    const policy = { ...defaultImagePolicy(options.imageQuality), enabled: options.optimizeImages !== false }
    const staging = join(work, 'build')
    await mkdir(staging, { recursive: true })
    // A progressive_download.txt shipped by the developer replaces the defaults.
    const shipped = src.entries.find((e) => e.path === `${layout.root}progressive_download.txt`)
    const baseRules = shipped ? (await readAll(await shipped.open(), 1 << 20)).toString('utf-8') : DEFAULT_PROGRESSIVE_RULES
    if (shipped) ctx.log('Using the game’s own progressive_download.txt')
    const rules = parseRules(buildRules(settings.keep, baseRules))

    // Recipe patches and re-applied mods replace game files; hidden files are left out.
    const existingForMods = p.reapplyMods ? (p.game ? db.getGame(p.game) : match ? db.gameByRecipe(match.recipe.id) : null) : null
    const extra = match ? await catalog.patches(match.recipe, ctx) : new Map<string, Buffer>()
    const skip = new Set<string>(extra.keys())
    if (existingForMods) {
      const mods = await deps.overlays.forBuild(existingForMods.id)
      for (const [rel, data] of mods.files) {
        extra.set(rel, data)
        skip.add(rel)
      }
      for (const h of mods.hidden) skip.add(h)
      if (mods.files.size + mods.hidden.size) ctx.log(`Re-applying ${mods.files.size} modded and ${mods.hidden.size} hidden files`)
    }

    // 5. Extract and optimize, straight into the packs.
    const assets = new PackWriter(join(staging, 'assets.pack'))
    const zipPack = new PackWriter(join(work, 'zip.pack'))
    let res
    try {
      res = await extractProject(src, layout.root, staging, policy, imageConcurrency(cfg.imageConcurrency), ctx, rules, { assets, zip: zipPack, skip, retainDdlcArchives: !!p.conversion }, excluder(settings.exclude))
      // The zip pack is read back, so everything must be on disk first.
      await zipPack.close()
      const aside = legacy ? 0 : await setSourcesAside(join(work, 'zip.pack'), zipPack, assets)
      if (aside) ctx.log(`${aside} scripts load from the game's compiled .rpyc files; their .rpy sources stay in the build for mods`)
    } finally {
      await Promise.allSettled([assets.close(), zipPack.close()])
    }
    const mutablePolicy = (p.conversion || source.ddlcBase) ? storyFilesPolicy() : projectPolicyFor({ title: res.meta.title ?? match?.recipe.title, saveDir: match?.recipe.saveDir ?? res.meta.saveDir, recipeId: match?.recipe.id }, match?.recipe.build?.mutableFiles)
    const rootFiles = new Map<string, Buffer>()
    const rootNames = new Set<string>()
    let rootBytes = 0
    for (const e of src.entries) {
      if (!e.path.startsWith(layout.root)) continue
      const rel = e.path.slice(layout.root.length)
      // Preserve game-owned character resources, never arbitrary PC executables or engine files.
      if ((!/^characters\/[a-zA-Z0-9_-]+\.chr$/.test(rel) && !(mutablePolicy && rel !== 'game/firstrun' && projectPathAllowed(rel, mutablePolicy))) || rootFiles.has(rel)) continue
      if (rootNames.has(rel.toLowerCase())) throw new Error('Personal project resource names collide')
      rootNames.add(rel.toLowerCase())
      if (e.size > 8 << 20 || rootBytes + e.size > 32 << 20) throw new Error('Character resources exceed the supported size')
      const data = await readAll(await e.open(), 8 << 20)
      rootBytes += data.length
      rootFiles.set(rel, data)
    }
    if (rootFiles.size) ctx.log(`Preserving ${rootFiles.size} personal data resources in the game root`)
    if (mutablePolicy) source.sha256 ??= await sha256File(archivePath)
    src.close()
    src = null
    await rm(join(staging, 'progressive_download.txt'), { force: true })
    const s = res.stats
    ctx.log(
      `Extracted ${s.files} files, split ${s.archivesSplit} archives` +
        (s.imagesConverted ? `, converted ${s.imagesConverted} images ${(s.imageBytesBefore / 1e9).toFixed(2)} GB -> ${(s.imageBytesAfter / 1e9).toFixed(2)} GB` : ''),
    )
    const meta = res.meta
    // A recipe's folder was checked by playing; detection reads options.rpy, which other scripts
    // can override (Hero's Harem Guild sets another folder later).
    const saveDir = match?.recipe.saveDir ?? meta.saveDir ?? conversionSaveDir ?? (p.conversion ? target?.save_dir || 'DDLC-Mod' : undefined)

    // 6. Game id: the existing game, the recipe, or the title.
    const existing = existingGame(db, p.game, match?.recipe.id, saveDir, p.separate || (!!p.conversion && !p.game))
    if (p.game && !existing) throw new HttpError(404, `Game ${p.game} not found`)
    if (!p.conversion && existing && !source.ddlcBase) {
      const previous = parseJson<GameSource>(existing.source, {})
      if (previous.archive !== source.archive && (previous.ddlcBase || /^Doki Doki Literature Club!?$/i.test(existing.title))) throw new HttpError(409, 'Use Install as DDLC mod or install a separate copy. The original game is protected.')
    }
    if (existing?.family === 'artemis') throw new HttpError(409, 'Cannot replace an Artemis game with Ren’Py')
    if (existing?.engine && existing.engine.split('.')[0] !== engine.split('.')[0] && !p.engine) throw new HttpError(409, 'Changing Python generations may make existing saves incompatible. Choose the engine explicitly in Reinstall.')
    const modTitle = p.conversion ? p.conversion.title || (meta.title && !/^Doki Doki Literature Club!?$/i.test(meta.title.trim()) ? meta.title : basename(archivePath).replace(/\.[^.]+$/, '')) : undefined
    const id = existing?.id ?? (match && !db.getGame(match.recipe.id) ? match.recipe.id : builds.uniqueId(modTitle || match?.recipe.title || meta.title || basename(archivePath).replace(/\.[^.]+$/, '')))
    if (!isSlug(id)) throw new Error(`Invalid game id ${id}`)

    // 7. game.zip.
    ctx.progress('Packing game.zip', 0)
    const asm = await assemble({
      dir: staging,
      renpyZip: await engines.projectZip(engine, engineDir),
      rootFiles,
      ...(mutablePolicy ? { rootPolicy: mutablePolicy } : {}),
      legacy,
      zipPack: { path: join(work, 'zip.pack'), index: zipPack.index },
      assets: assets.index,
      rules,
      placeholders: res.placeholders,
      extra,
      ctx,
    })
    await writeIndex(join(staging, 'assets.json'), assets.index)
    await rm(join(work, 'zip.pack'), { force: true })
    ctx.log(`game.zip ${(asm.zipBytes / 1e6).toFixed(0)} MB (${asm.zipped} files), ${asm.streamed.files} files stream (${(asm.streamed.bytes / 1e9).toFixed(2)} GB)`)

    // 9. Install: rename the staging folder into place (same filesystem).
    ctx.progress('Installing')
    const build = newBuildId()
    const info: BuildInfo = {
      schema: 1,
      game: id,
      build,
      engine,
      renpyVersion: gameRenpy,
      title: modTitle || meta.title,
      version: meta.version,
      saveDir,
      screen: meta.screen,
      createdAt: new Date().toISOString(),
      images: { converted: s.imagesConverted, before: s.imageBytesBefore, after: s.imageBytesAfter },
      streamed: asm.streamed,
      zipBytes: asm.zipBytes,
      mods: p.reapplyMods && existing ? await modsInfo(deps, existing.id) : null,
      ...(mutablePolicy ? { projectPolicy: mutablePolicy, projectBase: sha1(JSON.stringify([source.sha256, ...(source.conversion ? [source.conversion.baseSha256, source.conversion.strategy] : []), engine, settings.exclude ?? [], [...extra].map(([name, data]) => [name, sha1(data)]).sort()])) } : {}),
    }
    await builds.writeInfo(staging, info)
    await mkdir(builds.gameDir(id), { recursive: true })
    await rename(staging, builds.dir(id, build))
    const size = await dirSize(builds.dir(id, build))

    const previous = existing?.build ? baseOf(existing.build) : undefined
    if (existing && !p.reapplyMods && (await deps.overlays.summary(existing.id)).files) {
      await deps.overlays.archive(existing.id)
      ctx.log('Previous mods were moved aside (not re-applied to this version)')
    }
    const recipeId = match?.recipe.id ?? existing?.recipe_id ?? ''
    const row: Partial<GameRow> = {
      status: 'installed',
      // Over an HTML game of the same id, the row becomes a Ren'Py game's again.
      family: 'renpy',
      engine_label: '',
      entry: '',
      recipe_id: recipeId,
      // Adult or not from the recipe now, not at the next catalog sync: the game is visible the moment it is installed.
      adult: catalog.adultFlag(recipeId, existing?.adult ?? 0),
      version: meta.version ?? match?.release?.version ?? '',
      renpy_version: gameRenpy ?? '',
      engine,
      build,
      size_bytes: size.bytes,
      file_count: size.files,
      source: JSON.stringify(source),
      build_options: JSON.stringify(options),
      installed_at: new Date().toISOString(),
      ...(p.conversion ? { separate_installation: 1, isolated_saves: 1 } : {}),
    }
    if (saveDir) row.save_dir = saveDir
    if (meta.screen) {
      row.screen_w = meta.screen[0]
      row.screen_h = meta.screen[1]
    }
    if (existing) db.updateGame(id, row)
    else {
      const title = modTitle || meta.title || match?.recipe.title || id
      db.insertGame({ id, title, ...row, isolated_saves: 1, ...(p.separate || p.conversion ? { separate_installation: 1 } : {}) })
      if (p.separate && !p.conversion) db.setSetting('omniplay:metadata:' + id, { title: `${title} (Copy ${id})`.slice(0, 200) })
    }

    await builds.prune(id, previous)
    await engines.prune()
    ctx.log(`Installed ${id} (build ${build}, engine ${engine}, ${(size.bytes / 1e9).toFixed(2)} GB)`)
    return { game: id, build, engine, ddlcBase: !!source.ddlcBase, size: size.bytes, zipBytes: asm.zipBytes, saveDir, title: modTitle || meta.title, version: meta.version, images: info.images, recipe: match?.recipe.id ?? null }
  } finally {
    src?.close()
    await rm(work, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Moves a script's source (.rpy, .rpym) out of game.zip when its compiled file
 * is there too, into the assets pack, where the file browser and mods find it
 * but Ren'Py does not. A .rpyc records its source's digest with a marker of
 * the Ren'Py version that wrote it, so Ren'Py 8.5 sees every older game's
 * .rpyc as stale and compiles the source again: slower, and with a stricter
 * parser and Python 3.12, which refuse code the game's own Ren'Py accepted.
 * Without the source it loads the .rpyc, as for most released games. A
 * modded source goes into game.zip again (applymods), so Ren'Py compiles it.
 */
export async function setSourcesAside(zipPackPath: string, zip: PackWriter, assets: PackWriter): Promise<number> {
  const sources = [...zip.index.keys()].filter((n) => /\.rpym?$/i.test(n) && zip.index.has(`${n}c`))
  if (!sources.length) return 0
  for (const name of sources) {
    const [offset, size] = zip.index.get(name)!
    const writer = await assets.begin(name)
    try {
      for await (const chunk of new RangeStream(zipPackPath, offset, offset + size)) await writer.write(chunk as Buffer)
    } finally {
      await writer.end()
    }
    zip.index.delete(name)
  }
  return sources.length
}

/**
 * Installs an HTML game (docs.renplay.org/engines): its folder into one pack, images as
 * WebP. No engine to fetch and no game.zip; the page is served from the pack.
 */
async function installHtml(
  ctx: JobContext<ImportParams>,
  deps: ImportDeps,
  o: { src: ArchiveSource; engine: EngineInfo; source: GameSource; match: RecipeMatch | null; settings: BuildSettings; work: string; archiveName: string },
): Promise<unknown> {
  const { cfg, db, builds } = deps
  const { engine, match, settings } = o
  const p = ctx.params
  ctx.log(`Game made with ${engine.label}; it plays as a web page, with fewer features than Ren'Py games`)
  for (const w of engine.warnings) ctx.log(w)
  const options: BuildOptions = { optimizeImages: settings.optimize ?? true, imageQuality: settings.quality ?? cfg.imageQuality }
  const policy = { ...defaultImagePolicy(options.imageQuality), enabled: options.optimizeImages !== false }
  const staging = join(o.work, 'build')
  await mkdir(staging, { recursive: true })
  const pack = new PackWriter(join(staging, 'assets.pack'))
  let s
  try {
    s = engine.family === 'artemis' ? await packArtemis(o.src, engine, pack, ctx)
      : await extractHtml(o.src, engine.root, pack, policy, imageConcurrency(cfg.imageConcurrency), ctx, excluder(settings.exclude))
  } finally {
    await pack.close()
  }
  if (!pack.index.has(engine.entry!)) throw new Error(`The game's page ${engine.entry} is missing`)
  await writeIndex(join(staging, 'assets.json'), pack.index)
  ctx.log(
    `Extracted ${s.files} files (${(s.bytes / 1e9).toFixed(2)} GB)` +
      (s.imagesConverted ? `, converted ${s.imagesConverted} images ${(s.imageBytesBefore / 1e9).toFixed(2)} GB -> ${(s.imageBytesAfter / 1e9).toFixed(2)} GB` : ''),
  )

  const title = match?.recipe.title ?? engine.title ?? o.archiveName.replace(/\.[^.]+$/, '')
  const version = match?.release?.version ?? versionFromName(o.archiveName)
  // Where the story keeps its saves: SugarCube uses its title's slug.
  // These engines previously used the recipe title or archive name. Discovering a page title
  // must not change the save folder or create a second game on reinstall.
  const legacyTitle = /^(rpgmaker-|construct-|tyrano$)/.test(engine.kind ?? '')
    ? match?.recipe.title ?? o.archiveName.replace(/\.[^.]+$/, '') : engine.title ?? title
  const saveDir = engine.family === 'artemis' ? artemisSaveDir(engine) : match?.recipe.saveDir ?? storyId(legacyTitle)
  const existing = existingGame(db, p.game, match?.recipe.id, saveDir)
  if (existing?.separate_installation || existing?.isolated_saves) throw new HttpError(409, 'Cannot replace an isolated Ren’Py installation with another engine family')
  if (existing && (engine.family === 'artemis' || existing.family === 'artemis') && (existing.family !== engine.family || existing.save_dir !== saveDir)) throw new HttpError(409, 'Cannot replace another engine or trial identity')
  if (p.game && !existing) throw new HttpError(404, `Game ${p.game} not found`)
  const id = existing?.id ?? (match && !db.getGame(match.recipe.id) ? match.recipe.id : builds.uniqueId(title))
  if (!isSlug(id)) throw new Error(`Invalid game id ${id}`)

  ctx.progress('Installing')
  const build = newBuildId()
  const images = { converted: s.imagesConverted, before: s.imageBytesBefore, after: s.imageBytesAfter }
  const info: BuildInfo = {
    schema: 1,
    game: id,
    build,
    engine: '',
    family: engine.family,
    engineLabel: engine.label,
    entry: engine.entry,
    title,
    version,
    saveDir,
    createdAt: new Date().toISOString(),
    images,
  }
  await builds.writeInfo(staging, info)
  await mkdir(builds.gameDir(id), { recursive: true })
  await rename(staging, builds.dir(id, build))
  const size = await dirSize(builds.dir(id, build))
  const previous = existing?.build ? baseOf(existing.build) : undefined
  const recipeId = match?.recipe.id ?? existing?.recipe_id ?? ''
  const row: Partial<GameRow> = {
    status: 'installed',
    recipe_id: recipeId,
    adult: engine.family === 'artemis' ? 1 : deps.catalog.adultFlag(recipeId, existing?.adult ?? 0),
    version: version ?? '',
    renpy_version: engine.version ?? '',
    engine: '',
    family: engine.family,
    engine_label: engine.label,
    entry: engine.entry!,
    build,
    size_bytes: size.bytes,
    file_count: size.files,
    save_dir: saveDir,
    source: JSON.stringify(o.source),
    build_options: JSON.stringify(options),
    installed_at: new Date().toISOString(),
  }
  if (existing) db.updateGame(id, row)
  else db.insertGame({ id, title, ...row })
  await builds.prune(id, previous)
  ctx.log(`Installed ${id} (build ${build}, ${engine.label}, ${(size.bytes / 1e9).toFixed(2)} GB)`)
  return { game: id, build, family: engine.family, size: size.bytes, saveDir, title, version, images, recipe: match?.recipe.id ?? null }
}

async function modsInfo(deps: ImportDeps, id: string): Promise<BuildInfo['mods']> {
  const s = await deps.overlays.summary(id)
  return s.files + s.deleted ? { hash: s.hash, files: s.files + s.deleted } : null
}

// ---- Archive inspection (fast, no extraction) ------------------------------

/** Bump when inspectArchive learns to find more. 2: Ren'Py 7 versions. 3: other engines. 4: browser game start pages. 5: Artemis PF8 recognition. 6: experimental Artemis import. 7: persistent Artemis saves. 8: older Ren'Py version detection. */
export const INSPECT_VERSION = 9

/**
 * Reads metadata from a zip without extracting it. Script archives (.rpa) are
 * only read when small, so the save folder of a game that keeps its scripts in
 * a large one is known once it is installed.
 */
export async function inspectArchive(path: string): Promise<ArchiveInfo> {
  const type = await sniffArchive(path)
  if (type !== 'zip') return { type, layout: null, files: 0, v: INSPECT_VERSION }
  const src = await openZip(path)
  try {
    const layout = detectLayout(src.entries)
    const engine = await detectEngine(src.entries, layout)
    const info: ArchiveInfo = { type, layout: layout?.kind ?? null, files: src.entries.length, engine: engine ?? undefined, v: INSPECT_VERSION, ...(ddlcBaseRoot(src.entries) !== null ? { ddlcBase: true } : {}) }
    if (engine && engine.family !== 'renpy') info.title = engine.title
    if (engine?.family === 'artemis' && engine.installable) info.saveDir = artemisSaveDir(engine)
    if (!layout || layout.kind === 'web') return info
    const root = layout.root
    const byPath = new Map(src.entries.map((e) => [e.path, e]))
    const bi = byPath.get(root + 'game/cache/build_info.json')
    if (bi) {
      const j = parseJson<{ name?: string; version?: string }>((await readAll(await bi.open(), 1 << 20)).toString('utf-8'), {})
      info.title = j.name
      info.version = j.version
    }
    info.renpyVersion = await renpyVersionOf((p) => byPath.get(root + p), pythonOf(src.entries.map((e) => e.path), root))
    const consider = (name: string, data: Buffer) => {
      if (name.endsWith('.rpy')) {
        const text = data.toString('utf-8')
        info.saveDir ??= saveDirFromSource(text) ?? undefined
        const nv = nameVersionFromSource(text)
        info.title ??= nv.name
        info.version ??= nv.version
      } else if (name.endsWith('.rpyc')) info.saveDir ??= saveDirFromRpyc(data) ?? undefined
    }
    for (const e of src.entries) {
      if (e.path.startsWith(root + 'game/') && /options\.rpyc?$/i.test(e.path) && e.size < 4 << 20) consider(e.path, await readAll(await e.open()))
    }
    if (!info.saveDir) {
      const rpas = src.entries.filter((e) => e.path.startsWith(root + 'game/') && e.path.endsWith('.rpa') && e.size < 512 << 20)
      rpas.sort((a, b) => Number(!/script/i.test(a.path)) - Number(!/script/i.test(b.path)) || a.size - b.size)
      for (const e of rpas.slice(0, 4)) {
        const idx = await readRpaIndex(e).catch(() => null)
        const want = idx?.files.filter((f) => /(^|\/)options\.rpyc?$/i.test(f.name) && f.segments.reduce((n, s) => n + s.length + s.prefix.length, 0) < 4 << 20) ?? []
        if (!want.length) continue
        await splitRpa(e, want, {
          open: async (name) => {
            const chunks: Buffer[] = []
            return { write: (c) => void chunks.push(Buffer.from(c)), end: async () => consider(name, Buffer.concat(chunks)) }
          },
        })
        if (info.saveDir) break
      }
    }
    return info
  } finally {
    src.close()
  }
}

/** The game's Ren'Py version from its renpy/ folder (see renpyVersionFromVc). */
async function renpyVersionOf(find: (path: string) => SourceEntry | undefined, python?: 2 | 3): Promise<string | undefined> {
  const vc = find('renpy/vc_version.py')
  const text = async (e: SourceEntry) => (await readAll(await e.open(), 1 << 20)).toString('utf-8')
  const src = vc ? await text(vc) : ''
  const init = vcNeedsInit(src) ? find('renpy/__init__.py') : undefined
  return renpyVersionFromVc(src, init ? await text(init) : undefined, python)
}
