import { test } from 'node:test'
import assert from 'node:assert/strict'
import { artemisRevision, enableOmniPlay3067Trial, initializeArtemisVariables, ARTEMIS_3083_X64_EXECUTABLE_SHA256 } from '../dist/engines/artemis/revision.js'
import { MemoryStore } from '../dist/platform/store.js'
import { trial3067Hash } from './rev3067.mjs'
test('3067 is gated by exact identity and explicit laboratory opt-in; verified boot data stays distinct', () => {
  const old = artemisRevision(ARTEMIS_3083_X64_EXECUTABLE_SHA256)
  assert.throws(() => artemisRevision(trial3067Hash), /Unsupported/)
  try {
    enableOmniPlay3067Trial(true)
    const p = artemisRevision(trial3067Hash)
    assert.equal(p.executableSha256, trial3067Hash)
    assert.equal(p.engineVersion, 3067)
    assert.equal(p.saveDataVersion, 1003)
    const values = new Map()
    initializeArtemisVariables({ write: (k,v) => values.set(k,v), delete: k => values.delete(k) }, trial3067Hash)
    assert.equal(values.get('s.engineversion'), '3067')
    assert.equal(values.get('s.minimumsupportversion'), '1103')
    assert.equal(values.get('s.savedataversion'), '1003')
    assert.equal(values.get('s.llp64'), '1')
    assert.equal(values.get('s.builddate'), 'Sun Jul 24 19:54:51 2022')
    assert.equal(artemisRevision(ARTEMIS_3083_X64_EXECUTABLE_SHA256), old)
    assert.throws(() => artemisRevision('f'.repeat(64)), /Unsupported/)
  } finally { enableOmniPlay3067Trial(false) }
  assert.throws(() => artemisRevision(trial3067Hash), /Unsupported/)
})
test('trial storage does not persist to a new session', async () => {
  const first = new MemoryStore()
  await first.update(records => void records.set('save.dat', new Uint8Array([1])))
  assert.equal((await first.snapshot()).size, 1)
  first.close()
  const second = new MemoryStore()
  assert.equal((await second.snapshot()).size, 0)
  second.close()
})
