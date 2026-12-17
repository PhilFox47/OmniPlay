import { createHash } from 'node:crypto'
import { open, readFile, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { GameRow } from '../db.js'
import { writeFileAtomic } from '../util/fsx.js'
import { cleanRelPath, HttpError } from '../util/paths.js'

function gameHash(game: string) {
  return createHash('sha256').update(game).digest('hex')
}

/** Remove disposable packages on uninstall or account removal. */
export async function forgetLegacyCaches(dataDir: string, owner: { user: number } | { game: string }) {
  const dir = join(dataDir, 'legacy-cache')
  const files = await readdir(dir).catch(() => [])
  const suffix = 'game' in owner ? '-' + gameHash(owner.game) : ''
  const match = 'user' in owner ? (f: string) => f.startsWith(owner.user + '-') : (f: string) => f.endsWith(suffix)
  for (const name of files) if (match(name)) await unlink(join(dir, name)).catch(() => {})
}

// Opaque Python data, never executed or extracted here. One replaceable entry
// per account and game, outside the /g/ tree and the save and backup folders.
export function legacyCache(dataDir: string, user: { id: number; created_at: string }, game: GameRow, profile?: string) {
  const identity = JSON.stringify([user.id, user.created_at, game.id])
  const file = join(dataDir, 'legacy-cache', user.id + '-' + gameHash(game.id))
  const version = createHash('sha256').update(JSON.stringify([1, identity, game.installation_id, game.build, game.engine, profile])).digest('hex')
  const prefix = Buffer.from(version)
  return {
    version,
    async available() {
      const handle = await open(file, 'r').catch(() => null)
      if (!handle) return false
      try {
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(prefix.length))
        return bytesRead === prefix.length && prefix.equals(buffer)
      } catch { return false } finally { await handle.close() }
    },
    async read() {
      const data = await readFile(file).catch(() => null)
      if (!data || !prefix.equals(data.subarray(0, prefix.length))) return null
      const body = data.subarray(prefix.length + 32)
      return createHash('sha256').update(body).digest().equals(data.subarray(prefix.length, prefix.length + 32)) ? body : null
    },
    async write(body: Buffer) {
      validate(body)
      await writeFileAtomic(file, Buffer.concat([prefix, createHash('sha256').update(body).digest(), body]))
    },
  }
}

// A little-endian manifest length, JSON [path, size] pairs, then the raw bytes.
function validate(body: Buffer) {
  const bad = new HttpError(400, 'Invalid legacy cache')
  if (!Buffer.isBuffer(body) || body.length < 5) throw bad
  const offset = 4 + body.readUInt32LE(0)
  if (offset > 1048580 || offset >= body.length) throw bad
  let files: unknown
  try { files = JSON.parse(body.toString('utf8', 4, offset)) } catch { throw bad }
  if (!Array.isArray(files) || !files.length || files.length > 16384) throw bad
  let size = 0
  const seen = new Set<string>()
  for (const entry of files) {
    if (!Array.isArray(entry) || entry.length !== 2) throw bad
    const [path, length] = entry
    if (typeof path !== 'string' || seen.has(path) || !path.startsWith('/game/') || cleanRelPath(path.slice(6)) !== path.slice(6)) throw bad
    if (!/^\/game\/cache\/(bytecode-27|pyanalysis|screens)\.rpyb$/.test(path) && !/\.rpyc$/i.test(path)) throw bad
    if (!Number.isSafeInteger(length) || length < 1 || length > 64 * 1024 * 1024) throw bad
    size += length
    seen.add(path)
  }
  if (size > 64 * 1024 * 1024 || size + offset !== body.length) throw bad
}
