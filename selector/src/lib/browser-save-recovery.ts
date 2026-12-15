/** Read only the old Ren'Py mirror. Never replay a legacy write or deletion automatically. */
interface LocalEntry {
  userId: number
  game?: string
  profile?: string
  path: string
  data: Uint8Array | ArrayBuffer | null
  mtime: number
  synced?: number
}
interface RecoveryEntry {
  game?: string
  path: string
  mtime: number
  deleted: boolean
  data: string | null
}
const LIMIT = 128 << 20

async function entries(): Promise<LocalEntry[]> {
  // Avoid creating a mirror on devices which never played a Ren'Py game.
  if (indexedDB.databases && !(await indexedDB.databases()).some(db => db.name === 'renplay')) return []
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('renplay', 1)
    open.onupgradeneeded = () => open.transaction?.abort()
    open.onerror = () => { if (open.error?.name === 'AbortError') resolve([]); else reject(open.error) }
    open.onsuccess = () => {
      const db = open.result
      if (!db.objectStoreNames.contains('files')) { db.close(); resolve([]); return }
      const tx = db.transaction('files', 'readonly'), read = tx.objectStore('files').getAll()
      tx.oncomplete = () => { db.close(); resolve(read.result as LocalEntry[]) }
      tx.onabort = tx.onerror = () => { db.close(); reject(tx.error) }
    }
  })
}
function encode(data: Uint8Array): string {
  let binary = ''
  for (let start = 0; start < data.length; start += 8192) binary += String.fromCharCode(...data.subarray(start, start + 8192))
  return btoa(binary)
}
function ownFolder(path: string, dir: string): string | null {
  if (!path.startsWith(dir + '/')) return null
  const name = path.slice(dir.length + 1)
  return name === 'persistent' || name.endsWith('.save') && !name.includes('/') && !name.includes('\\') ? name : null
}
export async function exportLegacyBrowserSaves(user: number, dir: string): Promise<{ blob: Blob; count: number }> {
  let total = 0
  const result: RecoveryEntry[] = []
  for (const entry of await entries()) {
    if (entry.userId !== user || entry.profile !== undefined || entry.synced || typeof entry.path !== 'string' || !ownFolder(entry.path, dir)) continue
    const bytes = entry.data === null ? null : entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data)
    total += bytes?.length ?? 0
    if (total > LIMIT) throw new Error('Too many local saves to export together. The original copies are still on this device.')
    result.push({ game: entry.game, path: entry.path, mtime: entry.mtime, deleted: bytes === null, data: bytes ? encode(bytes) : null })
  }
  return { blob: new Blob([JSON.stringify({ format: 'omniplay-browser-saves-v1', folder: dir, entries: result })], { type: 'application/json' }), count: result.length }
}
/** A person chooses the destination profile explicitly. Tombstones are never reapplied. */
export async function recoveryFiles(file: File, dir: string): Promise<File[]> {
  if (file.size > LIMIT * 2) throw new Error('Browser recovery file is too large')
  const raw = JSON.parse(await file.text()) as { format?: string; folder?: string; entries?: RecoveryEntry[] }
  if (raw.format !== 'omniplay-browser-saves-v1' || raw.folder !== dir || !Array.isArray(raw.entries) || raw.entries.length > 2048) throw new Error('Choose a browser recovery file for this save folder')
  let total = 0
  const out: File[] = []
  for (const entry of raw.entries) {
    if (!entry || typeof entry.path !== 'string') throw new Error('Invalid browser recovery file')
    const name = ownFolder(entry.path, dir)
    if (!name) throw new Error('Invalid browser recovery path')
    if (entry.deleted) continue
    if (typeof entry.data !== 'string') throw new Error('Invalid browser recovery data')
    const binary = atob(entry.data)
    total += binary.length
    if (binary.length > (64 << 20) || total > LIMIT) throw new Error('Browser recovery file is too large')
    out.push(new File([Uint8Array.from(binary, c => c.charCodeAt(0))], name, { lastModified: entry.mtime }))
  }
  return out
}
