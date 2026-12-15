import { inflateSync } from 'node:zlib'
import { isZip, readZipEntries, type ZipLimits } from '../util/zip.js'

/** The most a single save file may hold. */
export const SAVE_FILE_BYTES = 64 << 20
/** How many entries a zip of saves may hold. */
export const SAVE_ZIP_FILES = 2048
/** A zip of save folders, imported or copied between people. */
export const SAVES_ZIP: ZipLimits = { files: SAVE_ZIP_FILES, fileBytes: SAVE_FILE_BYTES, totalBytes: 128 << 20 }
/** A Ren'Py save file is a small zip. */
const SAVE_FILE: ZipLimits = { ...SAVES_ZIP, totalBytes: SAVE_FILE_BYTES }

export interface SaveFormatInspection {
  /** A binary PROTO header, not a proof of a valid pickle or a compatible game. */
  protocol: number | null
  renpyVersion: string | null
  compatibility: 'incompatible' | 'unknown'
}

function protocolOf(data: Buffer | undefined): number | null {
  return data && data.length >= 3 && data[0] === 0x80 && data[1]! >= 2 ? data[1]! : null
}

/**
 * Inspect only the protocol header of the save log or persistent payload.
 * Ren'Py persistent files may have signatures after the zlib stream. Never unpickle
 * a game save on the server. Missing, damaged or older headers prove no compatibility.
 */
export async function inspectSaveFormat(data: Buffer, kind: 'slot' | 'persistent', domain: 'python2' | 'python3'): Promise<SaveFormatInspection> {
  let protocol: number | null = null, renpyVersion: string | null = null
  if (data.length <= SAVE_FILE_BYTES) {
    try {
      if (kind === 'slot' && isZip(data)) {
        const entries = await readZipEntries(data, (n) => n === 'log' || n === 'renpy_version', SAVE_FILE)
        protocol = protocolOf(entries.get('log'))
        const version = entries.get('renpy_version')?.toString('utf-8').trim()
        if (version && /^\d+(?:\.\d+){1,5}$/.test(version)) renpyVersion = version
      } else if (kind === 'persistent') {
        // Old plain pickles are also possible. Only inflate bounded zlib data.
        protocol = protocolOf(data) ?? protocolOf(inflateSync(data, { maxOutputLength: SAVE_FILE_BYTES }))
      }
    } catch { /* Invalid or unsupported data remains unknown, never silently compatible. */ }
  }
  return { protocol, renpyVersion, compatibility: domain === 'python2' && protocol !== null && protocol > 2 ? 'incompatible' : 'unknown' }
}

export interface SaveMeta {
  /** Name given by the player (extra_info). */
  name: string
  /** Seconds since epoch when the save was created (_ctime). */
  ctime?: number
  renpyVersion?: string
  gameVersion?: string
  runtime?: number
  hasScreenshot: boolean
  json: Record<string, unknown>
}

/** True when `data` looks like a Ren'Py save (a zip containing a pickled `log`). */
export async function isRenpySave(data: Buffer): Promise<boolean> {
  if (!isZip(data)) return false
  try {
    const names = new Set<string>()
    await readZipEntries(data, (n) => {
      names.add(n)
      return false
    }, SAVE_FILE)
    return names.has('log')
  } catch {
    return false
  }
}

export async function readSaveMeta(data: Buffer): Promise<SaveMeta | null> {
  if (!isZip(data)) return null
  try {
    const names: string[] = []
    const entries = await readZipEntries(data, (n) => {
      names.push(n)
      return n === 'json' || n === 'extra_info' || n === 'renpy_version'
    }, SAVE_FILE)
    if (!names.includes('log')) return null
    let json: Record<string, unknown> = {}
    try {
      json = JSON.parse(entries.get('json')?.toString('utf-8') || '{}')
    } catch {}
    const name = (typeof json['_save_name'] === 'string' ? json['_save_name'] : entries.get('extra_info')?.toString('utf-8')) || ''
    return {
      name,
      ctime: typeof json['_ctime'] === 'number' ? json['_ctime'] : undefined,
      renpyVersion:
        (typeof json['_renpy_version'] === 'object' && Array.isArray(json['_renpy_version'])
          ? (json['_renpy_version'] as number[]).join('.')
          : undefined) ?? entries.get('renpy_version')?.toString('utf-8'),
      gameVersion: typeof json['_version'] === 'string' ? json['_version'] : undefined,
      runtime: typeof json['_game_runtime'] === 'number' ? json['_game_runtime'] : undefined,
      hasScreenshot: names.includes('screenshot.png'),
      json,
    }
  } catch {
    return null
  }
}

export async function readSaveScreenshot(data: Buffer): Promise<Buffer | null> {
  try {
    const e = await readZipEntries(data, (n) => n === 'screenshot.png', SAVE_FILE)
    return e.get('screenshot.png') ?? null
  } catch {
    return null
  }
}
