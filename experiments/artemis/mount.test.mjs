import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { ArtemisFiles } from '../dist/engines/artemis/files.js'
import { artemisRevision } from '../dist/engines/artemis/revision.js'
import { HttpSource } from '../dist/core/source.js'
import { inspectInstallation } from './mount.mjs'

const modules = { ArtemisFiles, artemisRevision }
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
const memory = b => ({ size: b.length, read: async (o, n) => new Uint8Array(b.subarray(o, o + n)) })
function fixture(text) {
  const name = Buffer.from('script/demo.txt'), body = Buffer.from(text)
  const indexSize = 4 + 16 + name.length
  const index = Buffer.concat([u32(1), u32(name.length), name, u32(0), u32(7 + indexSize), u32(body.length)])
  const key = createHash('sha1').update(index).digest()
  return Buffer.concat([Buffer.from('pf8'), u32(indexSize), index, Buffer.from(body.map((b, i) => b ^ key[i % 20]))])
}
const exe = Buffer.from('MZ synthetic Artemis Engine Rev.3067')
test('mounts original archive layout over bounded HTTP ranges, with numeric overlay and no native saves', async () => {
  const pack = fixture('overlay')
  const reads = []
  const server = createServer((req, res) => {
    const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')
    if (!match) { res.writeHead(400).end(); return }
    const a = Number(match[1]), b = Number(match[2])
    reads.push([a, b])
    res.writeHead(206, { 'Content-Range': 'bytes ' + a + '-' + b + '/' + pack.length, 'Content-Length': b-a+1 })
    res.end(pack.subarray(a, b+1))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/pack'
    const result = await inspectInstallation([
      ['Game.pfs', memory(fixture('base'))],
      ['Game.pfs.069', new HttpSource(url, pack.length)],
      ['GAME.EXE', memory(exe)],
      ['savedata/system.dat', memory(Buffer.from('private'))],
    ], modules)
    assert.equal(result.version, '3067')
    assert.equal(result.profile, null)
    assert.equal(result.executableSha256, createHash('sha256').update(exe).digest('hex'))
    assert.equal(result.files.archives.length, 2)
    assert.equal(Buffer.from(await result.files.read('script/demo.txt')).toString(), 'overlay')
    assert.equal(await result.files.read('savedata/system.dat'), null)
    assert.ok(reads.length >= 3)
    assert.ok(reads.every(([a,b]) => b-a+1 < pack.length))
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})
test('refuses traversal, malformed archives and unknown identities without guessing a revision', async () => {
  const valid = [['game.pfs', memory(fixture('text'))], ['game.exe', memory(exe)]]
  await assert.rejects(inspectInstallation([...valid, ['../other', memory(exe)]], modules), /Invalid installation path/)
  await assert.rejects(inspectInstallation([['game.pfs', memory(Buffer.alloc(11))], valid[1]], modules), /Invalid PF8 header/)
  assert.equal((await inspectInstallation(valid, modules)).profile, null)
})
