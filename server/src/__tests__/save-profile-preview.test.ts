import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { Db } from '../db.js'
import { loadConfig } from '../config.js'
import { ContentMode } from '../content/mode.js'
import { SaveStores } from '../saves/stores.js'
import { createSavesRouter } from '../saves/routes.js'
import { profileArchiveFolder } from '../shared/save-profile-archive.js'
import { readZipEntries } from '../util/zip.js'
import { SAVES_ZIP } from '../saves/savefile.js'
import { putMirrorEntry, renpyRuntime, sharedMirror } from './runtime-browser.js'

it('binds preview runtime routes to a profile and never accepts stale client writes or deletes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'omniplay-preview-'))
  const db = Db.open(root)
  try {
    const cfg = { ...loadConfig(), dataDir: root, backupDir: null, saveIsolationPreview: false }
    const saveStores = new SaveStores(cfg, db)
    db.insertGame({ id: 'a', title: 'A', save_dir: 'Shared', engine: '7.8.7', isolated_saves: 1 })
    db.insertGame({ id: 'b', title: 'B', save_dir: 'Shared', engine: '7.8.7' })
    await saveStores.of(1).write('Shared', 'persistent', Buffer.from('old'))
    const app = express()
    app.use(express.json())
    app.use('/api', createSavesRouter({ db, content: new ContentMode(cfg, db), cfg, saveStores, accounts: { current: () => ({ id: 1 }) }, saves: saveStores.of(1) } as never))
    const a = saveStores.profile(1, 'a'), b = saveStores.profile(1, 'b')
    const url = '/api/saves/a/file?path=Shared/persistent'
    const put = (id?: string) => {
      const r = request(app).put(url).set('content-type', 'application/octet-stream')
      if (id) r.set('x-omniplay-save-profile', id)
      return r.send(Buffer.from('new'))
    }
    await put().expect(412)
    await put(b.profile.id).expect(412)
    await put(a.profile.id).expect(200)
    const boot = await request(app).get('/api/saves/a/boot').set('x-omniplay-save-profile', a.profile.id).expect(200)
    expect(boot.body).toMatchObject({ profile: a.profile.id, files: [{ path: 'Shared/persistent', data: Buffer.from('new').toString('base64') }], lazy: [] })
    expect(await b.store.list(b.dir)).toEqual([])
    expect((await saveStores.of(1).read('Shared', 'persistent')).toString()).toBe('old')
    await request(app).put('/api/saves/a/file?path=Other/persistent').set('x-omniplay-save-profile', a.profile.id).set('content-type', 'application/octet-stream').send(Buffer.from('bad')).expect(412)
    db.updateGame('a', { engine: '8.5.3' })
    await request(app).delete(url).set('x-omniplay-save-profile', a.profile.id).expect(412)
    expect((await a.store.read(a.dir, 'persistent')).toString()).toBe('new')
    const modern = saveStores.profile(1, 'a')
    expect(await modern.store.list(modern.dir)).toEqual([])
    db.updateGame('a', { isolated_saves: 0 })
    await put(modern.profile.id).expect(412)
    db.updateGame('b', { separate_installation: 1 })
    const copyUrl = '/api/saves/b/file?path=Shared/persistent'
    await request(app).put(copyUrl).set('content-type', 'application/octet-stream').send(Buffer.from('stale')).expect(412)
    await request(app).put(copyUrl).set('content-type', 'application/octet-stream').set('x-omniplay-save-profile', b.profile.id).send(Buffer.from('copy')).expect(200)
    expect((await b.store.read(b.dir, 'persistent')).toString()).toBe('copy')
    expect((await saveStores.of(1).read('Shared', 'persistent')).toString()).toBe('old')
    expect((await a.store.read(a.dir, 'persistent')).toString()).toBe('new')
    db.insertGame({ id: 'fresh', title: 'Fresh', save_dir: 'Shared', engine: '7.8.7', isolated_saves: 1 })
    const fresh = saveStores.profile(1, 'fresh')
    await request(app).get('/api/saves/fresh/boot').expect(412)
    await request(app).get('/api/saves/fresh/boot').set('x-omniplay-save-profile', fresh.profile.id).expect(200).expect(r => expect(r.body.files).toEqual([]))
    const inventory = await request(app).get('/api/saves/a/profile').expect(200)
    expect(inventory.body).toMatchObject({ isolated: false, profiles: [{ domain: 'python2' }, { domain: 'python3' }] })
    await request(app).post('/api/saves/a/profile/migrate').send({ profile: modern.profile.id, files: [] }).expect(200)
    await request(app).get('/api/saves/a/profile').expect(200).expect(r => expect(r.body.isolated).toBe(true))
    await put().expect(412)
    await put(modern.profile.id).expect(200)
    const shared = '/api/saves/b/file?path=persistent/series-state'
    await request(app).put(shared).set('x-omniplay-save-profile', b.profile.id).set('content-type', 'application/octet-stream').send(Buffer.from([0x80, 2, 0x4e, 0x2e])).expect(200)
    const sameDomain = await request(app).get('/api/saves/fresh/boot').set('x-omniplay-save-profile', fresh.profile.id).expect(200)
    expect(sameDomain.body.files.map((file: { path: string }) => file.path)).toContain('persistent/series-state')
    const otherDomain = await request(app).get('/api/saves/a/boot').set('x-omniplay-save-profile', modern.profile.id).expect(200)
    expect(otherDomain.body.files.map((file: { path: string }) => file.path)).not.toContain('persistent/series-state')
    const tag = profileArchiveFolder(b.profile.installation_id, b.profile.domain)
    const exported = await request(app).get('/api/saves-export').responseType('blob').expect(200)
    const entries = await readZipEntries(exported.body, () => true, SAVES_ZIP)
    expect(entries.get(tag + '/persistent')?.toString()).toBe('copy')
    expect(entries.get('Shared/persistent')?.toString()).toBe('old')
    const dest = saveStores.archiveDestination(1, tag, db.allGames())
    expect(dest.store.root).toBe(b.store.root)
    expect(() => saveStores.archiveDestination(1, tag, [])).toThrow(/not found/)
  } finally { db.close(); rmSync(root, { recursive: true, force: true }) }
})

