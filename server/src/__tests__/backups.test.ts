import { ProjectFilesStore } from '../saves/project-files.js'
import { storyFilesPolicy } from '../shared/project-files.js'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp, type App } from '../app.js'
import { loadConfig } from '../config.js'
import { Db } from '../db.js'
import { SaveBackups } from '../saves/backups.js'
import { SaveStores } from '../saves/stores.js'
import { SAVES_ZIP } from '../saves/savefile.js'
import { readZipEntries } from '../util/zip.js'

describe('save backups', () => {
  let root = ''
  let app: App
  let backupDir = ''

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'renplay-backups-'))
    backupDir = join(root, 'elsewhere')
    process.env['DATA_DIR'] = join(root, 'data')
    process.env['GAMES_DIR'] = join(root, 'games')
    process.env['RENPLAY_AUTH'] = 'off'
    process.env['RENPLAY_BACKUP_DIR'] = backupDir
    process.env['RENPLAY_BACKUP_KEEP'] = '2'
    process.env['RENPLAY_CATALOG_URLS'] = 'http://127.0.0.1:9/none'
    process.env['RENPLAY_ENGINES_URL'] = 'http://127.0.0.1:9/none'
    const cfg = loadConfig()
    Db.open(cfg.dataDir).close()
    app = await createApp(cfg, { startJobs: false })
    await app.saves.write('Story-1', '1-1-LT1.save', Buffer.from('owner save'))
    await request(app.app).post('/api/users').send({ username: 'second', name: 'Second', password: 'second-password-1' }).expect(201)
    await app.services.saveStores.of(2).write('Other-1', 'auto-1-LT1.save', Buffer.from('second save'))
  })
  afterAll(() => {
    app?.close()
    rmSync(root, { recursive: true, force: true })
    for (const k of ['DATA_DIR', 'GAMES_DIR', 'RENPLAY_AUTH', 'RENPLAY_BACKUP_DIR', 'RENPLAY_BACKUP_KEEP', 'RENPLAY_CATALOG_URLS', 'RENPLAY_ENGINES_URL']) delete process.env[k]
  })

  it('is due at once, zips everyone’s saves into the folder, and says when the next one is', async () => {
    const before = (await request(app.app).get('/api/system/backups').expect(200)).body
    expect(before).toMatchObject({ dir: backupDir, keep: 2, files: [], last: null })
    expect(before.next).toBeLessThanOrEqual(Date.now())
    expect(await app.backups.runIfDue()).toMatch(/^saves-\d{4}-\d{2}-\d{2}-\d{6}\.zip$/)
    const after = (await request(app.app).get('/api/system/backups').expect(200)).body
    expect(after.files).toHaveLength(1)
    expect(after.next).toBeGreaterThan(Date.now() + 23 * 3600_000)
    // Not due again within the day.
    expect(await app.backups.runIfDue()).toBeNull()
    const zip = (await request(app.app).get(`/api/system/backups/${after.files[0].name}`).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => cb(null, Buffer.concat(chunks)))
    }).expect(200)).body
    const entries = await readZipEntries(zip, () => true, { ...SAVES_ZIP, totalBytes: 64 << 20 })
    expect([...entries.keys()].sort()).toEqual(['1-owner/Story-1/1-1-LT1.save', '2-second/Other-1/auto-1-LT1.save', 'README.txt'])
    expect(entries.get('1-owner/Story-1/1-1-LT1.save')!.toString()).toBe('owner save')
    expect(after.library).toMatchObject({ path: expect.stringContaining(join(backupDir, 'library', 'library-')), size: expect.any(Number), at: expect.any(Number) })
    const library = new DatabaseSync(after.library.path, { readOnly: true })
    try {
      expect(library.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
      expect(library.prepare('SELECT username FROM users ORDER BY id').all()).toEqual([{ username: 'owner' }, { username: 'second' }])
    } finally { library.close() }
  })

  it('keeps the newest few, and never touches the saves', async () => {
    // Older backups, as earlier days left them.
    for (const day of ['2026-01-01-0300', '2026-01-02-0300']) {
      writeFileSync(join(backupDir, `saves-${day}.zip`), 'old')
      writeFileSync(join(backupDir, 'library', `library-${day}.db`), 'old')
    }
    writeFileSync(join(backupDir, 'library', 'library-before-16-to-17-2026-01-01.db'), 'Migration copy')
    await new Promise((r) => setTimeout(r, 1100))
    await request(app.app).post('/api/system/backups').expect(200)
    const names = readdirSync(backupDir).filter((n) => n.endsWith('.zip'))
    expect(names).toHaveLength(2)
    expect(names.some((n) => n.startsWith('saves-2026-01-0'))).toBe(false)
    const copies = readdirSync(join(backupDir, 'library'))
    expect(copies.filter((n) => /^library-\d/.test(n))).toHaveLength(2)
    expect(copies.some((n) => n.startsWith('library-2026-01-0'))).toBe(false)
    expect(copies).toContain('library-before-16-to-17-2026-01-01.db')
    expect((await app.saves.read('Story-1', '1-1-LT1.save')).toString()).toBe('owner save')
    await request(app.app).get('/api/system/backups/../../etc/passwd').expect(404)
    await request(app.app).get('/api/system/backups/saves-1999-01-01-0000.zip').expect(404)
  })

  it('gives Prometheus counts about the server, and a widget for the person asking', async () => {
    const text = (await request(app.app).get('/api/metrics').expect(200).expect('content-type', /text\/plain/)).text
    expect(text).toMatch(/^renplay_info\{version="[^"]+"\} 1$/m)
    expect(text).toMatch(/^renplay_people 2$/m)
    expect(text).toMatch(/^renplay_save_files 2$/m)
    expect(text).toMatch(/^renplay_jobs\{status="running"\} 0$/m)
    expect(text).toMatch(/^renplay_disk_free_bytes\{volume="data"\} \d+$/m)
    expect(text).toMatch(/# TYPE renplay_play_seconds_total counter/)
    expect((await request(app.app).get('/api/widget').expect(200)).body).toMatchObject({ games: 0, installed: 0, installing: 0, playedTodayMinutes: 0, lastPlayed: null, recent: [] })
  })

  it('shows what uses space: each game’s builds and download, engines, and folders of no game', async () => {
    const cfg = loadConfig()
    app.db.insertGame({ id: 'big', title: 'Big', status: 'installed', save_dir: 'Big-1', build: 'b2', source: JSON.stringify({ archive: 'Big-1.0-pc.zip' }) })
    mkdirSync(join(cfg.gamesDir, 'big', 'b2'), { recursive: true })
    writeFileSync(join(cfg.gamesDir, 'big', 'b2', 'assets.pack'), Buffer.alloc(3000))
    mkdirSync(join(cfg.gamesDir, 'big', 'b2.mabc'), { recursive: true })
    writeFileSync(join(cfg.gamesDir, 'big', 'b2.mabc', 'game.zip'), Buffer.alloc(500))
    mkdirSync(cfg.archivesDir, { recursive: true })
    writeFileSync(join(cfg.archivesDir, 'Big-1.0-pc.zip'), Buffer.alloc(7000))
    mkdirSync(join(cfg.gamesDir, 'stray'), { recursive: true })
    writeFileSync(join(cfg.gamesDir, 'stray', 'x'), Buffer.alloc(100))
    // A download name that cannot be a path in the downloads folder does not break the view.
    app.db.insertGame({ id: 'odd', title: 'Odd', status: 'installed', save_dir: 'Odd-1', build: 'b1', source: JSON.stringify({ archive: '../outside.zip' }) })
    await request(app.app).post('/api/system/storage/refresh').expect(200)
    const [s, again] = (await Promise.all([request(app.app).get('/api/system/storage').expect(200), request(app.app).get('/api/system/storage').expect(200)])).map((r) => r.body)
    expect(again).toEqual(s)
    expect(s.games.find((g: { id: string }) => g.id === 'odd')).toMatchObject({ download: null })
    expect(s.games[0]).toMatchObject({ id: 'big', bytes: 10500, download: { name: 'Big-1.0-pc.zip', bytes: 7000 } })
    expect(s.games[0].builds).toEqual(expect.arrayContaining([{ name: 'b2', current: true, bytes: 3000 }, { name: 'b2.mabc', current: false, bytes: 500 }]))
    expect(s.orphans).toEqual([{ name: 'stray', bytes: 100 }])
    expect(s.freeable.downloads).toBe(7000)
    expect(s.totals).toMatchObject({ builds: 3500, downloads: 7000 })
  })

  it('keeps defaults for everyone, which a person’s own choice replaces', async () => {
    expect((await request(app.app).get('/api/defaults').expect(200)).body).toEqual({ tagsExclude: [], lighterBackground: null, textSize: null, rollback: null, skip: null })
    await request(app.app).put('/api/defaults').send({ textSize: 2 }).expect(400)
    await request(app.app).put('/api/defaults').send({ rollback: 'yes' }).expect(400)
    await request(app.app).put('/api/defaults').send({ tagsExclude: ['horror', 'horror'], lighterBackground: true, textSize: 1.25, rollback: true }).expect(200)
    expect((await request(app.app).get('/api/defaults').expect(200)).body).toEqual({ tagsExclude: ['horror'], lighterBackground: true, textSize: 1.25, rollback: true, skip: null })
    expect((await request(app.app).get('/api/me/tags').expect(200)).body).toEqual({ include: [], exclude: ['horror'], source: 'admin' })
    await request(app.app).put('/api/me/tags').send({ include: [], exclude: [] }).expect(200)
    expect((await request(app.app).get('/api/me/tags').expect(200)).body).toEqual({ include: [], exclude: [], source: 'you' })
  })

  it('says where each server setting comes from, and never a secret', async () => {
    const sys = (await request(app.app).get('/api/system').expect(200)).body
    expect(sys.setBy).toMatchObject({ RENPLAY_AUTH: 'server', RENPLAY_BACKUP_DIR: 'server', RENPLAY_LOG_LEVEL: 'default' })
    expect(Object.keys(sys.setBy).some((k) => /SECRET|PASSWORD|TOKEN/.test(k))).toBe(false)
    expect(sys.keepDownloadsChosen).toBe(false)
    expect(sys.sync.chosen).toBe(false)
  })

  it('reports a backup it cannot write, without bringing the server down', async () => {
    // The part file for the next seconds cannot be created (a folder is in its place), as on a full disk.
    const pad = (n: number) => String(n).padStart(2, '0')
    const blocked: string[] = []
    for (let s = 0; s < 4; s++) {
      const d = new Date(Date.now() + s * 1000)
      const name = `.saves-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.zip.part`
      mkdirSync(join(backupDir, name), { recursive: true })
      blocked.push(name)
    }
    const copies = () => readdirSync(join(backupDir, 'library'))
    const library = copies()
    await expect(app.backups.run()).rejects.toThrow()
    expect((await app.backups.info()).error).toBeTruthy()
    // A failed run leaves no database copy behind, so retries cannot pile them up.
    expect(copies().filter((n) => !library.includes(n))).toEqual([])
    await new Promise((r) => setTimeout(r, 200))
    for (const name of blocked) rmSync(join(backupDir, name), { recursive: true, force: true })
  })
})

