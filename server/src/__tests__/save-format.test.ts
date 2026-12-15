import { deflateSync } from 'node:zlib'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import yazl from 'yazl'
import { inspectSaveFormat } from '../saves/savefile.js'
import { Db } from '../db.js'
import { loadConfig } from '../config.js'
import { SaveStores } from '../saves/stores.js'

function zip(entries: Record<string, Buffer>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const z = new yazl.ZipFile()
    const chunks: Buffer[] = []
    z.outputStream.on('data', (c: Buffer) => chunks.push(c))
    z.outputStream.on('error', reject)
    z.outputStream.on('end', () => resolve(Buffer.concat(chunks)))
    for (const [name, data] of Object.entries(entries)) z.addBuffer(data, name)
    z.end()
  })
}

const pickle = (protocol: number) => Buffer.from([0x80, protocol, 0x4e, 0x2e])

it('recognizes incompatible binary protocols in real ZIP save containers without executing them', async () => {
  const modern = await zip({ log: pickle(5), renpy_version: Buffer.from('8.5.3') })
  expect(await inspectSaveFormat(modern, 'slot', 'python2')).toEqual({ protocol: 5, renpyVersion: '8.5.3', compatibility: 'incompatible' })
  expect(await inspectSaveFormat(modern, 'slot', 'python3')).toMatchObject({ protocol: 5, compatibility: 'unknown' })
  const legacy = await zip({ log: pickle(2), renpy_version: Buffer.from('7.8.7') })
  expect(await inspectSaveFormat(legacy, 'slot', 'python2')).toEqual({ protocol: 2, renpyVersion: '7.8.7', compatibility: 'unknown' })
  const broken = await zip({ screenshot: pickle(5) })
  expect(await inspectSaveFormat(broken, 'slot', 'python2')).toMatchObject({ protocol: null, compatibility: 'unknown' })
  expect(await inspectSaveFormat(pickle(5), 'slot', 'python2')).toMatchObject({ protocol: null, compatibility: 'unknown' })
})

it('inspects compressed persistent data with trailing signatures and preserves uncertainty', async () => {
  const modern = Buffer.concat([deflateSync(pickle(5)), Buffer.from('signature')])
  expect(await inspectSaveFormat(modern, 'persistent', 'python2')).toMatchObject({ protocol: 5, compatibility: 'incompatible' })
  expect(await inspectSaveFormat(deflateSync(pickle(2)), 'persistent', 'python2')).toMatchObject({ protocol: 2, compatibility: 'unknown' })
  expect(await inspectSaveFormat(pickle(5), 'persistent', 'python2')).toMatchObject({ protocol: 5, compatibility: 'incompatible' })
  expect(await inspectSaveFormat(Buffer.from([0x80, 5]), 'persistent', 'python2')).toMatchObject({ protocol: null, compatibility: 'unknown' })
  expect(await inspectSaveFormat(Buffer.from('invalid'), 'persistent', 'python2')).toMatchObject({ protocol: null, compatibility: 'unknown' })
})

it('inventories conflicting candidates without migrating or changing any save bytes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'omniplay-format-'))
  const db = Db.open(root)
  try {
    const stores = new SaveStores({ ...loadConfig(), dataDir: root }, db)
    db.insertGame({ id: 'a', title: 'A', save_dir: 'Shared', engine: '7.8.7' })
    db.insertGame({ id: 'b', title: 'B', save_dir: 'shared', engine: '8.5.3' })
    const data = await zip({ log: pickle(5) })
    await stores.of(1).write('Shared', '1-1.save', data)
    await stores.of(1).write('Shared', 'persistent', deflateSync(pickle(2)))
    const report = await stores.inspectLegacy(1, 'a')
    expect(report.candidates).toEqual(['a', 'b'])
    expect(report.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: '1-1.save', format: expect.objectContaining({ compatibility: 'incompatible' }) }),
      expect.objectContaining({ name: 'persistent', format: expect.objectContaining({ compatibility: 'unknown' }) }),
    ]))
    expect(await stores.of(1).read('Shared', '1-1.save')).toEqual(data)
    const { store, dir } = stores.profile(1, 'a')
    expect(await store.list(dir)).toEqual([])
    const rejected = await store.importFiles(dir, [{ filename: 'modern.save', data }])
    expect(rejected.skipped[0]?.reason).toMatch(/incompatible/)
    expect(await store.list(dir)).toEqual([])
    const accepted = await store.importFiles(dir, [{ filename: 'legacy.save', data: await zip({ log: pickle(2) }) }])
    expect(accepted.imported).toEqual(['legacy.save'])
    const target = stores.profile(1, 'b')
    expect(await store.copySave(dir, 'legacy.save', target.dir, target.store)).toBe('legacy.save')
    expect(await target.store.read(target.dir, 'legacy.save')).toEqual(await store.read(dir, 'legacy.save'))
  } finally { db.close(); rmSync(root, { recursive: true, force: true }) }
})
