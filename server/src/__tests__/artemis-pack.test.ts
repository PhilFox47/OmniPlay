import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { expect, it } from 'vitest'
import { packArtemis } from '../pipeline/artemis.js'
import { PackWriter, PackReader, writeIndex } from '../pipeline/pack.js'
import type { EngineInfo } from '../shared/api.js'
import type { JobContext } from '../jobs/manager.js'

it('packs native resources as inert binary paths and keeps trial saves and executables out', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'omni-artemis-'))
  try {
    const runtime = join(dir, 'runtime')
    mkdirSync(runtime)
    writeFileSync(join(runtime, 'index.html'), '<head></head>')
    writeFileSync(join(runtime, 'host.js'), '// trusted')
    const entries = Object.entries({ 'Game/Game.pfs': 'pf8fixture', 'Game/evil.js': 'untrusted', 'Game/Game.exe': 'MZ', 'Game/savedata/a.dat': 'private' }).map(([path, value]) => ({ path, size: Buffer.byteLength(value), seekable: false, open: async () => Readable.from([Buffer.from(value)]) }))
    const engine: EngineInfo = { family: 'artemis', label: 'Trial', root: 'Game/', entry: '__artemis/index.html', executableSha256: 'test', installable: true, warnings: [] }
    const pack = new PackWriter(join(dir, 'assets.pack'))
    try { await packArtemis({ kind: 'dir', entries, close() {} }, engine, pack, { signal: new AbortController().signal, progress() {} } as JobContext, runtime) }
    finally { await pack.close() }
    await writeIndex(join(dir, 'assets.json'), pack.index)
    const reader = new PackReader(join(dir, 'assets.pack'), join(dir, 'assets.json'))
    const manifest = JSON.parse((await reader.read('__artemis/manifest.json'))!.toString())
    expect(manifest.files.map((e: {path:string}) => e.path)).toEqual(['Game.pfs', 'evil.js'])
    expect((await reader.read('__artemis/native/1.bin'))!.toString()).toBe('untrusted')
    expect(await reader.read('__artemis/evil.js')).toBeNull()
    expect((await reader.read('__artemis/host.js'))!.toString()).toBe('// trusted')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
