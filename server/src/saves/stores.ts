import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir, readFile, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Config } from '../config.js'
import type { Db, GameRow } from '../db.js'
import { profileArchiveFolder, sharedArchiveFolder, parseProfileArchiveFolder, isProfileArchiveFolder, type SaveDomain } from '../shared/save-profile-archive.js'
import { sha1, walkFiles, writeFileAtomic } from '../util/fsx.js'
import { pipeline } from 'node:stream/promises'
import type { Writable } from 'node:stream'
import yazl from 'yazl'
import { HttpError } from '../util/paths.js'
import { folderKey } from './folders.js'
import { activateSaveProfiles, profileActivationRecorded, profilesFor, resolveSaveProfile, type SaveProfile } from './profiles.js'
import { inspectSaveFormat, SAVE_FILE_BYTES } from './savefile.js'
import { migrateLegacyProfile, type MigrationSelection } from './migration.js'
import { SaveStore, SHARED_DIRS, isSharedDir } from './store.js'

/** What a person wrote about one of their saves. A save with none of it has no row. */
export interface SaveNote {
  title: string
  note: string
  pinned_at: string
}

const NO_NOTE: SaveNote = { title: '', note: '', pinned_at: '' }

/** How long a name waits for its save to turn up under another file name. */
const PARKED_FOR = 14 * 24 * 3600_000

/** A save file of the slots: Ren'Py's own, in the save folder itself. */
const isSlot = (file: string): boolean => file.endsWith('.save') && !file.includes('/')

/**
 * Every person's saves. Each person's own folder is /data/users/<id>: their saves are in its
 * saves/ folder and the earlier versions in save-history/. The names, notes and pins people give
 * their saves are in save_meta.
 */
export class SaveStores {
  private readonly stores = new Map<number, SaveStore>()
  private readonly profiles = new Map<string, SaveStore>()
  private readonly shared = new Map<string, SaveStore>()
  private counted: { at: number; n: number } | null = null

  constructor(
    private readonly cfg: Config,
    private readonly db: Db,
  ) {
    // One-time adoption for installations that used the old preview flag. Never assign a legacy folder.
    if (cfg.saveIsolationPreview && !cfg.demo && !db.getSetting('omniplay:preview-retired', false)) {
      for (const game of db.allGames()) for (const user of this.people()) for (const profile of profilesFor(db, user, game)) {
        if (/^[a-f0-9]{32}$/.test(profile.id) && existsSync(join(this.folder(user), 'save-profiles', profile.id))) activateSaveProfiles(db, profile)
      }
      db.setSetting('omniplay:preview-retired', true)
    }
  }

  /** A person's own folder, with their saves in it. */
  folder(user: number): string {
    return join(this.cfg.dataDir, 'users', String(user))
  }

  of(user: number): SaveStore {
    if (!this.db.raw.prepare('SELECT 1 FROM users WHERE id = ?').get(user)) throw new HttpError(404, 'User not found')
    let s = this.stores.get(user)
    if (!s) {
      const root = this.folder(user)
      s = new SaveStore(join(root, 'saves'), join(root, 'save-history'), this.cfg.saveHistoryVersions, (dir, file) => !!this.note(user, dir, file).pinned_at, (dir, file, before, after) => this.follow(user, dir, file, before, after))
      this.stores.set(user, s)
    }
    return s
  }

  /**
   * Separate storage for an installation and runtime. Not used by the live routes until
   * migration, account lifecycle, backups and offline clients support the new contract.
   * Profile keys are internal and never interpreted as an original save directory.
   */
  profile(user: number, game: string): { profile: SaveProfile; store: SaveStore; dir: string; noteDir: string } {
    return this.profileStore(resolveSaveProfile(this.db, user, game))
  }

  profileById(user: number, game: string, id: string) {
    const row = this.db.getGame(game)
    const profile = row && profilesFor(this.db, user, row).find(p => p.id === id)
    if (!profile) throw new HttpError(404, 'Save profile not found')
    return this.profileStore(profile)
  }