it('isolates browser mirrors by profile and preserves legacy entries and failed deletions', async () => {
  const indexedDB = sharedMirror()
  const profile = 'a'.repeat(32), other = 'b'.repeat(32)
  await putMirrorEntry(indexedDB, { key: '1:Game/persistent', userId: 1, path: 'Game/persistent', data: new Uint8Array([9]), synced: 0 })
  const fetch = vi.fn(async (input: unknown, init?: any) => {
    if (String(input).endsWith('/boot')) return new Response(JSON.stringify({ saveDir: 'Game', files: [], lazy: [], profile: init.headers.get('x-omniplay-save-profile') }))
    return new Response('{}', { status: 412 })
  })
  const a = renpyRuntime({ userId: 1, indexedDB, fetch, saveProfile: profile, framed: false })
  await a.boot()
  expect(a.read('Game/persistent')).toBeNull()
  a.write('Game/persistent', new Uint8Array([1]), 10)
  await a.idle()
  await vi.waitFor(async () => expect((await a.entries()).find(e => e.profile === profile)).toMatchObject({ synced: 0 }))
  const b = renpyRuntime({ userId: 1, indexedDB, fetch, saveProfile: other, framed: false })
  await b.boot()
  expect(b.read('Game/persistent')).toBeNull()
  expect(await b.entries()).toEqual(expect.arrayContaining([expect.objectContaining({ key: '1:Game/persistent', synced: 0 }), expect.objectContaining({ key: '1:profile:' + profile + ':Game/persistent', synced: 0 })]))
  await putMirrorEntry(indexedDB, { key: '1:profile:' + other + ':Game/removed.save', userId: 1, profile: other, path: 'Game/removed.save', data: null, mtime: 12, synced: 0 })
  const returning = renpyRuntime({ userId: 1, indexedDB, fetch, saveProfile: other, framed: false })
  await returning.boot()
  await returning.idle()
  expect(returning.runtime.state.queue.size).toBe(1)
  expect((await returning.entries()).find(e => e.path === 'Game/removed.save')).toMatchObject({ synced: 0, data: null })
})
