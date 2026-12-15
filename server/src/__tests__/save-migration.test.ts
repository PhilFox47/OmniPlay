import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Db } from '../db.js'
import { loadConfig } from '../config.js'
import { SaveStores } from '../saves/stores.js'
import { usesSaveProfile } from '../saves/profiles.js'

const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const persistent = (protocol: number) => deflateSync(Buffer.from([0x80, protocol, 0x4e, 0x2e]))

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'omniplay-migration-'))
  const db = Db.open(root)
  const stores = new SaveStores({ ...loadConfig(), dataDir: root, backupDir: null }, db)
  db.insertGame({ id: 'a', title: 'A', save_dir: 'Shared', engine: '7.8.7' })
  db.insertGame({ id: 'b', title: 'B', save_dir: 'Shared', engine: '8.5.3' })
  const legacy = stores.of(1), target = stores.profile(1, 'a')
  const path = join(stores.folder(1), 'save-profiles', target.profile.id)
  return { root, db, stores, legacy, target, path, close: () => { db.close(); rmSync(root, { recursive: true, force: true }) } }
}

it('publishes an approved profile atomically, retains every legacy byte and retries without replacing it', async () => {
  const f = fixture()
  try {
    const old = persistent(5), chosen = persistent(2)
    await f.legacy.write('Shared', 'persistent', old)
    await f.legacy.write('Shared', 'persistent', chosen)
    await f.legacy.write('Shared', '1-1.save', Buffer.from('unidentified'))
    f.stores.setNote(1, 'Shared', '1-1.save', { title: 'Keep', note: 'Original', pinned_at: 'yes' }, '')
    const files = [{ name: 'persistent', sha256: hash(chosen) }]
    const request = { profile: f.target.profile.id, files }
    const result = await f.stores.migrateLegacy(1, 'a', request)
    expect(await f.target.store.read(f.target.dir, 'persistent')).toEqual(chosen)
    expect(await f.target.store.list(f.target.dir)).toHaveLength(1)
    expect(await f.legacy.read('Shared', 'persistent')).toEqual(chosen)
    expect(await f.legacy.read('Shared', '1-1.save')).toEqual(Buffer.from('unidentified'))
    expect(readFileSync(join(f.path, 'legacy', 'saves', '1-1.save')).toString()).toBe('unidentified')
    const historic = result.archived.find((x) => x.path.startsWith('history/'))!
    expect(readFileSync(join(f.path, 'legacy', historic.path))).toEqual(old)
    expect(JSON.parse(readFileSync(join(f.path, 'legacy', 'metadata.json'), 'utf8')).notes[0]).toMatchObject({ title: 'Keep', pinned_at: 'yes' })
    expect(readFileSync(result.databaseBackup).subarray(0, 15).toString()).toBe('SQLite format 3')
    expect(await f.stores.profile(1, 'b').store.list('data')).toEqual([])
    await f.target.store.write('data', 'persistent', Buffer.from('new'))
    expect(await f.stores.migrateLegacy(1, 'a', request)).toEqual(result)
    expect((await f.target.store.read('data', 'persistent')).toString()).toBe('new')
    await expect(f.stores.migrateLegacy(1, 'a', { ...request, files: [] })).rejects.toThrow(/different migration/)
  } finally { f.close() }
})

it('rejects stale approvals, unsupported formats and links without publishing partial data, then resumes', async () => {
  const f = fixture()
  try {
    const modern = persistent(5), legacy = persistent(2)
    await f.legacy.write('Shared', 'persistent', modern)
    const request = { profile: f.target.profile.id, files: [{ name: 'persistent', sha256: hash(modern) }] }
    await expect(f.stores.migrateLegacy(1, 'a', request)).rejects.toThrow(/incompatible/)
    expect(await f.target.store.list('data')).toEqual([])
    await f.legacy.write('Shared', 'persistent', legacy)
    await expect(f.stores.migrateLegacy(1, 'a', request)).rejects.toThrow(/changed/)
    const source = join(f.legacy.root, 'Shared')
    const link = join(source, 'link')
    symlinkSync(join(source, 'persistent'), link)
    const corrected = { ...request, files: [{ name: 'persistent', sha256: hash(legacy) }] }
    await expect(f.stores.migrateLegacy(1, 'a', corrected)).rejects.toThrow(/regular file/)
    rmSync(link)
    const stage = join(f.stores.folder(1), 'save-profiles', '.migration-' + f.target.profile.id)
    mkdirSync(stage, { recursive: true })
    writeFileSync(join(stage, 'interrupted-copy'), 'partial')
    await f.stores.migrateLegacy(1, 'a', corrected, true)
    expect(await f.target.store.read('data', 'persistent')).toEqual(legacy)
    const cfg = { ...loadConfig(), saveIsolationPreview: false }
    expect(usesSaveProfile(cfg, f.db.getGame('a')!, f.db, 1)).toBe(true)
    expect(usesSaveProfile(cfg, f.db.getGame('b')!, f.db, 1)).toBe(false)
    f.db.updateGame('a', { engine: '8.5.3' })
    expect(usesSaveProfile(cfg, f.db.getGame('a')!, f.db, 1)).toBe(true)
  } finally { f.close() }
})

it('never overwrites an existing profile or accepts another profile identity', async () => {
  const f = fixture()
  try {
    await f.target.store.write('data', 'persistent', persistent(2))
    await expect(f.stores.migrateLegacy(1, 'a', { profile: f.target.profile.id, files: [] })).rejects.toThrow(/already has data/)
    await expect(f.stores.migrateLegacy(1, 'a', { profile: f.stores.profile(1, 'b').profile.id, files: [] })).rejects.toThrow(/active profile/)
    expect(await f.target.store.read('data', 'persistent')).toEqual(persistent(2))
    const adopted = await f.stores.migrateLegacy(1, 'a', { profile: f.target.profile.id, files: [], keepExisting: true }, true)
    expect(adopted.selected).toEqual([])
    expect(await f.target.store.read('data', 'persistent')).toEqual(persistent(2))
    expect(usesSaveProfile({ ...loadConfig(), saveIsolationPreview: false }, f.db.getGame('a')!, f.db, 1)).toBe(true)
  } finally { f.close() }
})
