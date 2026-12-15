import express, { Router, type Request } from 'express'
import { readFile } from 'node:fs/promises'
import { saveImport } from './import-upload.js'
import type { GameRow } from '../db.js'
import { isRenpy } from '../shared/family.js'
import { SAVES_ZIP, readSaveScreenshot } from './savefile.js'
import { slotInfo } from '../shared/saveslot.js'
import { readZipEntries } from '../util/zip.js'
import { cachedCompatibility, cachedSaveMeta, cachedSceneHash } from './cache.js'
import { createSavesImportRouter } from './import-routes.js'
import { SHARED_DIRS, type SaveStore } from './store.js'
import { folderKey } from './folders.js'
import { conversionOf } from '../library/conversions.js'
import { usesSaveProfile } from './profiles.js'
import { ProjectFilesStore } from './project-files.js'
import { createProjectManagementRouter } from './project-management-routes.js'
import { projectConfig } from '../games/project-files.js'
import { isProfileArchiveFolder } from '../shared/save-profile-archive.js'
import { ARTEMIS_STORAGE_FILE } from '../shared/html.js'
import { parseArtemisSnapshot } from './artemis.js'
import type { Services } from '../services.js'
import { SYNC_SETTING, downloadSync, syncCodesOn, uploadSync } from './sync.js'
import { dirSize, sha1 } from '../util/fsx.js'
import { HttpError, assertSlug, cleanRelPath, isSaveDirName } from '../util/paths.js'
import type { SaveSlot, SaveVersions, SavesResponse, SyncDownloaded } from '../shared/api.js'


