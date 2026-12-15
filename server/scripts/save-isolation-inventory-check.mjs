import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { inventory } from './save-isolation-inventory.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'omniplay-inventory-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const db = new DatabaseSync(join(root, 'library.db'))
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY);
    CREATE TABLE games (id TEXT, created_at TEXT, family TEXT, engine TEXT, save_dir TEXT);
    CREATE TABLE save_meta (user_id INTEGER, save_dir TEXT, pinned_at TEXT);
    CREATE TABLE save_meta_parked (user_id INTEGER, save_dir TEXT);
    INSERT INTO users VALUES (1), (2);
    INSERT INTO games VALUES ('a','2026-01-01','renpy','7.8.7','Shared'), ('b','2026-01-02','renpy','8.5.3','shared'), ('c','2026-01-03','renpy','8.5.3','Unique');
    INSERT INTO save_meta VALUES (1,'Shared','yes'),(1,'NotesOnly','');
    INSERT INTO save_meta_parked VALUES (1,'HistoryOnly');`)
  db.close()
  const file = (name, data = 'abc') => {
    const path = join(root, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data)
  }
  return { root, file }
}

test('inventory preserves ambiguous and unknown origins, notes, history, shared and orphaned data', (t) => {
  const { root, file } = fixture(t)
  file('users/1/saves/Shared/1-1.save')
  file('users/1/saves/Unique/persistent')
  file('users/1/saves/tokens/security_keys.txt', 'secret')
  file('users/1/save-history/HistoryOnly/slot/old')
  file('users/2/saves/Shared/1-1.save', 'different')
  file('users/9/saves/Unknown/persistent')
  file('deleted-saves/old/data')
  file('backups/saves/old.zip')
  const original = readFileSync(join(root, 'library.db'))
  const rootEntries = readdirSync(root)
  const out = inventory(root, 'off')
  const by = (id, name) => out.accounts.find((a) => a.id === id).folders.find((f) => f.name === name)
  assert.equal(out.migrationReady, false)
  assert.deepEqual(by('1', 'Shared').candidates, ['a', 'b'])
  assert.equal(by('1', 'Shared').status, 'ambiguous')
  assert.equal(by('1', 'Shared').pins, 1)
  assert.equal(by('1', 'Unique').runtimeOrigin, 'unknown')
  assert.equal(by('1', 'Unique').status, 'candidate')
  assert.equal(by('1', 'tokens').status, 'shared')
  assert.equal(by('1', 'HistoryOnly').history.files, 1)
  assert.equal(by('1', 'HistoryOnly').parked, 1)
  assert.equal(by('1', 'NotesOnly').notes, 1)
  assert.equal(by('2', 'Shared').current.bytes, 9)
  assert.equal(by('9', 'Unknown').status, 'unknown-account')
  assert.equal(out.removedSaves.files, 1)
  assert.equal(out.backups.inventory.files, 1)
  assert.equal(out.backups.dailyEnabled, false)
  assert.ok(!JSON.stringify(out).includes('secret'))
  assert.deepEqual(readFileSync(join(root, 'library.db')), original)
  assert.deepEqual(readdirSync(root), rootEntries)
  assert.deepEqual(inventory(root, 'off'), out)
})

test('refuses uncheckpointed databases rather than inspecting stale metadata', (t) => {
  const { root, file } = fixture(t)
  file('library.db-wal')
  assert.throws(() => inventory(root), /WAL/)
})

test('does not follow save symlinks and reports case-colliding folders', (t) => {
  const { root, file } = fixture(t)
  file('users/1/saves/Unique/normal')
  file('users/1/saves/unique/other')
  symlinkSync(join(root, 'library.db'), join(root, 'users/1/saves/Unique/link'))
  const out = inventory(root, 'off')
  const folder = out.accounts[0].folders.find((f) => f.name === 'Unique')
  assert.equal(folder.status, 'ambiguous')
  assert.deepEqual(folder.aliases, ['unique'])
  assert.deepEqual(folder.current, { files: 1, bytes: 3, skipped: 1 })
})

test('does not traverse a linked default backup parent or a linked account', (t) => {
  const { root, file } = fixture(t)
  file('elsewhere/saves/data')
  mkdirSync(join(root, 'users'))
  symlinkSync(join(root, 'elsewhere'), join(root, 'users/1'), 'dir')
  symlinkSync(join(root, 'elsewhere'), join(root, 'backups'), 'dir')
  const out = inventory(root, 'off')
  assert.equal(out.accounts[0].skipped, true)
  assert.deepEqual(out.backups.inventory, { files: 0, bytes: 0, skipped: 1 })
})
