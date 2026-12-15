import { parseJson, type Db, type GameSource } from '../db.js'
import { cleanRelPath, HttpError } from '../util/paths.js'
import type { ConversionRequest, ConversionSource } from '../shared/conversions.js'

export function conversionRequest(raw: unknown): ConversionRequest | undefined {
  if (raw === undefined) return undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, 'Invalid mod installation')
  const value = raw as Record<string, unknown>
  if (value.kind !== 'ddlc' || !['auto', 'overlay', 'assets'].includes(String(value.strategy))) throw new HttpError(400, 'Choose a supported mod installation method')
  if (value.title !== undefined && (typeof value.title !== 'string' || value.title.length > 200)) throw new HttpError(400, 'Invalid mod title')
  return { kind: 'ddlc', baseArchive: cleanRelPath(value.baseArchive), strategy: value.strategy as ConversionRequest['strategy'], ...(typeof value.title === 'string' && value.title.trim() ? { title: value.title.trim() } : {}) }
}

export function conversionOf(source: string): ConversionSource | undefined {
  return parseJson<GameSource>(source, {}).conversion
}

/** Retain both sources while any conversion is present, including uninstalled
 * library entries. Queued and paused imports must retain their sources too. */
export function archiveNeeded(db: Db, path: string): boolean {
  if (db.allGames().some(g => {
    const source = parseJson<GameSource>(g.source, {})
    return !!source.conversion && (source.archive === path || source.conversion.baseArchive === path)
  })) return true
  return db.waitingJobs().some(j => {
    if (j.type !== 'import') return false
    const p = parseJson<{ source?: {path?: string}; conversion?: ConversionRequest }>(j.params, {})
    return !!p.conversion && (p.source?.path === path || p.conversion.baseArchive === path)
  })
}

export function assertArchiveRemovable(db: Db, path: string): void {
  if (archiveNeeded(db, path)) throw new HttpError(409, 'This archive is needed by a mod installation. Remove the dependent library entries first')
}
