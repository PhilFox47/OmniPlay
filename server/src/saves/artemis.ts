import { ARTEMIS_STORAGE_LIMIT } from '../shared/html.js'
import { HttpError } from '../util/paths.js'

export interface ArtemisSnapshot {
  format: 1
  files: [string, string][]
}

/** Names are inert keys in this JSON file, not server paths. Refuse malformed
 * or oversized data rather than silently treating a damaged save as empty. */
export function parseArtemisSnapshot(data: Buffer): ArtemisSnapshot {
  if (data.length > ARTEMIS_STORAGE_LIMIT) throw new HttpError(413, 'Artemis save directory exceeds the 32 MiB snapshot limit')
  let value: ArtemisSnapshot
  try { value = JSON.parse(data.toString('utf8')) } catch { throw new HttpError(400, 'Invalid Artemis save snapshot') }
  if (!value || value.format !== 1 || !Array.isArray(value.files) || value.files.length > 4096) throw new HttpError(400, 'Invalid Artemis save snapshot')
  const seen = new Set<string>()
  for (const pair of value.files) {
    if (!Array.isArray(pair) || pair.length !== 2) throw new HttpError(400, 'Invalid Artemis save record')
    const [name, encoded] = pair
    if (typeof name !== 'string' || !name.length || name.length > 1024 || /[\x00-\x1f]/.test(name) || seen.has(name)
      || typeof encoded !== 'string' || encoded.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(encoded)
      || Buffer.from(encoded, 'base64').toString('base64') !== encoded) throw new HttpError(400, 'Invalid Artemis save record')
    seen.add(name)
  }
  return value
}
