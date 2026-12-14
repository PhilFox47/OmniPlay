import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

/** This server's version, from its package.json. */
export const VERSION = ((): string => {
  try {
    return JSON.parse(readFileSync(join(here, '..', '..', 'package.json'), 'utf-8')).version
  } catch {
    return '0.0.0'
  }
})()

/** The fork's own version. Container builds stamp the immutable version file, not shared user data. */
export const OMNIPLAY_BUILD: { version: string; revision: string | null } = JSON.parse(
  readFileSync(join(here, '..', '..', 'omniplay-version.json'), 'utf-8'),
)

/** What OmniPlay calls itself to renplay.org hosts. */
export const USER_AGENT = `OmniPlay/${VERSION} (+https://github.com/PhilFox47/OmniPlay)`
