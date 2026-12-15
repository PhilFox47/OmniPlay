import { mkdtempSync, rmSync } from 'node:fs'
import { readFile, symlink, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { expect, it } from 'vitest'
import { Db } from '../db.js'
import { loadConfig } from '../config.js'
import { SaveStores } from '../saves/stores.js'
import { ProjectFilesStore, validateProjectChanges } from '../saves/project-files.js'
import { PROJECT_FILES_LIMITS, storyFilesPolicy, projectPathAllowed } from '../shared/project-files.js'

const policy = storyFilesPolicy(['fixture.bin.txt', 'before play'])
const a = 'a'.repeat(32), b = 'b'.repeat(32), c = 'c'.repeat(32)
const deleted = { path: 'characters/sayori.chr', kind: 'deleted' }
const empty = { path: 'have a nice weekend!', kind: 'file', data: '' }
const binary = { path: 'characters/sayori.chr', kind: 'file', data: 'AAH/' }

it('accepts only canonical, bounded, explicitly allowed project data and preserves empty files', () => {
  expect(validateProjectChanges([deleted, empty], policy)).toEqual([deleted, empty])
  expect(validateProjectChanges([binary], policy)).toEqual([binary])
  expect(projectPathAllowed('iiiiiiii.txt', policy)).toBe(true)
  expect(projectPathAllowed('before play', policy)).toBe(true)
  for (const path of ['../characters/sayori.chr', '/characters/sayori.chr', 'characters\\sayori.chr', 'characters/../sayori.chr', 'game/script.rpy', 'game/script.rpyc', 'game/archive.rpa', 'renpy/boot.py', 'main.py', 'log.txt', 'traceback.txt', 'arbitrary.png', 'characters/.chr', 'game/firstrun/', 'characters/monika.chr\0']) {
    expect(() => validateProjectChanges([{ path, kind: 'deleted' }], policy)).toThrow()
  }
  expect(() => storyFilesPolicy(['main.py'])).toThrow()
  expect(() => validateProjectChanges([deleted, { ...deleted, path: 'characters/SAYORI.chr' }], policy)).toThrow()
  for (const data of ['not base64', 'AA', 'AB==', '====']) expect(() => validateProjectChanges([{ ...empty, data }], policy)).toThrow()
  expect(() => validateProjectChanges([{ ...empty, data: Buffer.alloc(PROJECT_FILES_LIMITS.fileBytes + 1).toString('base64') }], policy)).toThrow()
  expect(() => validateProjectChanges(Array.from({ length: 5 }, (_, i) => ({ path: 'characters/' + i + '.chr', kind: 'file', data: Buffer.alloc(PROJECT_FILES_LIMITS.fileBytes).toString('base64') })), policy)).toThrow()
})

it('journals checkpoints, preserves conflicts and resets by revision in the correct save profile', async () => {
  const root = mkdtempSync(join(tmpdir(), 'omniplay-project-'))
  const db = Db.open(root)
  try {
    db.raw.exec("INSERT INTO users (id, username, name, role, created_at) VALUES (2, 'player', 'Player', 'player', '2026-01-01')")
    db.insertGame({ id: 'a', title: 'A', save_dir: 'Shared', engine: '7.8.7' })
    db.insertGame({ id: 'b', title: 'B', save_dir: 'Shared', engine: '7.8.7' })
    const stores = new SaveStores({ ...loadConfig(), dataDir: root }, db)
    const get = (user = 1, game = 'a', base = 'base-a') => {
      const profile = stores.profile(user, game)
      return new ProjectFilesStore(profile.store, profile.dir, policy, base)
    }
    const first = get()
    expect(await first.inspect()).toMatchObject({ snapshot: { revision: 0, changes: [] }, pending: null })
    await first.prepare(a, 0, [deleted, empty])
    expect(await get().inspect()).toMatchObject({ snapshot: { revision: 0, changes: [] }, pending: a })
    await expect(get().prepare(b, 0, [binary])).rejects.toMatchObject({ status: 409 })
    await expect(get().reset(0)).rejects.toMatchObject({ status: 409 })
    await expect(get().commit(b)).rejects.toMatchObject({ status: 409 })
    expect(await get().commit(a)).toMatchObject({ revision: 1, changes: [deleted, empty] })
    expect(await get().commit(a)).toMatchObject({ revision: 1 })
    await get().prepare(c, 1, [binary])
    expect(await get().commit(c)).toMatchObject({ revision: 2, changes: [binary] })
    expect(await get().reset(2)).toMatchObject({ revision: 3, changes: [] })
    await expect(get().prepare(a, 0, [deleted])).rejects.toMatchObject({ status: 409 })
    const profile = stores.profile(1, 'a')
    const projectRoot = join(dirname(profile.store.root), 'project-files')
    expect(JSON.parse(await readFile(join(projectRoot, 'conflicts', b + '.json'), 'utf8')).changes).toEqual([binary])
    expect(JSON.parse(await readFile(join(projectRoot, 'history', '0000000000000002.json'), 'utf8')).changes).toEqual([binary])
    expect(await profile.store.list(profile.dir)).toEqual([])
    for (const other of [get(2), get(1, 'b')]) expect(await other.inspect()).toMatchObject({ snapshot: { revision: 0, changes: [] } })
    await expect(get(1, 'a', 'unknown-base').inspect()).rejects.toMatchObject({ status: 409 })
    db.updateGame('a', { engine: '8.5.3' })
    expect(await get().inspect()).toMatchObject({ snapshot: { revision: 0, changes: [] } })
    db.updateGame('a', { engine: '7.8.7' })
    expect(await get().inspect()).toMatchObject({ snapshot: { revision: 3, changes: [] } })
    const copy = stores.profile(1, 'b')
    await mkdir(dirname(copy.store.root), { recursive: true })
    await symlink(projectRoot, join(dirname(copy.store.root), 'project-files'), 'dir')
    await expect(get(1, 'b').inspect()).rejects.toMatchObject({ status: 409 })
    expect(await get().inspect()).toMatchObject({ snapshot: { revision: 3, changes: [] } })
  } finally { db.close(); rmSync(root, { recursive: true, force: true }) }
})