describe('save backups on a small disk', () => {
  let root = ''
  let app: App
  let dir = ''
  let free = 10 ** 12
  // The zips the backup folder held each time the (fake) disk was asked for its free space.
  const asked: string[][] = []
  const zips = () => readdirSync(dir).filter((n) => /^saves-.*\.zip$/.test(n)).sort()
  const copies = () => readdirSync(join(dir, 'library')).filter((n) => /^library-\d/.test(n)).sort()
  const age = (path: string, days: number) => utimesSync(path, new Date(Date.now() - days * 24 * 3600_000), new Date(Date.now() - days * 24 * 3600_000))
  const day = (n: number) => `2026-01-0${n}`
  // A server that has not failed before, as after a restart.
  const server = (keep = 3) => new SaveBackups({ ...loadConfig(), backupKeep: keep }, app.db, app.services.saveStores, async () => (asked.push(zips()), { total: 10 ** 12, free }))
  /** Days of backups as earlier runs left them, and a migration copy that must stay. */
  const seed = (days: number[]) => {
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(join(dir, 'library'), { recursive: true })
    for (const d of days) {
      writeFileSync(join(dir, `saves-${day(d)}-030000.zip`), 'x'.repeat(100))
      writeFileSync(join(dir, 'library', `library-${day(d)}T030000.000Z-a.db`), 'old')
    }
    writeFileSync(join(dir, 'library', 'library-before-16-to-17-2026-01-01.db'), 'Migration copy')
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'renplay-backups-small-'))
    dir = join(root, 'elsewhere')
    Object.assign(process.env, { DATA_DIR: join(root, 'data'), GAMES_DIR: join(root, 'games'), RENPLAY_AUTH: 'off', RENPLAY_BACKUP_DIR: dir, RENPLAY_CATALOG_URLS: 'http://127.0.0.1:9/none', RENPLAY_ENGINES_URL: 'http://127.0.0.1:9/none' })
    Db.open(loadConfig().dataDir).close()
    app = await createApp(loadConfig(), { startJobs: false })
    await app.saves.write('Story-1', '1-1-LT1.save', Buffer.from('owner save'))
  })
  afterEach(() => {
    free = 10 ** 12
    asked.length = 0
    vi.restoreAllMocks()
  })
  afterAll(() => {
    app?.close()
    rmSync(root, { recursive: true, force: true })
    for (const k of ['DATA_DIR', 'GAMES_DIR', 'RENPLAY_AUTH', 'RENPLAY_BACKUP_DIR', 'RENPLAY_CATALOG_URLS', 'RENPLAY_ENGINES_URL']) delete process.env[k]
  })

  it('removes old daily copies before it writes the new zip, so a full set needs no room for one more', async () => {
    seed([1, 2, 3])
    const name = await server().run()
    // When the disk was asked, the folder held one zip fewer than the number kept.
    expect(asked[0]).toEqual([`saves-${day(2)}-030000.zip`, `saves-${day(3)}-030000.zip`])
    expect(zips()).toEqual([`saves-${day(2)}-030000.zip`, `saves-${day(3)}-030000.zip`, name])
    expect(copies().some((n) => n.startsWith(`library-${day(1)}`))).toBe(false)
    expect(copies()).toHaveLength(3)
    expect(readdirSync(join(dir, 'library'))).toContain('library-before-16-to-17-2026-01-01.db')
    // Keeping one, the newest zip stays until the new one is whole.
    seed([1])
    expect(zips()).toHaveLength(1)
    expect(await server(1).run()).toBeTruthy()
    expect(asked.at(-1)).toHaveLength(1)
    expect(zips()).toHaveLength(1)
  })

  it('skips a run the disk has no room for, says what to do, writes nothing and tries again only the next day', async () => {
    seed([1, 2])
    for (const n of zips()) age(join(dir, n), 3)
    const before = { zips: zips(), copies: copies() }
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    free = 50
    const s = server()
    await expect(s.runIfDue()).rejects.toThrow(/RENPLAY_BACKUP_KEEP.*RENPLAY_BACKUP_DIR/s)
    const line = log.mock.calls.map((c) => String(c[0])).find((l) => /Not enough space/.test(l))
    expect(line).toMatch(/ warn .*\[backup\].*Free space/s)
    expect((await s.info()).next).toBeGreaterThan(Date.now() + 23 * 3600_000)
    // The hourly check finds nothing due.
    for (let i = 0; i < 3; i++) expect(await s.runIfDue()).toBeNull()
    expect({ zips: zips(), copies: copies() }).toEqual(before)
    expect(readdirSync(dir).filter((n) => n.endsWith('.part'))).toEqual([])
    // Back up now works once there is room, and clears the error.
    free = 10 ** 12
    await s.run()
    expect((await s.info()).error).toBeNull()
  })

  it('sweeps part files a killed server left behind: old ones at any time, every one at start', async () => {
    seed([1])
    const old = [join(dir, `.saves-${day(1)}-030000.zip.part`), join(dir, 'library', `.library-${day(1)}T030000.000Z-a.db.part`)]
    const recent = join(dir, `.saves-${day(5)}-030000.zip.part`)
    for (const f of [...old, recent]) writeFileSync(f, 'half')
    for (const f of old) age(f, 8)
    const s = server()
    await s.run()
    for (const f of old) expect(() => statSync(f)).toThrow()
    // A recent one may still be growing in another process.
    expect(statSync(recent).size).toBe(4)
    s.start()
    try {
      await vi.waitFor(() => expect(() => statSync(recent)).toThrow())
    } finally {
      s.stop()
    }
  })
})

