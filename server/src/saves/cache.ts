import sharp from 'sharp'
import { rgbaToThumbHash } from 'thumbhash'
import { inspectSaveFormat, readSaveMeta, readSaveScreenshot, SAVE_FILE_BYTES } from './savefile.js'
import type { SaveStore } from './store.js'

/** Metadata cache shared with the library, keyed by store/dir/name/mtime/size. */
const metaCache = new Map<string, Awaited<ReturnType<typeof readSaveMeta>>>()

export async function cachedSaveMeta(store: SaveStore, dir: string, file: { name: string; mtimeMs: number; size: number }) {
  const key = `${store.root}/${dir}/${file.name}/${file.mtimeMs}/${file.size}`
  let meta = metaCache.get(key)
  if (meta === undefined) {
    meta = await readSaveMeta(await store.read(dir, file.name))
    metaCache.set(key, meta)
    if (metaCache.size > 5000) metaCache.delete(metaCache.keys().next().value!)
  }
  return meta
}

/** Scene hashes (thumbhash) of save pictures, keyed like the metadata. */
const hashCache = new Map<string, string | null>()

/**
 * A save picture as a thumbhash: a few dozen bytes that draw only a soft blur of its colours. Sent at
 * the Blurred level instead of the picture, the way art below Shown carries only its hash.
 */
export async function cachedSceneHash(store: SaveStore, dir: string, file: { name: string; mtimeMs: number; size: number }): Promise<string | null> {
  const key = `${store.root}/${dir}/${file.name}/${file.mtimeMs}/${file.size}`
  let hash = hashCache.get(key)
  if (hash === undefined) {
    hash = null
    try {
      const png = await readSaveScreenshot(await store.read(dir, file.name))
      if (png) {
        const { data, info } = await sharp(png).resize(100, 100, { fit: 'inside' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
        hash = Buffer.from(rgbaToThumbHash(info.width, info.height, data)).toString('base64')
      }
    } catch {}
    hashCache.set(key, hash)
    if (hashCache.size > 5000) hashCache.delete(hashCache.keys().next().value!)
  }
  return hash
}

const formatCache = new Map<string, 'incompatible' | 'unknown'>()
export async function cachedCompatibility(store: SaveStore, dir: string, file: { name: string; mtimeMs: number; size: number }, domain: 'python2' | 'python3') {
  const key = JSON.stringify([store.root, dir, file.name, file.mtimeMs, file.size, domain])
  let value = formatCache.get(key)
  if (!value) {
    const kind = file.name.endsWith('.save') ? 'slot' : file.name === 'persistent' || file.name === 'sync/persistent' || dir === 'persistent' ? 'persistent' : null
    value = kind && file.size <= SAVE_FILE_BYTES ? (await inspectSaveFormat(await store.read(dir, file.name), kind, domain)).compatibility : 'unknown'
    formatCache.set(key, value)
    if (formatCache.size > 5000) formatCache.delete(formatCache.keys().next().value!)
  }
  return value
}
