import { constants, renameSync } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, readdir, rm, utimes } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Db } from '../db.js'
import { copyDatabase } from '../util/database.js'
import { sha256File, writeFileAtomic } from '../util/fsx.js'
import { cleanRelPath, HttpError, isSaveDirName } from '../util/paths.js'
import { folderKey } from './folders.js'
import type { SaveProfile } from './profiles.js'
import { inspectSaveFormat, SAVE_FILE_BYTES } from './savefile.js'

export interface MigrationSelection {
  profile: string
  /** Exact names and hashes from an explicitly approved inventory, not inferred ownership. */
  files: Array<{ name: string; sha256: string }>
  /** Activate a profile that already contains saves without replacing any of them. */
  keepExisting?: boolean
}

interface MigrationInput {
  db: Db
  accountRoot: string
  profile: SaveProfile
  sourceDir: string
  selection: MigrationSelection
  backupDir: string
  revalidate: () => void
}

interface FileRecord {
  path: string
  sha256: string
  size: number
  mtimeMs: number
}

interface MigrationManifest {
  format: 1
  profile: string
  sourceDir: string
  selected: MigrationSelection['files']
  archived: FileRecord[]
  databaseBackup: string
}

async function info(path: string) {
  try { return await lstat(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/** Refuse links rather than silently omit anything from a recovery copy. */
async function directory(path: string): Promise<boolean> {
  const stat = await info(path)
  if (stat && !stat.isDirectory()) throw new HttpError(409, 'A migration directory is not a regular directory')
  return !!stat
}

function selectedFiles(selection: MigrationSelection): MigrationSelection['files'] {
  if (!Array.isArray(selection.files) || selection.files.length > 2048) throw new HttpError(400, 'Invalid migration selection')
  const seen = new Set<string>()
  return selection.files.map(({ name, sha256 }) => {
    const key = folderKey(name)
    if (cleanRelPath(name) !== name || !(/^[^/]+\.save$/.test(name) || name === 'persistent' || name === 'sync/persistent') || !/^[a-f0-9]{64}$/.test(sha256) || seen.has(key)) throw new HttpError(400, 'Invalid or duplicate migration file')
    seen.add(key)
    return { name, sha256 }
  }).sort((a, b) => a.name.localeCompare(b.name))
}

async function copyVerified(from: string, to: string, path: string): Promise<FileRecord> {
  const stat = await lstat(from)
  if (!stat.isFile()) throw new HttpError(409, 'A migration file is not a regular file')
  const hash = await sha256File(from)
  await mkdir(dirname(to), { recursive: true })
  await copyFile(from, to, constants.COPYFILE_EXCL)
  await utimes(to, stat.atime, stat.mtime)
  const after = await lstat(from)
  if (!after.isFile() || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || await sha256File(to) !== hash || await sha256File(from) !== hash) throw new HttpError(409, 'A migration file changed while being copied')
  return { path, sha256: hash, size: stat.size, mtimeMs: Math.floor(stat.mtimeMs) }
}

/** A complete byte-for-byte recovery copy, including hidden files and history. */
async function archiveTree(source: string, target: string, prefix: string, records: FileRecord[]): Promise<void> {
  if (!await directory(source)) return
  const names = await readdir(source)
  const seen = new Set<string>()
  for (const name of names.sort()) {
    if (cleanRelPath(name) !== name || name.includes('/') || seen.has(folderKey(name))) throw new HttpError(409, 'A legacy folder has unsafe or colliding file names')
    seen.add(folderKey(name))
    const from = join(source, name), to = join(target, name)
    const path = prefix + '/' + name
    const stat = await lstat(from)
    if (stat.isDirectory()) {
      await mkdir(to, { recursive: true })
      await archiveTree(from, to, path, records)
    } else {
      records.push(await copyVerified(from, to, path))
    }
  }
}

/**
 * Copy-only migration under both SaveStore folder locks. The caller must operate on a stopped,
 * fully backed-up library until account lifecycle and routing support profile activation.
 * A sibling staging tree is never a live profile. A single rename publishes the verified tree
 * and its journal together; the original save folder and its SQL metadata are never modified.
 */
export async function migrateLegacyProfile(input: MigrationInput): Promise<MigrationManifest> {
  const { db, accountRoot, profile, sourceDir, selection, revalidate } = input
  if (!/^[a-f0-9]{32}$/.test(profile.id) || selection.profile !== profile.id || !isSaveDirName(sourceDir)) throw new HttpError(400, 'Invalid migration profile')
  const selected = selectedFiles(selection)
  const parent = join(accountRoot, 'save-profiles')
  const final = join(parent, profile.id)
  const stage = join(parent, '.migration-' + profile.id)
  const destination = selection.keepExisting ? join(final, 'legacy-migration') : final
  if (selection.keepExisting && selected.length) throw new HttpError(400, 'Existing profile activation does not replace files')
  const journal = 'migration.json'
  const source = join(accountRoot, 'saves'), history = join(accountRoot, 'save-history')
  for (const path of [dirname(accountRoot), accountRoot, source, history, parent]) await directory(path)
  if (selection.keepExisting && !await directory(final)) throw new HttpError(409, 'There is no existing profile to activate')
  if (await directory(destination)) {
    // A published profile is never replaced, even on a retry after a lost response.
    const manifestPath = join(destination, journal)
    if (!(await info(manifestPath))?.isFile()) throw new HttpError(409, 'The save profile already has data')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as MigrationManifest
    if (manifest.format !== 1 || manifest.profile !== profile.id || manifest.sourceDir !== sourceDir || JSON.stringify(manifest.selected) !== JSON.stringify(selected)) throw new HttpError(409, 'The save profile has a different migration')
    revalidate()
    return manifest
  }
  // The reserved staging path contains copies only. Never remove a link or any existing live root.
  if (await directory(stage)) await rm(stage, { recursive: true })
  await mkdir(stage, { recursive: true })
  try {
    const archive = join(stage, 'legacy')
    const archived: FileRecord[] = []
    await archiveTree(join(source, sourceDir), join(archive, 'saves'), 'saves', archived)
    await archiveTree(join(history, sourceDir), join(archive, 'history'), 'history', archived)
    for (const file of selected) {
      const record = archived.find((entry) => entry.path === 'saves/' + file.name)
      if (!record || record.sha256 !== file.sha256 || record.size > SAVE_FILE_BYTES) throw new HttpError(409, 'A selected save changed or is no longer available')
      const from = join(archive, record.path)
      const data = await readFile(from)
      const kind = file.name.endsWith('.save') ? 'slot' : 'persistent'
      const inspection = await inspectSaveFormat(data, kind, profile.domain)
      if (inspection.compatibility === 'incompatible' || inspection.protocol === null) throw new HttpError(409, 'A selected save has an incompatible or unidentified format')
      await copyVerified(from, join(stage, 'saves', 'data', file.name), 'saves/data/' + file.name)
    }
    const notes = db.raw.prepare('SELECT * FROM save_meta WHERE user_id = ? AND save_dir = ?').all(profile.user_id, sourceDir)
    const parked = db.raw.prepare('SELECT * FROM save_meta_parked WHERE user_id = ? AND save_dir = ?').all(profile.user_id, sourceDir)
    await writeFileAtomic(join(archive, 'metadata.json'), JSON.stringify({ notes, parked }, null, 2))
    // Mandatory database recovery point, even when daily backups are disabled.
    const databaseBackup = copyDatabase(db.raw, join(input.backupDir, 'library'), 'library-before-save-profile')
    const manifest: MigrationManifest = { format: 1, profile: profile.id, sourceDir, selected, archived, databaseBackup }
    await writeFileAtomic(join(stage, journal), JSON.stringify(manifest, null, 2))
    if (await info(destination)) throw new HttpError(409, 'The save profile already has data')
    revalidate()
    renameSync(stage, destination)
    return manifest
  } catch (error) {
    await rm(stage, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}