  /** MultiPersistent is shared by games of the same Python generation, not their slots. */
  sharedPersistent(user: number, domain: SaveDomain): SaveStore {
    const identity = this.db.raw.prepare('SELECT created_at FROM users WHERE id = ? AND disabled = 0').get(user) as { created_at: string } | undefined
    if (!identity) throw new HttpError(404, 'User not found')
    const key = user + ':' + domain + ':' + sha1(identity.created_at)
    let store = this.shared.get(key)
    if (!store) {
      const root = join(this.folder(user), 'save-profiles', '.shared-' + domain + '-' + sha1(identity.created_at))
      store = new SaveStore(join(root, 'saves'), join(root, 'history'), this.cfg.saveHistoryVersions, undefined, undefined,
        async (_dir, _name, bytes) => {
          if ((await inspectSaveFormat(bytes, 'persistent', domain)).compatibility === 'incompatible') throw new HttpError(422, 'The save format is incompatible with this runtime')
        })
      this.shared.set(key, store)
    }
    return store
  }

  /** Bring forward private MultiPersistent files from the preview once, without replacing shared data. */
  async prepareShared(profile: SaveProfile): Promise<SaveStore> {
    const target = this.sharedPersistent(profile.user_id, profile.domain)
    const marker = 'omniplay:shared-import:' + profile.id
    if (!this.db.getSetting(marker, false)) {
      const old = this.profileStore(profile).store
      for (const file of await old.list('persistent')) {
        try {
          await target.write('persistent', file.name, await old.read('persistent', file.name), { reason: 'import', mtimeMs: file.mtimeMs, onlyIfMissing: true })
        } catch (error) { if (!(error instanceof HttpError) || error.status !== 422) throw error }
      }
      this.db.setSetting(marker, true)
    }
    return target
  }

  archiveSources(user: number, games: GameRow[]) {
    const sources: Array<{ name: string; store: SaveStore; dir: string; game?: GameRow; domain: SaveDomain }> = []
    if (this.cfg.demo) return sources
    for (const game of games) for (const profile of profilesFor(this.db, user, game)) {
      const { store, dir } = this.profileStore(profile)
      sources.push({ name: profileArchiveFolder(profile.installation_id, profile.domain), store, dir, game, domain: profile.domain })
    }
    for (const domain of ['python2', 'python3'] as const) sources.push({ name: sharedArchiveFolder(domain), store: this.sharedPersistent(user, domain), dir: 'persistent', domain })
    return sources
  }

  archiveDestination(user: number, folder: string, visibleGames: GameRow[]) {
    const tag = parseProfileArchiveFolder(folder)
    if (this.cfg.demo || !tag) throw new HttpError(400, 'Unknown save profile archive folder')
    if (!tag.installation) return { store: this.sharedPersistent(user, tag.domain), dir: 'persistent' }
    const game = visibleGames.find(g => g.installation_id === tag.installation)
    if (!game) throw new HttpError(404, 'Save profile installation not found')
    return this.profileStore(resolveSaveProfile(this.db, user, game.id, tag.domain))
  }

  async exportAll(user: number, dirs: string[], games: GameRow[], out: Writable) {
    await this.of(user).exportZip(dirs.filter(d => !isProfileArchiveFolder(d)), out, { includeTokens: true, additional: this.archiveSources(user, games) })
  }

  /** A recovery bundle contains the owned profile, its history and the preserved legacy archive.
   * It is deliberately distinct from a desktop save zip and not automatically imported.
   */
  async exportRecovery(user: number, game: string, id: string, out: Writable) {
    const { profile, noteDir } = this.profileById(user, game, id)
    const root = join(this.folder(user), 'save-profiles', profile.id)
    const zip = new yazl.ZipFile()
    const notes = this.db.raw.prepare('SELECT * FROM save_meta WHERE user_id = ? AND save_dir = ?').all(user, noteDir)
    const parked = this.db.raw.prepare('SELECT * FROM save_meta_parked WHERE user_id = ? AND save_dir = ?').all(user, noteDir)
    const files = await walkFiles(root)
    for (const file of files) zip.addFile(file.full, 'profile/' + file.rel, { mtime: new Date(file.mtimeMs) })
    zip.addBuffer(Buffer.from(JSON.stringify({ format: 1, profile, notes, parked }, null, 2)), 'profile-metadata.json')
    const done = pipeline(zip.outputStream, out)
    zip.end()
    await done
  }

