import type { Db } from '../db.js'
import type { GameMetadata } from '../shared/api.js'
import { HttpError } from '../util/paths.js'

/** Separate setting per game so older Renplay versions can open the same database. */
export function gameMetadata(db: Db, id: string): GameMetadata {
  return db.getSetting<GameMetadata>('omniplay:metadata:' + id, {})
}

/** null restores the automatic value. An empty description intentionally hides it. */
export function editMetadata(db: Db, id: string, body: unknown): void {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Expected game metadata')
  const fields = Object.entries(body)
  if (!fields.length || fields.some(([key]) => key !== 'title' && key !== 'summary')) throw new HttpError(400, 'Choose a title or description to edit')
  const next = { ...gameMetadata(db, id) }
  for (const [key, value] of fields) {
    const field = key as keyof GameMetadata
    if (value === null) { delete next[field]; continue }
    if (typeof value !== 'string') throw new HttpError(400, 'Game metadata must be text or null')
    const trimmed = value.trim()
    if (field === 'title' && (!trimmed || trimmed.length > 200)) throw new HttpError(400, 'Title must have 1 to 200 characters')
    if (field === 'summary' && trimmed.length > 12000) throw new HttpError(400, 'Description must have at most 12000 characters')
    next[field] = trimmed
  }
  if (Object.keys(next).length) db.setSetting('omniplay:metadata:' + id, next)
  else db.raw.prepare('DELETE FROM settings WHERE key = ?').run('omniplay:metadata:' + id)
}
