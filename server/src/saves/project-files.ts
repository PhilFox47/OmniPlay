import { lstat, readFile, readdir, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { HttpError } from '../util/paths.js'
import { sha1, writeFileAtomic } from '../util/fsx.js'
import { PROJECT_FILES_LIMITS, projectPathAllowed, type ProjectFileChange, type ProjectFilesBoot, type ProjectFilesPolicy, type ProjectFilesSnapshot } from '../shared/project-files.js'
import type { SaveStore } from './store.js'

interface Checkpoint {
  id: string
  expectedRevision: number
  changes: ProjectFileChange[]
}

interface Journal {
  format: 1
  current: ProjectFilesSnapshot
  pending: Checkpoint | null
  lastCommit: string | null
  saveFingerprint?: string
}

const MAX_HISTORY = 10
const MAX_CONFLICTS = 8
const MAX_JOURNAL_BYTES = 3 * 1024 * 1024
const idValid = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)
const revisionValid = (revision: unknown): revision is number => typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0
const baseValid = (base: unknown): base is string => typeof base === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(base)

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Invalid project file snapshot')
  return value as Record<string, unknown>
}

/** Validate and canonicalize deltas before touching disk. Empty files are not tombstones. */
export function validateProjectChanges(value: unknown, policy: ProjectFilesPolicy): ProjectFileChange[] {
  if (!Array.isArray(value)) throw new HttpError(400, 'Invalid project file changes')
  if (value.length > PROJECT_FILES_LIMITS.files) throw new HttpError(413, 'Too many personal project files')
  const seen = new Set<string>()
  let total = 0
  const changes = value.map(raw => {
    const item = object(raw)
    const path = item.path
    if (!projectPathAllowed(path, policy) || seen.has(path.toLowerCase())) throw new HttpError(400, 'Invalid or duplicate personal project path')
    seen.add(path.toLowerCase())
    if (item.kind === 'deleted' && Object.keys(item).length === 2) return { path, kind: 'deleted' } as const
    if (item.kind !== 'file' || typeof item.data !== 'string' || Object.keys(item).length !== 3) throw new HttpError(400, 'Invalid personal project file')
    const data = item.data
    if (data.length > Math.ceil(PROJECT_FILES_LIMITS.fileBytes / 3) * 4) throw new HttpError(413, 'Personal project file is too large')
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) throw new HttpError(400, 'Invalid personal project file encoding')
    const bytes = Buffer.from(data, 'base64')
    if (bytes.toString('base64') !== data) throw new HttpError(400, 'Invalid personal project file encoding')
    total += bytes.length
    if (bytes.length > PROJECT_FILES_LIMITS.fileBytes || total > PROJECT_FILES_LIMITS.totalBytes) throw new HttpError(413, 'Personal project files are too large')
    return { path, kind: 'file', data } as const
  })
  return changes.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
}

/** A profile-side journal. All operations share the regular save folder's lock. A
 * prepared checkpoint is deliberately not the current snapshot until committed.
 * Callers must never serve an incomplete checkpoint as a complete game state.
 */
export class ProjectFilesStore {
  private readonly root: string
  constructor(private readonly saves: SaveStore, private readonly dir: string, private readonly policy: ProjectFilesPolicy, private readonly base: string) {
    if (!baseValid(base)) throw new HttpError(400, 'Invalid project base')
    this.root = join(dirname(saves.root), 'project-files')
  }

  private empty(): Journal {
    return { format: 1, current: { format: 1, baseBuild: this.base, policyVersion: this.policy.version, revision: 0, changes: [] }, pending: null, lastCommit: null }
  }