  async listProfiles(user: number, game: string) {
    const current = this.profile(user, game)
    return Promise.all(profilesFor(this.db, user, this.db.getGame(game)!).map(async profile => {
      const { store, dir } = this.profileStore(profile)
      const files = await store.list(dir)
      const hasStorage = (await lstat(join(this.folder(user), 'save-profiles', profile.id)).catch(() => null))?.isDirectory() ?? false
      return { id: profile.id, domain: profile.domain, current: profile.id === current.profile.id, files: files.length, slots: files.filter(f => isSlot(f.name)).length, hasStorage }
    }))
  }

  private profileStore(profile: SaveProfile): { profile: SaveProfile; store: SaveStore; dir: string; noteDir: string } {
    const user = profile.user_id
    if (!/^[a-f0-9]{32}$/.test(profile.id)) throw new HttpError(409, 'Invalid save profile identity')
    const root = join(this.folder(user), 'save-profiles', profile.id)
    const dir = 'data'
    const noteDir = '/profile/' + profile.id
    let store = this.profiles.get(profile.id)
    if (!store) {
      store = new SaveStore(join(root, 'saves'), join(root, 'history'), this.cfg.saveHistoryVersions,
        (folder, file) => folder === dir && !!this.note(user, noteDir, file).pinned_at,
        (folder, file, before, after) => folder === dir ? this.follow(user, noteDir, file, before, after, store!, dir) : Promise.resolve(),
        async (folder, name, data) => {
          const kind = name.endsWith('.save') ? 'slot' : name === 'persistent' || name === 'sync/persistent' || folder === 'persistent' ? 'persistent' : null
          if (kind && (await inspectSaveFormat(data, kind, profile.domain)).compatibility === 'incompatible') throw new HttpError(422, 'The save format is incompatible with this runtime')
        })
      this.profiles.set(profile.id, store)
    }
    return { profile, store, dir, noteDir }
  }

  /**
   * Read-only inventory of candidate legacy files for an explicitly selected profile.
   * A matching folder, version hint or low protocol is not permission to migrate.
   */
  async inspectLegacy(user: number, gameId: string) {
    const { profile } = this.profile(user, gameId)
    const game = this.db.getGame(gameId)!
    const dir = game.save_dir
    const store = this.of(user)
    const candidates = dir ? this.db.allGames().filter((g) => folderKey(g.save_dir) === folderKey(dir)).map((g) => g.id) : []
    if (!dir || isSharedDir(dir)) return { candidates, files: [] }
    return store.withFolder(dir, async () => {
      const files = []
      for (const file of await store.list(dir)) {
        const kind = file.name.endsWith('.save') && !file.name.includes('/') ? 'slot' : file.name === 'persistent' || file.name === 'sync/persistent' ? 'persistent' : null
        const data = kind && file.size <= SAVE_FILE_BYTES ? await store.read(dir, file.name) : null
        const format = data && kind ? await inspectSaveFormat(data, kind, profile.domain) : null
        files.push({ ...file, format, sha256: data ? createHash('sha256').update(data).digest('hex') : null })
      }
      return { candidates, files }
    })
  }

