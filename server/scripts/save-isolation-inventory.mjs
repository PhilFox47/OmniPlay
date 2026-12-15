// Read-only preflight for the save-isolation migration. Run against a stopped, copied library.
import { copyFileSync, lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const folderKey = (name) => name.normalize('NFC').toLowerCase()
const shared = new Set(['tokens', 'persistent'])

function stat(path) {
  try { return lstatSync(path) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function entries(path) {
  const info = stat(path)
  if (!info) return []
  if (!info.isDirectory()) throw new Error(`Not a regular directory: ${path}`)
  return readdirSync(path).sort()
}

function countTree(path) {
  const info = stat(path)
  if (!info) return { files: 0, bytes: 0, skipped: 0 }
  if (info.isFile()) return { files: 1, bytes: info.size, skipped: 0 }
  if (!info.isDirectory()) return { files: 0, bytes: 0, skipped: 1 }
  const total = { files: 0, bytes: 0, skipped: 0 }
  for (const name of entries(path)) {
    const child = countTree(join(path, name))
    for (const key of Object.keys(total)) total[key] += child[key]
  }
  return total
}

// SQLite can create sidecar files even for read-only readers of WAL databases.
// Open a private temporary copy instead of opening the supplied database at all.
function databaseInventory(root) {
  const path = join(root, 'library.db')
  if (!stat(path)?.isFile()) throw new Error('Missing regular library.db file')
  const wal = stat(`${path}-wal`)
  if (wal && (!wal.isFile() || wal.size)) throw new Error('Database has a WAL. Stop the server and make a clean copy first.')
  const journal = stat(`${path}-journal`)
  if (journal && (!journal.isFile() || journal.size)) throw new Error('Database has a rollback journal. Make a clean copy first.')
  const temp = mkdtempSync(join(tmpdir(), 'omniplay-inventory-'))
  try {
    const copy = join(temp, 'library.db')
    copyFileSync(path, copy)
    const db = new DatabaseSync(copy, { readOnly: true })
    try {
      return {
        users: db.prepare('SELECT id FROM users ORDER BY id').all(),
        games: db.prepare('SELECT id, created_at, family, engine, save_dir FROM games ORDER BY id').all(),
        notes: db.prepare("SELECT user_id, save_dir, COUNT(*) AS notes, SUM(CASE WHEN pinned_at != '' THEN 1 ELSE 0 END) AS pins FROM save_meta GROUP BY user_id, save_dir").all(),
        parked: db.prepare('SELECT user_id, save_dir, COUNT(*) AS parked FROM save_meta_parked GROUP BY user_id, save_dir').all(),
      }
    } finally { db.close() }
  } finally { rmSync(temp, { recursive: true, force: true }) }
}

/** No assignment is inferred from the current engine, even with one matching installation. */
export function inventory(dataDir, backupDir) {
  const root = resolve(dataDir)
  if (!stat(root)?.isDirectory()) throw new Error('Data directory must be a regular directory')
  const { users, games, notes, parked } = databaseInventory(root)
  const owners = new Set(users.map((u) => String(u.id)))
  const userRoot = join(root, 'users')
  const diskUsers = entries(userRoot)
  const accountIds = [...new Set([...owners, ...diskUsers, ...notes.map((n) => String(n.user_id)), ...parked.map((n) => String(n.user_id))])].sort()
  const byFolder = new Map()
  for (const game of games) {
    if (!game.save_dir) continue
    const key = folderKey(game.save_dir)
    const candidates = byFolder.get(key) ?? []
    candidates.push(game.id)
    byFolder.set(key, candidates)
  }
  const accounts = accountIds.map((id) => {
    const home = join(userRoot, id)
    const saveRoot = join(home, 'saves'), historyRoot = join(home, 'save-history')
    // Never descend through links, even at the account or save-root level.
    if (stat(home) && !stat(home).isDirectory()) return { id, known: owners.has(id), skipped: true, folders: [] }
    const names = new Set([...entries(saveRoot), ...entries(historyRoot), ...notes.filter((n) => String(n.user_id) === id).map((n) => n.save_dir), ...parked.filter((n) => String(n.user_id) === id).map((n) => n.save_dir)])
    // Include empty installations in the inventory through the games list, not fabricated disk folders.
    const folders = [...names].sort().map((name) => {
      const valid = name.length > 0 && name.length <= 200 && name !== '.' && name !== '..' && !/[\/\\\0]/.test(name)
      const key = folderKey(name)
      const candidates = byFolder.get(key) ?? []
      const aliases = [...names].filter((other) => other !== name && folderKey(other) === key)
      const note = notes.find((n) => String(n.user_id) === id && n.save_dir === name)
      const waiting = parked.find((n) => String(n.user_id) === id && n.save_dir === name)
      const status = !valid ? 'invalid-name' : shared.has(key) ? 'shared' : !owners.has(id) ? 'unknown-account' : aliases.length || candidates.length > 1 ? 'ambiguous' : candidates.length ? 'candidate' : 'unclaimed'
      return { name, status, candidates, aliases, runtimeOrigin: 'unknown', current: valid ? countTree(join(saveRoot, name)) : null, history: valid ? countTree(join(historyRoot, name)) : null, notes: note?.notes ?? 0, pins: note?.pins ?? 0, parked: waiting?.parked ?? 0 }
    })
    return { id, known: owners.has(id), folders }
  })
  const configured = backupDir ?? process.env.RENPLAY_BACKUP_DIR ?? ''
  const external = configured && configured.toLowerCase() !== 'off'
  const backupRoot = external ? resolve(configured) : join(root, 'backups', 'saves')
  const backupParent = external ? null : stat(join(root, 'backups'))
  const backupInventory = backupParent && !backupParent.isDirectory() ? { files: 0, bytes: 0, skipped: 1 } : countTree(backupRoot)
  return {
    format: 1,
    migrationReady: false,
    games,
    accounts,
    backups: { dailyEnabled: configured.toLowerCase() !== 'off', inventory: backupInventory },
    removedSaves: countTree(join(root, 'deleted-saves')),
    offlineQueues: 'not inspected; browser-local data must be inventoried separately',
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length < 3 || process.argv.length > 4) {
    console.error('Usage: node server/scripts/save-isolation-inventory.mjs <stopped-data-copy> [backup-directory]')
    process.exitCode = 1
  } else {
    try { console.log(JSON.stringify(inventory(process.argv[2], process.argv[3]), null, 2)) }
    catch (error) { console.error(error.message); process.exitCode = 1 }
  }
}