  private async checkDirectory(path: string): Promise<void> {
    const st = await lstat(path).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return null
      throw e
    })
    if (st && !st.isDirectory()) throw new HttpError(409, 'Personal project storage is not a directory')
  }

  private async checkRoot(): Promise<void> {
    // All folder names are server-owned. Never follow a link placed in profile storage.
    const profile = dirname(this.root)
    for (const path of [dirname(dirname(profile)), dirname(profile), profile, this.root]) await this.checkDirectory(path)
  }

  private async read(path: string, limit = MAX_JOURNAL_BYTES): Promise<string | null> {
    const st = await lstat(path).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return null
      throw e
    })
    if (!st) return null
    if (!st.isFile() || st.size > limit) throw new HttpError(409, 'Personal project storage needs recovery')
    return readFile(path, 'utf8')
  }

  private async load(allowOtherBase = false): Promise<Journal> {
    await this.checkRoot()
    const raw = await this.read(join(this.root, 'state.json'))
    if (raw === null) return this.empty()
    let record: Journal
    try {
      record = JSON.parse(raw) as Journal
      if (record.format !== 1 || record.current.format !== 1 || !baseValid(record.current.baseBuild) || record.current.policyVersion !== 1 ||
          !revisionValid(record.current.revision) || !(record.lastCommit === null || idValid(record.lastCommit))) throw Error('Invalid journal')
      if (record.current.baseBuild !== this.base || record.current.policyVersion !== this.policy.version) {
        if (allowOtherBase) return record
        throw new HttpError(409, 'The project base changed. Recover the previous personal files before playing.')
      }
      record.current.changes = validateProjectChanges(record.current.changes, this.policy)
      if (record.pending !== null) {
        if (!idValid(record.pending.id) || record.pending.expectedRevision !== record.current.revision) throw Error('Invalid checkpoint')
        record.pending.changes = validateProjectChanges(record.pending.changes, this.policy)
      }
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) throw e
      throw new HttpError(409, 'Personal project storage needs recovery')
    }
    return record
  }

  private async write(record: Journal): Promise<void> {
    await writeFileAtomic(join(this.root, 'state.json'), JSON.stringify(record))
  }

  private async archive(kind: 'history' | 'conflicts', name: string, value: unknown): Promise<void> {
    const folder = join(this.root, kind)
    await this.checkDirectory(folder)
    const path = join(folder, name + '.json')
    const raw = JSON.stringify(value)
    const previous = await this.read(path)
    if (previous !== null) {
      if (previous !== raw) throw new HttpError(409, 'A different project recovery copy already exists')
      return
    }
    const names = (await readdir(folder).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return []
      throw e
    })).filter(n => /^[a-f0-9]{32}\.json$/.test(n) || /^\d{16}\.json$/.test(n)).sort()
    if (kind === 'conflicts' && names.length >= MAX_CONFLICTS) throw new HttpError(507, 'Project conflict storage is full. Keep the local copy for recovery.')
    await writeFileAtomic(path, raw)
    if (kind === 'history') for (const old of names.slice(0, Math.max(0, names.length + 1 - MAX_HISTORY))) await unlink(join(folder, old))
  }

  async inspect(): Promise<{ snapshot: ProjectFilesSnapshot; pending: string | null; lastCommit: string | null }> {
    return this.saves.withFolder(this.dir, async () => {
      const record = await this.load()
      return { snapshot: record.current, pending: record.pending?.id ?? null, lastCommit: record.lastCommit }
    })
  }

  /** Called while the profile save lock is held, so boot never reads half a checkpoint. */
  async boot(checkpoint: string | undefined): Promise<ProjectFilesBoot> {
    const record = await this.load()
    if (record.pending && record.pending.id !== checkpoint) throw new HttpError(409, 'Another device has an unfinished project checkpoint. Reopen it there to finish syncing.')
    return { snapshot: record.current, pending: record.pending && { id: record.pending.id, changes: record.pending.changes }, lastCommit: record.lastCommit }
  }

  /** Called inside SaveStore's existing write lock, never acquire it twice. */
  async guard(checkpoint: string | undefined): Promise<void> {
    const record = await this.load()
    if (!checkpoint || record.pending?.id !== checkpoint) throw new HttpError(409, 'Open the game again before changing its personal saves')
  }

  /** Reserve a revision before ordinary saves start uploading. Retries with the
   * same checkpoint can update its candidate, but cannot take another's lease.
   */
  async prepare(id: string, expectedRevision: number, changes: unknown): Promise<ProjectFilesSnapshot | null> {
    if (!idValid(id) || !revisionValid(expectedRevision)) throw new HttpError(400, 'Invalid project checkpoint')
    const candidate = validateProjectChanges(changes, this.policy)
    return this.saves.withFolder(this.dir, async () => {
      const record = await this.load()
      if (record.lastCommit === id && record.current.revision === expectedRevision + 1 &&
          JSON.stringify(record.current.changes) === JSON.stringify(candidate)) return record.current
      if (record.current.revision !== expectedRevision || (record.pending && record.pending.id !== id)) {
        await this.archive('conflicts', id, { format: 1, baseBuild: this.base, policyVersion: this.policy.version, expectedRevision, changes: candidate })
        throw new HttpError(409, 'The personal project changed on another device')
      }
      record.pending = { id, expectedRevision, changes: candidate }
      await this.write(record)
      return null
    })
  }

  /** Commit only after the caller has confirmed all associated save uploads. */
  async commit(id: string): Promise<ProjectFilesSnapshot> {
    if (!idValid(id)) throw new HttpError(400, 'Invalid project checkpoint')
    return this.saves.withFolder(this.dir, async () => {
      const record = await this.load()
      if (!record.pending && record.lastCommit === id) return record.current
      if (!record.pending || record.pending.id !== id) throw new HttpError(409, 'The project checkpoint is no longer active')
      if (record.current.revision >= Number.MAX_SAFE_INTEGER) throw new HttpError(409, 'Project revision limit reached')
      await this.archive('history', String(record.current.revision).padStart(16, '0'), record.current)
      record.current = { ...record.current, revision: record.current.revision + 1, changes: record.pending.changes }
      record.pending = null
      record.lastCommit = id
      // Record the regular save versions that belong to this completed checkpoint.
      record.saveFingerprint = sha1(JSON.stringify((await this.saves.list(this.dir)).sort((a, b) => a.name.localeCompare(b.name))))
      await this.write(record)
      return record.current
    })
  }

  /** An intentional reset is a new revision, not removal of revision history.
   * Incomplete checkpoints require recovery rather than silently dropping saves.
   */
  async reset(expectedRevision: number, previousBase?: string): Promise<ProjectFilesSnapshot> {
    return this.saves.withFolder(this.dir, async () => {
      const record = await this.load(previousBase !== undefined)
      if (record.current.baseBuild !== (previousBase ?? this.base) || record.pending || record.current.revision !== expectedRevision || !revisionValid(expectedRevision) || expectedRevision >= Number.MAX_SAFE_INTEGER) throw new HttpError(409, 'The personal project changed or needs recovery')
      await this.archive('history', String(record.current.revision).padStart(16, '0'), record.current)
      record.current = { format: 1, baseBuild: this.base, policyVersion: this.policy.version, revision: expectedRevision + 1, changes: [] }
      record.lastCommit = null
      delete record.saveFingerprint
      await this.write(record)
      return record.current
    })
  }
}
