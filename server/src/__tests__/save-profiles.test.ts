import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Db } from '../db.js'
import { loadConfig } from '../config.js'
import { SaveStores } from '../saves/stores.js'

it('isolates installations, accounts and runtime generations and preserves history across reopening', async () => {
  const root = mkdtempSync(join(tmpdir(), 'omniplay-profiles-'))
  let db = Db.open(root)
  const cfg = { ...loadConfig(), dataDir: root }
  const stores = () => new SaveStores(cfg, db)
  const name = '1-1-LT1.save'
  try {
    db.raw.exec("INSERT INTO users (id, username, name, role, created_at) VALUES (2, 'player', 'Player', 'player', '2026-01-01')")
    db.insertGame({ id: 'a', title: 'A', save_dir: 'Shared', engine: '7.8.7' })
    db.insertGame({ id: 'b', title: 'B', save_dir: 'Shared', engine: '7.8.7' })
    const s = stores()
    const a = s.profile(1, 'a'), b = s.profile(1, 'b'), other = s.profile(2, 'a')
    expect(new Set([a.profile.id, b.profile.id, other.profile.id]).size).toBe(3)
    await s.of(1).write('Shared', name, Buffer.from('legacy'))
    await a.store.write(a.dir, name, Buffer.from('first'))
    await a.store.write(a.dir, name, Buffer.from('second'))
    await a.store.write(a.dir, 'persistent', Buffer.from('python2'))
    expect(await b.store.list(b.dir)).toEqual([])
    expect(await other.store.list(other.dir)).toEqual([])
    db.updateGame('a', { title: 'Changed', build: 'new', engine: '8.5.3', save_dir: 'Renamed' })
    const modern = s.profile(1, 'a')
    expect(modern.profile.id).not.toBe(a.profile.id)
    expect(await modern.store.list(modern.dir)).toEqual([])
    await modern.store.write(modern.dir, name, Buffer.from('python3'))
    db.updateGame('a', { engine: '7.8.7' })
    db.close()
    db = Db.open(root)
    const restored = stores().profile(1, 'a')
    expect(restored.profile.id).toBe(a.profile.id)
    expect((await restored.store.read(restored.dir, name)).toString()).toBe('second')
    expect((await restored.store.read(restored.dir, 'persistent')).toString()).toBe('python2')
    const history = await restored.store.history(restored.dir, name)
    expect(history).toHaveLength(1)
    await restored.store.restoreVersion(restored.dir, history[0]!.id)
    expect((await restored.store.read(restored.dir, name)).toString()).toBe('first')
    expect((await stores().of(1).read('Shared', name)).toString()).toBe('legacy')
    const reopened = stores()
    await reopened.copy(1, 2, [], ['a'])
    expect((await reopened.profile(2, 'a').store.read('data', name)).toString()).toBe('first')
    expect(await reopened.listProfiles(2, 'a')).toEqual(expect.arrayContaining([expect.objectContaining({ domain: 'python3', files: 1 })]))
    expect(await stores().of(1).listDirs()).toEqual(['Shared'])
    expect(db.raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 19 })
  } finally { db.close(); rmSync(root, { recursive: true, force: true }) }
})

it('does not reassign an archived profile to a reused slug or account number', () => {
  const db = new Db(':memory:')
  try {
    const s = new SaveStores(loadConfig(), db)
    db.insertGame({ id: 'story', title: 'Story', engine: '7.8.7' })
    const original = s.profile(1, 'story').profile
    db.updateGame('story', { installation_id: 'changed' })
    expect(s.profile(1, 'story').profile.id).toBe(original.id)
    db.deleteGame('story')
    db.insertGame({ id: 'story', title: 'Another story', engine: '7.8.7' })
    const replacement = s.profile(1, 'story').profile
    expect(replacement.installation_id).not.toBe(original.installation_id)
    expect(replacement.id).not.toBe(original.id)
    db.raw.exec("UPDATE users SET created_at = '2025-01-01' WHERE id = 1")
    expect(s.profile(1, 'story').profile.id).not.toBe(replacement.id)
    expect(db.raw.prepare('SELECT COUNT(*) AS n FROM save_profiles').get()).toEqual({ n: 3 })
    expect(() => s.profile(999, 'story')).toThrow(/User not found/)
    db.updateGame('story', { engine: '' })
    expect(() => s.profile(1, 'story')).toThrow(/runtime/)
    db.updateGame('story', { family: 'artemis' })
    expect(() => s.profile(1, 'story')).toThrow(/Ren’Py/)
  } finally { db.close() }
})