/** A person's saves of one game, at /api/saves/<game>. */
function gameSaves(s: Services): Router {
  const { db, content, saveStores } = s
  const { syncServer, saveLimits: limits } = s.cfg
  const router = Router({ caseSensitive: true, strict: true })
  const me = () => s.accounts.current().id
  // What each person's saves and their history take, counted again at most every 5 seconds.
  const used = new Map<string, { at: number; size: Promise<{ bytes: number; files: number }> }>()
  const usedSize = (store: SaveStore = s.saves) => {
    let u = used.get(store.root)
    if (!u || Date.now() - u.at > 5000) {
      u = { at: Date.now(), size: Promise.all([dirSize(store.root), dirSize(store.historyRoot)]).then(([a, b]) => ({ bytes: a.bytes + b.bytes, files: a.files + b.files })) }
      used.set(store.root, u)
    }
    return u.size
  }

  const game = (req: Request): GameRow => content.game(req.params.id)
  const allowedDir = (dir: string): boolean => {
    if (dir === 'tokens' || dir === 'persistent') return true
    const games = db.allGames().filter((g) => g.save_dir === dir)
    // Restricted users may not discover an unclassified folder through another game's runtime.
    return games.length ? games.some((g) => !content.hides(g)) : !content.hides({ adult: 0, recipe_id: '' })
  }

  const requireSaveDir = (g: GameRow): string => {
    if (!g.save_dir) throw new HttpError(409, 'The save folder of this game is not known yet. Start the game once, or set it in the game settings.')
    return g.save_dir
  }

  const scope = (g: GameRow) => {
    if (g.engine && usesSaveProfile(s.cfg, g, db, me())) return saveStores.profile(me(), g.id)
    return { profile: null, store: s.saves, dir: g.save_dir, noteDir: g.save_dir }
  }
  const runtimeScope = (req: Request, g: GameRow) => {
    const active = scope(g)
    const supplied = req.header('x-omniplay-save-profile')
    if (active.profile ? supplied !== active.profile.id : supplied !== undefined) throw new HttpError(412, 'This save profile is no longer active. Reopen the game.')
    return active
  }
  const personalProject = async (g: GameRow, active: ReturnType<typeof scope>) => {
    if (!active.profile || s.cfg.demo) return null
    const config = await projectConfig(g, s.builds)
    return config && { config, journal: new ProjectFilesStore(active.store, active.dir, config.policy, config.baseBuild) }
  }
  const projectRequest = async (req: Request) => {
    const g = game(req), active = runtimeScope(req, g)
    const project = await personalProject(g, active)
    if (!project) throw new HttpError(404, 'Personal project files are not enabled for this installation')
    if (req.body?.baseBuild !== project.config.baseBuild) throw new HttpError(412, 'The project build changed. Reopen the game.')
    return project.journal
  }
  router.use(createProjectManagementRouter(s))
  router.post('/:id/project/prepare', async (req, res) => {
    const journal = await projectRequest(req)
    const committed = await journal.prepare(req.body?.id, req.body?.expectedRevision, req.body?.changes)
    res.json({ committed })
  })
  router.post('/:id/project/commit', async (req, res) => {
    const journal = await projectRequest(req)
    res.json({ snapshot: await journal.commit(req.body?.id) })
  })
  router.post('/:id/project/reset', async (req, res) => {
    const journal = await projectRequest(req)
    res.json({ snapshot: await journal.reset(req.body?.expectedRevision, req.body?.previousBase) })
  })

  const runtimePath = (req: Request, g: GameRow) => {
    const active = runtimeScope(req, g)
    if (!active.profile) return { ...resolvePath(req.query['path']), store: active.store, noteDir: null }
    const rel = cleanRelPath(req.query['path'])
    const slash = rel.indexOf('/')
    if (slash < 1) throw new HttpError(400, 'Path must be inside a save folder')
    const top = rel.slice(0, slash), name = rel.slice(slash + 1)
    if (top === 'tokens') return { dir: top, name, store: s.saves, noteDir: null }
    if (top === 'persistent') return { dir: top, name, store: conversionOf(g.source) ? active.store : saveStores.sharedPersistent(me(), active.profile.domain), noteDir: null }
    if (!g.save_dir || top !== g.save_dir) throw new HttpError(412, 'The save folder does not belong to this profile')
    return { dir: active.dir, name, store: active.store, noteDir: active.noteDir }
  }

  const legacyVisible = (g: GameRow) => !db.allGames().some(other => folderKey(other.save_dir) === folderKey(g.save_dir) && content.hides(other))
  const profileGame = (g: GameRow) => {
    if (s.cfg.demo || !isRenpy(g) || !/^[78]\./.test(g.engine)) throw new HttpError(404, 'Save profiles are not available for this game')
    return saveStores.profile(me(), g.id)
  }
  router.get('/:id/profile', async (req, res) => {
    const g = game(req), target = profileGame(g)
    const inventory = legacyVisible(g) ? await saveStores.inspectLegacy(me(), g.id) : { candidates: [], files: [] }
    res.setHeader('Cache-Control', 'no-store')
    res.json({ profile: target.profile.id, domain: target.profile.domain, isolated: !!scope(g).profile,
      profiles: await saveStores.listProfiles(me(), g.id), ...inventory })
  })
  router.post('/:id/profile/migrate', async (req, res) => {
    const g = game(req), active = profileGame(g)
    if (!legacyVisible(g)) throw new HttpError(404, 'Save folder not found')
    if (req.body?.profile !== active.profile.id || !Array.isArray(req.body?.files) || req.body.files.some((f: unknown) => !f || typeof f !== 'object' || typeof (f as { name?: unknown }).name !== 'string' || typeof (f as { sha256?: unknown }).sha256 !== 'string')) throw new HttpError(400, 'Choose a profile and files to migrate')
    const result = await saveStores.migrateLegacy(me(), g.id, { profile: active.profile.id, files: req.body.files, keepExisting: req.body.keepExisting === true }, true)
    res.json({ profile: result.profile, imported: result.selected.length, archived: result.archived.length })
  })

  /**
   * Everything the in-game runtime needs before Ren'Py starts. ~/.renpy is one
   * central tree shared by all games, like on desktop: this game's save folder
   * and the shared folders come with their contents, every other folder only
   * as a listing (the runtime fetches those files if a game opens them).
   */
  router.get('/:id/boot', async (req, res) => {
    const g = game(req)
    const active = runtimeScope(req, g)
    const project = await personalProject(g, active)
    const readBoot = async () => {
    const projectBoot = project && await project.journal.boot(req.header('x-omniplay-project-checkpoint'), req.header('x-omniplay-project-session'))
    const files: Array<{ path: string; data: string; mtime: number }> = []
    const lazy: Array<{ path: string; size: number; mtime: number }> = []
    if (g.save_dir) {
      for (const f of await active.store.list(active.dir)) {
        if (active.profile && await cachedCompatibility(active.store, active.dir, f, active.profile.domain) === 'incompatible') continue
        files.push({ path: `${g.save_dir}/${f.name}`, data: (await active.store.read(active.dir, f.name)).toString('base64'), mtime: f.mtimeMs })
      }
    }
    if (active.profile) {
      for (const f of await s.saves.list('tokens')) files.push({ path: 'tokens/' + f.name, data: (await s.saves.read('tokens', f.name)).toString('base64'), mtime: f.mtimeMs })
      const shared = conversionOf(g.source) ? active.store : await saveStores.prepareShared(active.profile)
      for (const f of await shared.list('persistent')) {
        if (await cachedCompatibility(shared, 'persistent', f, active.profile.domain) !== 'incompatible') files.push({ path: 'persistent/' + f.name, data: (await shared.read('persistent', f.name)).toString('base64'), mtime: f.mtimeMs })
      }
    } else for (const t of await s.saves.sharedFiles()) files.push({ path: t.name, data: t.data.toString('base64'), mtime: t.mtimeMs })
    for (const dir of active.profile ? [] : await s.saves.listDirs()) {
      if (dir === g.save_dir || !allowedDir(dir)) continue
      for (const f of await s.saves.list(dir)) lazy.push({ path: `${dir}/${f.name}`, size: f.size, mtime: f.mtimeMs })
    }
    res.setHeader('Cache-Control', 'no-store')
    res.json({ saveDir: g.save_dir || null, files, lazy, serverTime: Date.now(), ...(active.profile ? { profile: active.profile.id } : {}), ...(projectBoot ? { project: projectBoot } : {}) })
    }
    if (project) await active.store.withFolder(active.dir, readBoot)
    else await readBoot()
  })

  /** The version the device last saw, for the conflict rule. Older runtimes send none. */
  const baseHeader = (req: Request): number | undefined => {
    const raw = req.header('x-base')
    return raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : undefined
  }

  /**
   * Resolves a ~/.renpy-relative path to (folder, name). Any folder is allowed:
   * games read and write each other's folders like on desktop. The game's own
   * folder is only learned from config.save_directory (POST /save-dir), never
   * guessed from paths, since a write may belong to another game's folder.
   */
  const resolvePath = (raw: unknown): { dir: string; name: string } => {
    const rel = cleanRelPath(raw)
    const slash = rel.indexOf('/')
    if (slash === -1) throw new HttpError(400, 'Path must be inside a save folder')
    const top = rel.slice(0, slash)
    const name = rel.slice(slash + 1)
    if (isProfileArchiveFolder(top) || !allowedDir(top)) throw new HttpError(404, 'Save folder not found')
    if (!isSaveDirName(top)) throw new HttpError(400, 'Invalid save folder')
    return { dir: top, name }
  }

  /** The native snapshot is not a shared Ren'Py path. Only its owning game may use it via the runtime file API. */
  const artemisPath = (g: GameRow, dir: string, name: string): boolean => {
    const reserved = name.toLowerCase() === ARTEMIS_STORAGE_FILE.toLowerCase()
    if (g.family === 'artemis' || reserved) {
      if (g.family !== 'artemis' || dir !== g.save_dir || name !== ARTEMIS_STORAGE_FILE) throw new HttpError(403, 'Artemis saves are scoped to this game')
      return true
    }
    return false
  }

  /** Raw read of any file in the central tree (lazy files in the runtime). */
  router.get('/:id/raw', async (req, res) => {
    const g = game(req)
    const { dir, name, store } = runtimePath(req, g)
    artemisPath(g, dir, name)
    const data = await store.read(dir, name)
    res.setHeader('Cache-Control', 'no-store')
    // The version sent, so a device that loads it knows what it saw.
    res.setHeader('X-Renplay-Mtime', String((await store.stat(dir, name))?.mtimeMs ?? 0))
    res.type('application/octet-stream').send(data)
  })

  // The body is refused while it arrives once it passes the limit, never held whole in memory.
  router.put('/:id/file', express.raw({ type: () => true, limit: limits.file }), async (req, res) => {
    const g = game(req)
    const { dir, name, store } = runtimePath(req, g)
    const active = runtimeScope(req, g)
    const project = store === active.store ? await personalProject(g, active) : null
    const artemis = artemisPath(g, dir, name)
    const body = req.body as Buffer
    if (!Buffer.isBuffer(body)) throw new HttpError(400, 'Expected a binary body')
    if (body.length > limits.file) throw new HttpError(413, `A save here can be at most ${Math.round(limits.file / (1 << 20))} MB`)
    if (Number.isFinite(limits.total)) {
      const size = await usedSize(store)
      if (size.bytes + body.length > limits.total || size.files >= limits.files) throw new HttpError(507, 'The saves here are full until the next fresh start')
    }
    const mtime = Number(req.header('x-mtime')) || undefined
    const base = baseHeader(req)
    if (artemis) {
      if (base === undefined) throw new HttpError(400, 'Artemis save must include its base version')
      parseArtemisSnapshot(body)
    }
    const rawUnanswered = req.header('x-unanswered')
    const unanswered = rawUnanswered && /^[0-9a-f]{1,8}:\d{1,9}$/.test(rawUnanswered) ? rawUnanswered : undefined
    const f = await store.write(dir, name, body, { mtimeMs: mtime, reason: 'game', base, unanswered, everyKind: artemis || dir === 'persistent', guard: async () => {
      const current = game(req)
      runtimeScope(req, current)
      if (project) {
        if (current.build !== g.build || req.header('x-omniplay-project-base') !== project.config.baseBuild) throw new HttpError(412, 'The project build changed. Reopen the game.')
        await project.journal.guard(req.header('x-omniplay-project-checkpoint'))
      }
    } })
    res.json({ ok: true, size: f.size, mtime: f.mtimeMs, sha1: sha1(body), ...(f.conflict ? { conflict: f.conflict } : {}) })
  })

  router.delete('/:id/file', async (req, res) => {
    const g = game(req)
    const { dir, name, store, noteDir } = runtimePath(req, g)
    const active = runtimeScope(req, g)
    const project = store === active.store ? await personalProject(g, active) : null
    if (artemisPath(g, dir, name)) throw new HttpError(400, 'Delete native saves through the game')
    const removed = await store.remove(dir, name, 'game-delete', baseHeader(req), async () => {
      const current = game(req)
      runtimeScope(req, current)
      if (project) {
        if (current.build !== g.build || req.header('x-omniplay-project-base') !== project.config.baseBuild) throw new HttpError(412, 'The project build changed. Reopen the game.')
        await project.journal.guard(req.header('x-omniplay-project-checkpoint'))
      }
    })
    // Another device saved it since this one last saw it: the save stays, and the device loads it.
    if (removed === 'changed') {
      res.status(409).json({ conflict: 'kept', mtime: (await store.stat(dir, name))?.mtimeMs ?? 0 })
      return
    }
    if (removed && name.endsWith('.save') && !name.includes('/')) saveStores.dropNote(me(), noteDir ?? dir, name)
    res.json({ ok: true })
  })

  /** Reported by the runtime after Ren'Py starts (config.save_directory). */
  router.post('/:id/save-dir', async (req, res) => {
    const g = game(req)
    const active = runtimeScope(req, g)
    const sd = req.body?.saveDir
    if (!isSaveDirName(sd) || isProfileArchiveFolder(sd) || ['tokens', 'persistent'].includes(folderKey(sd))) throw new HttpError(400, 'Invalid save folder')
    if (!active.profile && sd !== g.save_dir) {
      // Reporting a folder must not relabel a hidden game's (or an orphaned) saves as safe.
      const existing = db.allGames().filter((other) => other.id !== g.id && other.save_dir === sd)
      if (existing.some((other) => content.hides(other)) || (!existing.length && !allowedDir(sd) && (await s.saves.list(sd)).length)) throw new HttpError(404, 'Save folder not found')
    }
    let changed = false
    if (g.save_dir !== sd) {
      db.updateGame(g.id, { save_dir: sd })
      changed = true
    }
    const screen = req.body?.screen
    if (Array.isArray(screen) && screen.length === 2 && screen.every((n: unknown) => Number.isInteger(n) && (n as number) > 0 && (n as number) < 20000)) {
      if (g.screen_w !== screen[0] || g.screen_h !== screen[1]) db.updateGame(g.id, { screen_w: screen[0], screen_h: screen[1] })
    }
    res.json({ ok: true, changed, saveDir: changed ? sd : g.save_dir })
  })

  /** Save slots with metadata for the save browser. */
  router.get('/:id', async (req, res) => {
    const g = game(req)
    if (!g.save_dir) {
      res.json({ saveDir: null, slots: [], other: [], conflicts: [] } satisfies SavesResponse)
      return
    }
    const active = scope(g)
    const files = await active.store.list(active.dir)
    const notes = saveStores.notes(me(), active.noteDir)
    const slots: SaveSlot[] = []
    const other: SavesResponse['other'] = []
    for (const f of files) {
      if (!f.name.endsWith('.save') || f.name.includes('/')) {
        other.push({ name: f.name, size: f.size, mtime: f.mtimeMs })
        continue
      }
      const info = slotInfo(f.name)
      const meta = await cachedSaveMeta(active.store, active.dir, f)
      const compatibility = active.profile ? await cachedCompatibility(active.store, active.dir, f, active.profile.domain) : undefined
      slots.push({
        file: f.name,
        size: f.size,
        mtime: f.mtimeMs,
        kind: info.kind,
        label: info.label,
        page: info.page,
        slot: info.slot,
        name: meta?.name ?? '',
        ctime: meta?.ctime ? meta.ctime * 1000 : f.mtimeMs,
        renpyVersion: meta?.renpyVersion,
        gameVersion: meta?.gameVersion,
        runtime: meta?.runtime,
        // Blurred: the save's picture is the adult game's art and never leaves the server.
        screenshot: meta?.hasScreenshot && !content.blurs(g) ? `/api/saves/${g.id}/screenshot?user=${me()}&file=${encodeURIComponent(f.name)}&v=${f.mtimeMs}` : null,
        screenshotHash: meta?.hasScreenshot && content.blurs(g) ? await cachedSceneHash(active.store, active.dir, f) : null,
        valid: !!meta && compatibility !== 'incompatible',
        ...(compatibility ? { compatibility } : {}),
        title: notes.get(f.name)?.title || null,
        note: notes.get(f.name)?.note || null,
        pinnedAt: notes.get(f.name)?.pinned_at || null,
      })
    }
    slots.sort((a, b) => b.ctime - a.ctime)
    // Second versions the conflict rule kept in History during the last two weeks.
    const conflicts = await active.store.conflicts(active.dir, Date.now() - 14 * 24 * 3600_000)
    res.json({ saveDir: g.save_dir, slots, other, conflicts, sync: isRenpy(g) && syncCodesOn(db) } satisfies SavesResponse)
  })

  // ---- Ren'Py Sync codes ------------------------------------------------------

  const syncGame = (req: Request) => {
    const g = game(req)
    if (!syncCodesOn(db)) throw new HttpError(409, 'Sync codes are off. An admin can turn them on in Settings.')
    if (!isRenpy(g)) throw new HttpError(409, 'Sync codes are for Ren’Py games.')
    return { logicalDir: requireSaveDir(g), ...scope(g) }
  }

  /** A sync, counted for the usage report: it works, or the sync server (not the person) is why it did not. */
  const synced = async <T>(req: Request, run: (target: ReturnType<typeof syncGame>) => Promise<T>): Promise<T> => {
    try {
      const out = await run(syncGame(req))
      s.telemetry.feature('syncCodes')
      return out
    } catch (error) {
      if (!(error instanceof HttpError) || error.status >= 500) s.telemetry.error(db.getGame(String(req.params['id'])), 'sync', (error as Error).message)
      throw error
    }
  }

  /** Sends this person's saves of the game to Ren'Py's sync server and returns the code. */
  router.post('/:id/sync', async (req, res) => {
    res.json(await synced(req, (target) => uploadSync(syncServer, target.store, target.logicalDir, typeof req.body?.tz === 'string' ? req.body.tz : undefined, target.dir)))
  })

  /** Fetches the saves for a code made on another device. */
  router.post('/:id/sync/download', async (req, res) => {
    res.json(await synced(req, (target) => downloadSync(syncServer, target.store, target.logicalDir, req.body?.code, target.dir, target.profile?.domain)) satisfies SyncDownloaded)
  })

  /** A save's name, note and pin for this person. The save file itself is not touched. */
  router.put('/:id/meta', async (req, res) => {
    const g = game(req)
    requireSaveDir(g)
    const active = scope(g), saveDir = active.noteDir
    const file = cleanRelPath(req.query['file'])
    if (!file.endsWith('.save') || file.includes('/')) throw new HttpError(400, 'Choose a save file')
    const b = req.body ?? {}
    for (const [key, max] of [['title', 80], ['note', 500]] as const) {
      if (b[key] !== undefined && (typeof b[key] !== 'string' || b[key].length > max)) throw new HttpError(400, `The ${key === 'title' ? 'name' : 'note'} is text of up to ${max} characters`)
    }
    if (b.pinned !== undefined && typeof b.pinned !== 'boolean') throw new HttpError(400, 'Pinned must be true or false')
    const user = me()
    const row = saveStores.note(user, saveDir, file)
    const next = {
      title: b.title !== undefined ? b.title.trim() : row.title,
      note: b.note !== undefined ? b.note.trim() : row.note,
      pinned_at: b.pinned === undefined ? row.pinned_at : b.pinned ? row.pinned_at || new Date().toISOString() : '',
    }
    // What the save holds, so the name follows it when Ren'Py moves it to another file.
    const held = await active.store.read(active.dir, file).then(sha1, () => '')
    saveStores.setNote(user, saveDir, file, next, held)
    res.json({ ok: true, title: next.title || null, note: next.note || null, pinnedAt: next.pinned_at || null })
  })

  router.get('/:id/screenshot', async (req, res) => {
    const g = game(req)
    if (content.blurs(g)) throw new HttpError(404, 'No screenshot')
    const name = cleanRelPath(req.query['file'])
    requireSaveDir(g)
    const active = scope(g)
    const png = await readSaveScreenshot(await active.store.read(active.dir, name))
    if (!png) throw new HttpError(404, 'No screenshot')
    if (req.query['user'] !== undefined && req.query['user'] !== String(me())) throw new HttpError(404, 'Screenshot not found')
    res.setHeader('Cache-Control', 'private, no-store')
    res.type('png').send(png)
  })

  router.get('/:id/download', async (req, res) => {
    const g = game(req)
    const name = cleanRelPath(req.query['file'])
    requireSaveDir(g)
    const active = scope(g)
    const data = await active.store.read(active.dir, name)
    res.attachment(name.split('/').pop()!)
    res.type('application/octet-stream').send(data)
  })

  router.delete('/:id/slot', async (req, res) => {
    const g = game(req)
    const file = cleanRelPath(req.query['file'])
    requireSaveDir(g)
    const active = scope(g)
    const ok = await active.store.remove(active.dir, file, 'user-delete')
    if (!ok) throw new HttpError(404, 'Save not found')
    saveStores.dropNote(me(), active.noteDir, file)
    res.json({ ok: true })
  })

  router.get('/:id/export', async (req, res) => {
    const g = game(req)
    const dir = requireSaveDir(g)
    res.attachment(`${g.id}-saves-${new Date().toISOString().slice(0, 10)}.zip`)
    res.type('application/zip')
    if (req.query['recovery'] === '1') {
      profileGame(g)
      if (!legacyVisible(g) || typeof req.query['profile'] !== 'string') throw new HttpError(404, 'Save profile not found')
      await saveStores.exportRecovery(me(), g.id, req.query['profile'], res)
      return
    }
    if (req.query['legacy'] === '1') {
      profileGame(g)
      if (!legacyVisible(g)) throw new HttpError(404, 'Save folder not found')
      await s.saves.exportZip([dir], res, { tokensStore: req.query['tokens'] === '1' ? s.saves : undefined })
      return
    }
    const active = typeof req.query['profile'] === 'string' ? saveStores.profileById(me(), g.id, req.query['profile']) : scope(g)
    if (active.profile) await active.store.exportZip([active.dir], res, { names: { [active.dir]: dir }, tokensStore: req.query['tokens'] === '1' ? s.saves : undefined })
    else await s.saves.exportZip([dir], res, { includeTokens: req.query['tokens'] === '1' })
  })

  router.post('/:id/import', saveImport('files', async (req, res) => {
    const g = game(req)
    const dir = requireSaveDir(g)
    const active = typeof req.query['profile'] === 'string' ? saveStores.profileById(me(), g.id, req.query['profile']) : scope(g)
    const files = (req.files as Express.Multer.File[] | undefined) ?? []
    if (!files.length) throw new HttpError(400, 'No files uploaded')
    // Process one bounded file at a time, never materialize the multipart request in memory.
    const report = { imported: [] as string[], skipped: [] as Array<{ name: string; reason: string }>, trustedKeys: 0 }
    for (const f of files) {
      const part = await active.store.importFiles(active.dir, [{ filename: Buffer.from(f.originalname, 'latin1').toString('utf-8'), data: await readFile(f.path) }], { logicalDir: dir, tokensStore: s.saves })
      report.imported.push(...part.imported); report.skipped.push(...part.skipped); report.trustedKeys += part.trustedKeys
    }
    s.telemetry.feature('saveImports')
    res.json(report)
  }))

  /** Copies a save to another game (e.g. carry the end of season 1 into season 2). */
  router.post('/:id/copy', async (req, res) => {
    const g = game(req)
    const target = db.getGame(assertSlug(req.body?.target))
    if (!target || content.hides(target)) throw new HttpError(404, 'Target game not found')
    requireSaveDir(g)
    requireSaveDir(target)
    const from = scope(g), to = scope(target)
    if (from.profile && to.profile && from.profile.domain !== to.profile.domain) throw new HttpError(422, 'Choose a destination using the same Python generation')
    const file = cleanRelPath(req.body?.file)
    if (!file.endsWith('.save') || file.includes('/')) throw new HttpError(400, 'Choose a save slot')
    const name = await from.store.copySave(from.dir, file, to.dir, to.store)
    res.json({ ok: true, file: name, target: target.id })
  })

  router.get('/:id/history', async (req, res) => {
    const g = game(req)
    const name = typeof req.query['file'] === 'string' ? cleanRelPath(req.query['file']) : undefined
    requireSaveDir(g)
    const active = scope(g)
    res.json({ versions: await active.store.history(active.dir, name) } satisfies SaveVersions)
  })

  router.post('/:id/history/restore', async (req, res) => {
    const g = game(req)
    const id = req.body?.id
    if (typeof id !== 'string') throw new HttpError(400, 'Missing version id')
    requireSaveDir(g)
    const active = scope(g)
    const f = await active.store.restoreVersion(active.dir, id)
    res.json({ ok: true, file: f })
  })

  return router
}