  /** Explicit copy-only migration, optionally activating profiles for this account and installation. */
  async migrateLegacy(user: number, gameId: string, selection: MigrationSelection, activate = false) {
    const target = this.profile(user, gameId)
    const source = this.of(user)
    const game = this.db.getGame(gameId)!
    if (selection.profile !== target.profile.id || !game.save_dir || isSharedDir(game.save_dir)) throw new HttpError(409, 'Choose the active profile and a legacy save folder')
    const dir = game.save_dir
    return source.withFolder(dir, () => target.store.withFolder(target.dir, async () => {
      const result = await migrateLegacyProfile({
        db: this.db, accountRoot: this.folder(user), profile: target.profile, sourceDir: dir, selection,
        backupDir: this.cfg.backupDir ?? join(this.cfg.dataDir, 'backups', 'saves'),
        revalidate: () => {
          const current = resolveSaveProfile(this.db, user, gameId)
          if (current.id !== target.profile.id || this.db.getGame(gameId)?.save_dir !== dir) throw new HttpError(409, 'The installation or save profile changed')
        },
      })
      if (activate && !profileActivationRecorded(this.db, target.profile)) {
        const archive = join(this.folder(user), 'save-profiles', target.profile.id, ...(selection.keepExisting ? ['legacy-migration'] : []), 'legacy', 'metadata.json')
        const { notes } = JSON.parse(await readFile(archive, 'utf8')) as { notes: Array<SaveNote & { file: string; hash: string }> }
        const selected = new Set(result.selected.map(file => file.name))
        const copies = []
        for (const note of notes) {
          if (!selected.has(note.file) || !isSlot(note.file)) continue
          const hash = sha1(await target.store.read(target.dir, note.file))
          if (!note.hash || note.hash === hash) copies.push({ note, hash })
        }
        this.db.raw.exec('BEGIN IMMEDIATE')
        try {
          const insert = this.db.raw.prepare('INSERT OR IGNORE INTO save_meta (user_id, save_dir, file, title, note, pinned_at, hash) VALUES (?, ?, ?, ?, ?, ?, ?)')
          for (const { note, hash } of copies) insert.run(user, target.noteDir, note.file, note.title, note.note, note.pinned_at, hash)
          activateSaveProfiles(this.db, target.profile)
          this.db.raw.exec('COMMIT')
        } catch (error) { this.db.raw.exec('ROLLBACK'); throw error }
      }
      return result
    }))
  }

  /**
   * Copies one person's saves to another, of the folders given or all of them. A copy lands as
   * copied, and what it replaces stays in History for at least 30 days.
   */
  async copy(from: number, to: number, dirs?: string[], gameIds?: string[]): Promise<number> {
    if (from === to) throw new HttpError(400, 'Choose two different users')
    const source = this.of(from), target = this.of(to)
    let copied = 0
    for (const dir of dirs ?? [...await source.listDirs(), ...SHARED_DIRS]) for (const file of await source.list(dir)) {
      const data = await source.read(dir, file.name)
      if (dir === 'tokens' && file.name === 'security_keys.txt') await target.mergeSecurityKeys(data.toString('utf-8'))
      else await target.write(dir, file.name, data, { reason: 'user-copy', mtimeMs: file.mtimeMs })
      copied++
    }
    for (const game of this.db.allGames()) {
      if (gameIds ? !gameIds.includes(game.id) : dirs !== undefined) continue
      for (const profile of profilesFor(this.db, from, game)) {
        const source = this.profileStore(profile)
        const files = await source.store.list(source.dir), shared = await source.store.list('persistent')
        if (!files.length && !shared.length) continue
        const dest = this.profileStore(resolveSaveProfile(this.db, to, game.id, profile.domain))
        for (const file of files) {
          const bytes = await source.store.read(source.dir, file.name)
          await dest.store.write(dest.dir, file.name, bytes, { reason: 'user-copy', mtimeMs: file.mtimeMs })
          const note = this.note(from, source.noteDir, file.name)
          if (isSlot(file.name) && (note.title || note.note || note.pinned_at)) this.setNote(to, dest.noteDir, file.name, note, sha1(bytes))
          copied++
        }
        for (const file of shared) {
          await dest.store.write('persistent', file.name, await source.store.read('persistent', file.name), { reason: 'user-copy', mtimeMs: file.mtimeMs })
          copied++
        }
      }
    }
    return copied
  }

