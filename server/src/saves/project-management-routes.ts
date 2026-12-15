import { Router, type Request } from 'express'
import { join } from 'node:path'
import type { Services } from '../services.js'
import { projectConfig } from '../games/project-files.js'
import { openZip, readAll } from '../pipeline/archive.js'
import { HttpError } from '../util/paths.js'
import { PROJECT_FILES_LIMITS, projectPathAllowed, type PersonalFile, type PersonalFilesResponse, type ProjectFileChange, type ProjectFilesPolicy } from '../shared/project-files.js'
import { usesSaveProfile } from './profiles.js'
import { ProjectFilesStore, validateProjectChanges } from './project-files.js'

/** Only allowed data in the exact currently playable build. Never open a
 * streamed asset or the original archive supplied by the user. */
async function originals(zipPath: string, policy: ProjectFilesPolicy): Promise<Map<string, string>> {
  const zip = await openZip(zipPath)
  try {
    const entries = zip.entries.filter(e => projectPathAllowed(e.path, policy))
    const result = new Map<string, string>()
    let total = 0
    for (const entry of entries) {
      total += entry.size
      if (entry.size > PROJECT_FILES_LIMITS.fileBytes || total > PROJECT_FILES_LIMITS.totalBytes || result.size >= PROJECT_FILES_LIMITS.files ||
          [...result.keys()].some(path => path.toLowerCase() === entry.path.toLowerCase())) throw new HttpError(409, 'Original personal files exceed the supported limits or collide')
      result.set(entry.path, (await readAll(await entry.open(), PROJECT_FILES_LIMITS.fileBytes)).toString('base64'))
    }
    return result
  } finally { zip.close() }
}

function effective(base: Map<string, string>, changes: ProjectFileChange[]): Map<string, string> {
  const current = new Map(base)
  for (const change of changes) {
    if (change.kind === 'deleted') current.delete(change.path)
    else current.set(change.path, change.data)
  }
  return current
}

function rows(base: Map<string, string>, changes: ProjectFileChange[]): PersonalFile[] {
  const current = effective(base, changes)
  return [...new Set([...base.keys(), ...current.keys()])].sort().map(path => ({ path, original: base.get(path) ?? null, data: current.get(path) ?? null }))
}

function delta(base: Map<string, string>, current: Map<string, string>, policy: ProjectFilesPolicy): ProjectFileChange[] {
  const changes: ProjectFileChange[] = []
  // Validate the effective filesystem as well as the delta, matching the runtime limits.
  validateProjectChanges([...current].map(([path, data]) => ({path, kind: 'file', data})), policy)
  for (const path of base.keys()) if (!current.has(path)) changes.push({ path, kind: 'deleted' })
  for (const [path, data] of current) if (base.get(path) !== data) changes.push({ path, kind: 'file', data })
  return validateProjectChanges(changes, policy)
}

function edit(base: Map<string, string>, changes: ProjectFileChange[], policy: ProjectFilesPolicy, raw: unknown): ProjectFileChange[] {
  const current = effective(base, changes)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, 'Invalid personal file action')
  const action = raw as Record<string, unknown>, path = action.path
  if (!projectPathAllowed(path, policy)) throw new HttpError(400, 'Invalid personal file path')
  if (action.kind === 'write') {
    const data = validateProjectChanges([{path, kind: 'file', data: action.data}], policy)[0]
    if (data?.kind !== 'file') throw new HttpError(400, 'Invalid personal file')
    current.set(path, data.data)
  } else if (action.kind === 'delete') {
    if (!current.delete(path)) throw new HttpError(409, 'The file no longer exists')
  } else if (action.kind === 'restore') {
    if (base.has(path)) current.set(path, base.get(path)!)
    else current.delete(path)
  } else if (action.kind === 'rename') {
    if (!projectPathAllowed(action.to, policy) || !current.has(path) || current.has(action.to)) throw new HttpError(409, 'The new name is not allowed or already exists')
    current.set(action.to, current.get(path)!)
    current.delete(path)
  } else throw new HttpError(400, 'Invalid personal file action')
  return delta(base, current, policy)
}