/**
 * Every saves route: a person's saves of each game, the guided import and the export of all of
 * them, an admin's copy, export and import of a person's saves, sync codes and the save backups.
 */
export function createSavesRouter(s: Services): Router {
  const { db, content, saveStores, backups } = s
  const router = Router({ caseSensitive: true, strict: true })
  router.use('/saves', gameSaves(s))
  router.use('/saves-import', createSavesImportRouter(s))

  /** All save folders (including ones without a game) as one zip. */
  router.get('/saves-export', async (_req, res) => {
    const store = s.saves
    // The export is of what this person may see. Hidden games' saves stay where they are.
    const dirs = new Set(content.visibleSaveDirs([...await store.listDirs(), ...db.allGames().map((g) => g.save_dir).filter(Boolean)]))
    res.attachment(`renplay-saves-${new Date().toISOString().slice(0, 10)}.zip`)
    res.type('application/zip')
    await saveStores.exportAll(s.accounts.current().id, [...dirs], db.allGames().filter(g => !content.hides(g)), res)
  })

  // An admin's actions on a person's saves. The copy takes what the admin may see.
  router.post('/users/:id/saves/copy', async (req, res) => {
    const from = Number(req.params.id), to = Number(req.body?.target), game = req.body?.game
    let dirs: string[], gameIds: string[]
    if (game) {
      const g = db.getGame(game)
      if (!g?.save_dir || content.hides(g)) throw new HttpError(404, 'Game save folder not found')
      dirs = usesSaveProfile(s.cfg, g, db, from) ? ['tokens'] : [g.save_dir, 'tokens']
      gameIds = [g.id]
    } else {
      dirs = [...content.visibleSaveDirs(await saveStores.of(from).listDirs()), ...SHARED_DIRS]
      gameIds = db.allGames().filter(g => !content.hides(g)).map(g => g.id)
    }
    res.json({ copied: await saveStores.copy(from, to, dirs, gameIds) })
  })
  router.get('/users/:id/saves/export', async (req, res) => {
    const id = Number(req.params.id), store = saveStores.of(id)
    res.attachment(`renplay-user-${id}-saves.zip`).type('application/zip')
    await saveStores.exportAll(id, content.visibleSaveDirs(await store.listDirs()), db.allGames().filter(g => !content.hides(g)), res)
  })
  router.post('/users/:id/saves/import', saveImport('file', async (req, res) => {
    const user = Number(req.params.id), target = saveStores.of(user)
    const visibleGames = db.allGames().filter(g => !content.hides(g))
    if (!req.file) throw new HttpError(400, 'Upload a save folder zip')
    const entries = await readZipEntries(req.file.path, () => true, SAVES_ZIP)
    const files = [...entries].filter(([path]) => path !== '.omniplay-archive.json').map(([path, data]) => {
      const rel = cleanRelPath(path), slash = rel.indexOf('/'), dir = rel.slice(0, slash)
      if (slash < 1 || !isSaveDirName(dir)) throw new HttpError(400, 'Zip entries must be inside save folders')
      const dest = isProfileArchiveFolder(dir) ? saveStores.archiveDestination(user, dir, visibleGames) : { store: target, dir }
      return { ...dest, file: rel.slice(slash + 1), data }
    })
    for (const f of files) {
      if (f.dir === 'tokens' && f.file === 'security_keys.txt') await target.mergeSecurityKeys(f.data.toString('utf-8'))
      else await f.store.write(f.dir, f.file, f.data, { reason: 'user-import' })
    }
    s.telemetry.feature('saveImports')
    res.json({ imported: files.length })
  }))

  router.put('/system/sync', (req, res) => {
    if (typeof req.body?.on !== 'boolean') throw new HttpError(400, 'Expected { on: true or false }')
    db.setSetting(SYNC_SETTING, req.body.on)
    res.json({ on: req.body.on })
  })

  router.get('/system/backups', async (_req, res) => {
    res.json(await backups.info())
  })
  router.post('/system/backups', async (_req, res) => {
    if (!backups.dir) throw new HttpError(409, 'Save backups are off. Set RENPLAY_BACKUP_DIR to a folder to turn them on.')
    const name = await backups.run()
    res.json({ ok: true, name, ...(await backups.info()) })
  })
  router.get('/system/backups/:name', (req, res, next) => {
    const path = backups.path(req.params.name)
    if (!path) throw new HttpError(404, 'Backup not found')
    res.download(path, req.params.name, (err) => err && next(new HttpError(404, 'Backup not found')))
  })

  return router
}