  /** Save files across everyone, counted at most once a minute. */
  async count(): Promise<number> {
    if (this.counted && Date.now() - this.counted.at < 60_000) return this.counted.n
    let n = 0
    const users = join(this.cfg.dataDir, 'users')
    for (const user of await readdir(users).catch(() => [] as string[])) {
      for (const dir of await readdir(join(users, user, 'saves')).catch(() => [] as string[])) {
        n += (await readdir(join(users, user, 'saves', dir)).catch(() => [] as string[])).filter((f) => f.endsWith('.save')).length
      }
    }
    this.counted = { at: Date.now(), n }
    return n
  }

  /** Everyone's ids. */
  people(): number[] {
    return (this.db.raw.prepare('SELECT id FROM users ORDER BY id').all() as Array<{ id: number }>).map((u) => u.id)
  }

  /**
   * What everyone has in the save folders that are not in `claimed`, one entry for each folder
   * that holds a save: the people with saves in it, the files, their bytes and the time of the newest.
   * A folder that differs from a library game's only in capitals, and a shared folder, is not offered:
   * deleting it is refused too.
   */
  async unclaimed(claimed: ReadonlySet<string>): Promise<Array<{ folder: string; people: number; files: number; bytes: number; newest: number }>> {
    const found = new Map<string, { folder: string; people: number; files: number; bytes: number; newest: number }>()
    const used = new Set([...claimed].map(folderKey))
    for (const user of this.people()) {
      const store = this.of(user)
      for (const folder of await store.listDirs()) {
        if (used.has(folderKey(folder)) || isSharedDir(folder)) continue
        const files = await store.list(folder)
        if (!files.length) continue
        const row = found.get(folder) ?? { folder, people: 0, files: 0, bytes: 0, newest: 0 }
        row.people++
        row.files += files.length
        row.bytes += files.reduce((n, f) => n + f.size, 0)
        row.newest = Math.max(row.newest, ...files.map((f) => f.mtimeMs))
        found.set(folder, row)
      }
    }
    return [...found.values()]
  }

  /** The notes of a person's saves in one folder, by file. */
  notes(user: number, dir: string): Map<string, SaveNote> {
    const rows = this.db.raw.prepare('SELECT file, title, note, pinned_at FROM save_meta WHERE user_id = ? AND save_dir = ?').all(user, dir) as unknown as Array<SaveNote & { file: string }>
    return new Map(rows.map((r) => [r.file, r]))
  }

  note(user: number, dir: string, file: string): SaveNote {
    return (this.db.raw.prepare('SELECT title, note, pinned_at FROM save_meta WHERE user_id = ? AND save_dir = ? AND file = ?').get(user, dir, file) as SaveNote | undefined) ?? NO_NOTE
  }

  /**
   * Keeps what a person wrote about a save. Nothing written leaves no row. `hash` is the SHA-1 of
   * the save it was written about, which is how it follows the save to another file name.
   */
  setNote(user: number, dir: string, file: string, next: SaveNote, hash: string): void {
    if (!next.title && !next.note && !next.pinned_at) this.dropNote(user, dir, file)
    else this.db.raw.prepare('INSERT INTO save_meta (user_id, save_dir, file, title, note, pinned_at, hash) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, save_dir, file) DO UPDATE SET title = excluded.title, note = excluded.note, pinned_at = excluded.pinned_at, hash = excluded.hash').run(user, dir, file, next.title, next.note, next.pinned_at, hash)
  }

