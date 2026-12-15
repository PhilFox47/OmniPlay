import { createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import yazl from 'yazl'
import { walkFiles } from '../util/fsx.js'
import { log, stamp } from '../util/log.js'
import { bytes } from '../shared/format.js'
import { copyDatabase } from '../util/database.js'
import { diskSpace } from '../util/disk.js'
import type { DiskSpace } from '../util/disk.js'
import type { Config } from '../config.js'
import type { Db } from '../db.js'
import type { SaveStores } from './stores.js'
import type { BackupInfo } from '../shared/api.js'

const DAY = 24 * 3600_000
/** saves-YYYY-MM-DD-HHMMSS.zip, or HHMM as the first backups were named. */
const NAME = /^saves-(\d{4}-\d{2}-\d{2}-\d{4}(?:\d{2})?)\.zip$/
/** What a backup being written is called until it is whole. */
const PART = /^\..+\.part$/
/** A backup of saves takes minutes. A part file this old belongs to a server that was killed. */
const STALE_PART = 6 * 3600_000
/** Room left over after the next zip, so the disk is not filled to the last byte. */
const MARGIN = 64 << 20

/** The run was skipped because the disk has no room for it. Nothing was written. */
class NoRoom extends Error {}

/**
 * Daily backups: everyone's saves (not their history) and a consistent copy of the library database.
 * A server that sleeps when idle catches up the next time it runs. Saves are only read, never changed.
 */
export class SaveBackups {
  private running: Promise<string> | null = null
  private error: string | null = null
  private timer: NodeJS.Timeout | null = null
  /** When the last run failed, so the hourly check waits a day before it tries again. */
  private failedAt: number | null = null

  constructor(
    private readonly cfg: Config,
    private readonly db: Db,
    private readonly saveStores: SaveStores,
    private readonly space: (path: string) => Promise<DiskSpace | null> = diskSpace,
  ) {}

  get dir(): string | null {
    return this.cfg.backupDir
  }

  start(): void {
    if (!this.dir) return
    // No backup of this server is running yet, so every part file in the folders is a leftover.
    void this.sweep(0)
    const check = () => void this.runIfDue().catch(() => {})
    setTimeout(check, 60_000).unref()
    this.timer = setInterval(check, 3600_000)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
  }

  private async files(): Promise<BackupInfo['files']> {
    if (!this.dir) return []
    const names = (await readdir(this.dir).catch(() => [] as string[])).filter((n) => NAME.test(n)).sort().reverse()
    return Promise.all(names.map(async (name) => {
      const st = await stat(join(this.dir!, name))
      return { name, size: st.size, at: st.mtimeMs }
    }))
  }

  private get libraryDir(): string {
    // Migration copies remain mandatory even when daily backups are off.
    return join(this.dir ?? join(this.cfg.dataDir, 'backups', 'saves'), 'library')
  }

  private async libraryFiles(): Promise<Array<{ name: string; size: number; at: number }>> {
    const names = (await readdir(this.libraryDir).catch(() => [] as string[])).filter((n) => /^library-.+\.db$/.test(n))
    const files = await Promise.all(names.map(async (name) => {
      const st = await stat(join(this.libraryDir, name))
      return { name, size: st.size, at: st.mtimeMs }
    }))
    return files.sort((a, b) => b.at - a.at || b.name.localeCompare(a.name))
  }

  async info(): Promise<BackupInfo> {
    const files = await this.files()
    const newest = (await this.libraryFiles())[0]
    const library = newest ? { path: join(this.libraryDir, newest.name), size: newest.size, at: newest.at } : null
    const last = files[0]?.at ?? null
    return { dir: this.dir, keep: this.cfg.backupKeep, files, library, last, next: this.dir ? Math.max(last ? last + DAY : Date.now(), this.failedAt ? this.failedAt + DAY : 0) : null, running: !!this.running, error: this.error }
  }

  async runIfDue(): Promise<string | null> {
    const { next } = await this.info()
    if (next === null || next > Date.now()) return null
    return this.run()
  }

  /** Writes one backup now (or waits for the one running) and returns its file name. */
  run(): Promise<string> {
    if (!this.dir) return Promise.reject(new Error('Save backups are off'))
    this.running ??= this.write().finally(() => (this.running = null))
    return this.running
  }

  /** Removes part files older than `olderThan` ms from the backup folder and its library folder. */
  private async sweep(olderThan: number): Promise<void> {
    for (const folder of [this.dir!, this.libraryDir]) {
      for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
        if (!entry.isFile() || !PART.test(entry.name)) continue
        const path = join(folder, entry.name)
        const st = await stat(path).catch(() => null)
        if (!st || Date.now() - st.mtimeMs < olderThan) continue
        await rm(path, { force: true }).catch(() => {})
        log('backup', `Removed ${entry.name}, a backup that was never finished`)
      }
    }
  }

  /** Removes daily save zips beyond the newest `keep`. Copies from before a migration are never touched. */
  private async pruneZips(keep: number): Promise<void> {
    for (const old of (await this.files()).slice(keep)) await rm(join(this.dir!, old.name), { force: true })
  }

  private async pruneLibrary(keep: number): Promise<void> {
    const daily = (await this.libraryFiles()).filter((f) => !f.name.startsWith('library-before-')).sort((a, b) => b.name.localeCompare(a.name))
    for (const old of daily.slice(keep)) await rm(join(this.libraryDir, old.name), { force: true })
  }

  private async write(): Promise<string> {
    const dir = this.dir!
    const name = `saves-${stamp().replace(' ', '-').replaceAll(':', '')}.zip`
    const temp = join(dir, `.${name}.part`)
    let out: ReturnType<typeof createWriteStream> | null = null
    try {
      await mkdir(dir, { recursive: true })
      await this.sweep(STALE_PART)
      // Make room first, so a full set never needs space for one more. The newest zip stays until the
      // new one is whole, also when only one is kept.
      const newest = (await this.files())[0]
      await this.pruneZips(Math.max(this.cfg.backupKeep - 1, 1))
      await this.pruneLibrary(Math.max(this.cfg.backupKeep - 1, 1))
      const need = (newest?.size ?? 0) + ((await this.libraryFiles())[0]?.size ?? 0) + MARGIN
      const free = (await this.space(dir))?.free
      if (free !== undefined && free < need) {
        throw new NoRoom(`Not enough space for a backup: ${bytes(free)} is free in ${dir} and about ${bytes(need)} is needed. Free space, lower RENPLAY_BACKUP_KEEP (now ${this.cfg.backupKeep}), or point RENPLAY_BACKUP_DIR at another disk.`)
      }
      const zip = new yazl.ZipFile()
      // A full disk or an unwritable folder rejects this while files are still being added: it is
      // awaited below, and handled now so it never goes unhandled.
      const done = new Promise<void>((resolve, reject) => {
        out = createWriteStream(temp)
        out.on('close', resolve)
        out.on('error', reject)
        zip.outputStream.on('error', reject)
        zip.outputStream.pipe(out)
      })
      done.catch(() => {})
      const users = this.db.raw.prepare('SELECT id, username FROM users ORDER BY id').all() as Array<{ id: number; username: string }>
      let count = 0
      for (const u of users) {
        const root = join(this.saveStores.folder(u.id), 'saves')
        for (const f of await walkFiles(root)) {
          zip.addFile(f.full, `${u.id}-${u.username}/${f.rel}`, { mtime: new Date(f.mtimeMs) })
          count++
        }
      }
      for (const u of users) {
        for (const f of await walkFiles(join(this.saveStores.folder(u.id), 'save-history'))) {
          zip.addFile(f.full, `legacy-history/${u.id}/${f.rel}`, { mtime: new Date(f.mtimeMs) })
          count++
        }
        for (const f of await walkFiles(join(this.saveStores.folder(u.id), 'save-profiles'))) {
          if (f.rel.startsWith('.migration-')) continue
          zip.addFile(f.full, `save-profiles/${u.id}/${f.rel}`, { mtime: new Date(f.mtimeMs) })
          count++
        }
      }
      zip.addBuffer(Buffer.from(`Renplay save backup, ${new Date().toISOString()}.\n${count} files: each person's saves under <id>-<username>/<save folder>/.\nProfile data and history are under save-profiles/<user id>/<profile id>/. Legacy history is under legacy-history/<user id>/. The companion library database preserves profile identities and notes. Stop the server before restoring a full data directory. Use the Saves tab to import a single game's desktop save folder.\n`), 'README.txt')
      zip.end()
      await done
      await rename(temp, join(dir, name))
      // The database copy comes after the zip, so a run that fails leaves none behind.
      const library = copyDatabase(this.db.raw, this.libraryDir)
      await this.pruneZips(this.cfg.backupKeep)
      await this.pruneLibrary(this.cfg.backupKeep)
      this.error = null
      this.failedAt = null
      log('backup', `Library database backed up: ${library}`)
      log('backup', `Saves backed up: ${name}, ${count} ${count === 1 ? 'file' : 'files'}, ${bytes((await stat(join(dir, name))).size)}`)
      return name
    } catch (e) {
      ;(out as ReturnType<typeof createWriteStream> | null)?.destroy()
      await rm(temp, { force: true }).catch(() => {})
      this.error = (e as Error).message
      this.failedAt = Date.now()
      if (e instanceof NoRoom) log('backup', this.error, 'warn')
      else log('backup', `Saves not backed up: ${this.error}`, 'error')
      throw e
    }
  }

  /** The path of one backup, for downloading it. */
  path(name: string): string | null {
    return this.dir && NAME.test(name) ? join(this.dir, name) : null
  }
}