export function createProjectManagementRouter(s: Services): Router {
  const router = Router({ caseSensitive: true, strict: true })
  const context = async (req: Request, required: boolean) => {
    const game = s.content.game(req.params.id)
    if (s.cfg.demo) throw new HttpError(403, 'Personal files are not available in the demo')
    const config = await projectConfig(game, s.builds)
    const user = s.accounts.current().id
    const isolated = usesSaveProfile(s.cfg, game, s.db, user)
    if (!config || !isolated) {
      if (required) throw new HttpError(404, 'Personal files are not enabled for this installation')
      return { game, config, isolated, active: null, journal: null }
    }
    const active = s.saveStores.profile(user, game.id)
    if (required && req.header('x-omniplay-save-profile') !== active.profile.id) throw new HttpError(412, 'The save profile changed. Refresh the files.')
    if (required && req.method !== 'GET' && req.body?.baseBuild !== config.baseBuild) throw new HttpError(412, 'The project build changed. Refresh the files.')
    return { game, config, isolated, active, journal: new ProjectFilesStore(active.store, active.dir, config.policy, config.baseBuild) }
  }
  const baseFiles = (game: {id: string; build: string}, policy: ProjectFilesPolicy) => originals(join(s.builds.dir(game.id, game.build), 'game.zip'), policy)

  router.get('/:id/project', async (req, res) => {
    const { game, config, active, journal, isolated } = await context(req, false)
    res.setHeader('Cache-Control', 'no-store')
    if (!config || !active || !journal) {
      res.json({ available: !!config, needsProfile: !!config && !isolated } satisfies PersonalFilesResponse)
      return
    }
    const state = await journal.management()
    const previousBase = state.snapshot.baseBuild !== config.baseBuild ? state.snapshot.baseBuild : undefined
    const view = previousBase ? undefined : { policy: config.policy, revision: state.snapshot.revision, files: rows(await baseFiles(game, config.policy), state.snapshot.changes) }
    res.json({ available: true, profile: active.profile.id, baseBuild: config.baseBuild, previousBase, revision: state.snapshot.revision, active: state.active, pending: state.pending, view, recovery: state.recovery } satisfies PersonalFilesResponse)
  })
  router.post('/:id/project/presence', async (req, res) => {
    const { journal } = await context(req, true)
    await journal!.presence(req.body?.session, req.body?.close === true)
    res.json({ ok: true })
  })
  router.get('/:id/project/recovery', async (req, res) => {
    const { journal } = await context(req, true)
    res.setHeader('Cache-Control', 'no-store')
    res.json(await journal!.recovery(req.query.kind, req.query.id))
  })
  router.post('/:id/project/manage', async (req, res) => {
    const { game, config, journal, active } = await context(req, true)
    const guard = () => {
      const current = s.content.game(game.id)
      const user = s.accounts.current().id
      if (current.build !== game.build || current.engine !== game.engine || !usesSaveProfile(s.cfg, current, s.db, user) ||
          s.saveStores.profile(user, game.id).profile.id !== active!.profile.id) throw new HttpError(412, 'The project build or profile changed. Refresh the files.')
    }
    const base = await baseFiles(game, config!.policy)
    const action = req.body?.action
    if (action?.kind === 'recover') {
      const copy = await journal!.recovery(action.source, action.id)
      if (copy.baseBuild !== config!.baseBuild) throw new HttpError(409, 'This recovery copy belongs to a different project build')
      const changes = validateProjectChanges(copy.changes, config!.policy)
      const snapshot = await journal!.edit(req.body?.expectedRevision, () => delta(base, effective(base, changes), config!.policy), guard)
      res.json({ snapshot })
    } else {
      const snapshot = await journal!.edit(req.body?.expectedRevision, changes => edit(base, changes, config!.policy, action), guard)
      res.json({ snapshot })
    }
  })
  return router
}