  /**
   * A save file was written. Ren'Py moves quick saves and autosaves up a slot when it saves, which
   * the runtime sends as new content for each file, so a name follows its save by content:
   * - a file whose save was replaced lets go of its name, and the name waits (parked) for the same
   *   save to turn up under another file name;
   * - a file that now holds a save with a name, parked or on another file, takes the name.
   * A save with other content than any named one gets nothing. A pin is the exception: it protects
   * the slot's history, so it stays on a slot that is saved over in place, and moves only when its
   * save turns up in another file.
   */
  private async follow(user: number, dir: string, file: string, before: Buffer | null, after: Buffer, store = this.of(user), physicalDir = dir): Promise<void> {
    if (!isSlot(file)) return
    const now = sha1(after)
    // Rows from before names followed their save do not know what they belong to: read it.
    const unknown = (this.db.raw.prepare("SELECT file FROM save_meta WHERE user_id = ? AND save_dir = ? AND hash = '' AND file != ?").all(user, dir, file) as Array<{ file: string }>).map((r) => r.file)
    const known = new Map<string, string>()
    for (const other of unknown) {
      const data = await store.read(physicalDir, other).catch(() => null)
      if (data) known.set(other, sha1(data))
    }
    // From here on nothing waits, so another file's write cannot come in between.
    const db = this.db.raw
    for (const [other, hash] of known) db.prepare("UPDATE save_meta SET hash = ? WHERE user_id = ? AND save_dir = ? AND file = ? AND hash = ''").run(hash, user, dir, other)
    const own = db.prepare('SELECT title, note, pinned_at, hash FROM save_meta WHERE user_id = ? AND save_dir = ? AND file = ?').get(user, dir, file) as (SaveNote & { hash: string }) | undefined
    const held = own ? own.hash || (before ? sha1(before) : '') : ''
    if (own && held === now) {
      db.prepare('UPDATE save_meta SET hash = ? WHERE user_id = ? AND save_dir = ? AND file = ?').run(now, user, dir, file)
      return
    }
    const live = db.prepare('SELECT title, note, pinned_at FROM save_meta WHERE user_id = ? AND save_dir = ? AND file != ? AND hash = ?').get(user, dir, file, now) as SaveNote | undefined
    const parked = live ? undefined : db.prepare('SELECT title, note, pinned_at, slot, slot_hash FROM save_meta_parked WHERE user_id = ? AND save_dir = ? AND hash = ?').get(user, dir, now) as (SaveNote & { slot: string; slot_hash: string }) | undefined
    const source = live ?? parked
    // A pin stays on the slot when the slot is saved over in place, so its history keeps every
    // version. It moves only with its save, to the file the same save turns up in.
    let kept = ''
    if (own) {
      const moved = held && db.prepare('SELECT 1 FROM save_meta WHERE user_id = ? AND save_dir = ? AND file != ? AND hash = ?').get(user, dir, file, held)
      if (!moved) kept = own.pinned_at
      // A bare pin has nothing to wait for when the save that comes back brings its own.
      const bare = !own.title && !own.note && !!source?.pinned_at
      if (held && !moved && !bare) this.park(user, dir, held, own, kept ? { file, hash: now } : null)
      this.dropNote(user, dir, file)
    }
    db.prepare('DELETE FROM save_meta_parked WHERE user_id = ? AND save_dir = ? AND hash = ?').run(user, dir, now)
    if (parked?.pinned_at && parked.slot && parked.slot !== file) this.unpin(user, dir, parked.slot, parked.slot_hash, parked.pinned_at)
    if (source) this.setNote(user, dir, file, { ...source, pinned_at: source.pinned_at || kept }, now)
    else if (kept) this.setNote(user, dir, file, { title: '', note: '', pinned_at: kept }, now)
  }