it('restores isolated profile identities, saves, notes and both kinds of history from a backup and its library copy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'omniplay-profile-restore-'))
  const cfg = { ...loadConfig(), dataDir: join(root, 'data'), backupDir: join(root, 'backup') }
  const db = Db.open(cfg.dataDir)
  let restored: Db | undefined
  try {
    db.insertGame({ id: 'a', title: 'A', save_dir: 'Shared', engine: '7.8.7', isolated_saves: 1 })
    const stores = new SaveStores(cfg, db)
    const profile = stores.profile(1, 'a')
    const project = new ProjectFilesStore(profile.store,profile.dir,storyFilesPolicy(),'base-a')
    await project.prepare('a'.repeat(32),0,[{path:'characters/monika.chr',kind:'deleted'}])
    await project.commit('a'.repeat(32))
    await profile.store.write(profile.dir, '1-1.save', Buffer.from('old'))
    await profile.store.write(profile.dir, '1-1.save', Buffer.from('new'))
    stores.setNote(1, profile.noteDir, '1-1.save', { title: 'Named', note: 'Keep', pinned_at: '2026-01-01' }, '')
    await stores.of(1).write('Shared', 'persistent', Buffer.from('legacy old'))
    await stores.of(1).write('Shared', 'persistent', Buffer.from('legacy new'))
    db.updateGame('a', { engine: '8.5.3' })
    const modern = stores.profile(1, 'a')
    await modern.store.write(modern.dir, 'persistent', Buffer.from('modern'))
    const backups = new SaveBackups(cfg, db, stores)
    const name = await backups.run()
    const info = await backups.info()
    const files = await readZipEntries(join(cfg.backupDir, name), () => true, SAVES_ZIP)
    const target = join(root, 'restored')
    mkdirSync(target, { recursive: true })
    copyFileSync(info.library!.path, join(target, 'library.db'))
    for (const [path, data] of files) {
      let rel: string | undefined
      if (path.startsWith('1-owner/')) rel = 'users/1/saves/' + path.slice('1-owner/'.length)
      else if (path.startsWith('save-profiles/1/')) rel = 'users/1/save-profiles/' + path.slice('save-profiles/1/'.length)
      else if (path.startsWith('legacy-history/1/')) rel = 'users/1/save-history/' + path.slice('legacy-history/1/'.length)
      if (!rel) continue
      const dest = join(target, rel)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, data)
    }
    restored = Db.open(target)
    const recovered = new SaveStores({ ...cfg, dataDir: target }, restored)
    expect(recovered.profile(1, 'a').profile.id).toBe(modern.profile.id)
    expect((await recovered.profile(1, 'a').store.read('data', 'persistent')).toString()).toBe('modern')
    restored.updateGame('a', { engine: '7.8.7' })
    const legacy = recovered.profile(1, 'a')
    expect(legacy.profile.id).toBe(profile.profile.id)
    expect((await new ProjectFilesStore(legacy.store,legacy.dir,storyFilesPolicy(),'base-a').inspect()).snapshot).toMatchObject({revision:1,changes:[{path:'characters/monika.chr',kind:'deleted'}]})
    expect((await legacy.store.read(legacy.dir, '1-1.save')).toString()).toBe('new')
    expect(recovered.note(1, legacy.noteDir, '1-1.save')).toMatchObject({ title: 'Named', note: 'Keep', pinned_at: '2026-01-01' })
    const history = await legacy.store.history(legacy.dir, '1-1.save')
    expect(history).toHaveLength(1)
    await legacy.store.restoreVersion(legacy.dir, history[0]!.id)
    expect((await legacy.store.read(legacy.dir, '1-1.save')).toString()).toBe('old')
    expect((await recovered.of(1).read('Shared', 'persistent')).toString()).toBe('legacy new')
    expect(await recovered.of(1).history('Shared', 'persistent')).toHaveLength(1)
  } finally { restored?.close(); db.close(); rmSync(root, { recursive: true, force: true }) }
})