  /** Keeps a name for a save that left its file, for a while, and forgets the ones that waited too long. `slot` is where its pin stayed. */
  private park(user: number, dir: string, hash: string, note: SaveNote, slot: { file: string; hash: string } | null): void {
    this.db.raw.prepare('DELETE FROM save_meta_parked WHERE parked_at < ?').run(Date.now() - PARKED_FOR)
    this.db.raw.prepare('INSERT OR REPLACE INTO save_meta_parked (user_id, save_dir, hash, title, note, pinned_at, parked_at, slot, slot_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(user, dir, hash, note.title, note.note, note.pinned_at, Date.now(), slot?.file ?? '', slot?.hash ?? '')
  }

  /** The pin that stayed on a slot goes when its save turns up in another file, if the slot still holds what it did then. */
  private unpin(user: number, dir: string, file: string, hash: string, pinned: string): void {
    const row = this.db.raw.prepare('SELECT title, note FROM save_meta WHERE user_id = ? AND save_dir = ? AND file = ? AND hash = ? AND pinned_at = ?').get(user, dir, file, hash, pinned) as Pick<SaveNote, 'title' | 'note'> | undefined
    if (row) this.setNote(user, dir, file, { ...row, pinned_at: '' }, hash)
  }

  /** A deleted save's name, note and pin go with it, so a new save in the slot starts clean. */
  dropNote(user: number, dir: string, file: string): void {
    this.db.raw.prepare('DELETE FROM save_meta WHERE user_id = ? AND save_dir = ? AND file = ?').run(user, dir, file)
  }

  /** Everything a person wrote about the saves of one folder goes, as when each of them is deleted. */
  dropNotes(user: number, dir: string): void {
    this.db.raw.prepare('DELETE FROM save_meta WHERE user_id = ? AND save_dir = ?').run(user, dir)
    this.db.raw.prepare('DELETE FROM save_meta_parked WHERE user_id = ? AND save_dir = ?').run(user, dir)
  }

  /**
   * Who an account is besides its number, or null when there is none with that number. A database
   * restored from before an account was made hands its number to the next account, which was
   * created at another time.
   */
  identity(user: number): string | null {
    return (this.db.raw.prepare('SELECT created_at FROM users WHERE id = ?').get(user) as { created_at: string } | undefined)?.created_at ?? null
  }

  /** Gives one person's notes to another, where the other has none for the same file. */
  mergeNotes(from: number, to: number): void {
    this.db.raw.prepare("INSERT OR IGNORE INTO save_meta (user_id, save_dir, file, title, note, pinned_at, hash) SELECT ?, save_dir, file, title, note, pinned_at, hash FROM save_meta WHERE user_id = ? AND save_dir NOT LIKE '/profile/%'").run(to, from)
  }

  /** Drain all known profile stores as well as the legacy store before moving the account root. */
  async pauseWrites(user: number): Promise<void> {
    const ids = this.db.raw.prepare('SELECT id FROM save_profiles WHERE user_id = ?').all(user) as Array<{ id: string }>
    await Promise.all([this.of(user), ...ids.map(p => this.profiles.get(p.id)).filter((s): s is SaveStore => !!s), ...[...this.shared].filter(([key]) => key.startsWith(user + ':')).map(([, store]) => store)].map(s => s.pauseWrites()))
  }

  resumeWrites(user: number): void {
    this.of(user).resumeWrites()
    for (const [key, store] of this.shared) if (key.startsWith(user + ':')) store.resumeWrites()
    for (const p of this.db.raw.prepare('SELECT id FROM save_profiles WHERE user_id = ?').all(user) as Array<{ id: string }>) this.profiles.get(p.id)?.resumeWrites()
  }

  /** Keep registry and note metadata next to the files when an account is archived. */
  async archiveMetadata(user: number): Promise<void> {
    const profiles = this.db.raw.prepare('SELECT * FROM save_profiles WHERE user_id = ? AND user_created_at = ?').all(user, this.identity(user))
    const notes = this.db.raw.prepare('SELECT * FROM save_meta WHERE user_id = ?').all(user)
    const parked = this.db.raw.prepare('SELECT * FROM save_meta_parked WHERE user_id = ?').all(user)
    await writeFileAtomic(join(this.folder(user), 'save-recovery.json'), JSON.stringify({ format: 1, profiles, notes, parked }, null, 2))
  }

  /** Forgets a removed person's notes. Their folder is moved aside by the caller. */
  forget(user: number): void {
    this.db.raw.prepare('DELETE FROM save_meta WHERE user_id = ?').run(user)
    this.db.raw.prepare('DELETE FROM save_meta_parked WHERE user_id = ?').run(user)
    this.stores.delete(user)
    for (const key of this.shared.keys()) if (key.startsWith(user + ':')) this.shared.delete(key)
    for (const p of this.db.raw.prepare('SELECT id FROM save_profiles WHERE user_id = ?').all(user) as Array<{ id: string }>) this.profiles.delete(p.id)
  }
}
