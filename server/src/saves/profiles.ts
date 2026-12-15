import { randomBytes } from 'node:crypto'
import type { Db, GameRow } from '../db.js'
import type { Config } from '../config.js'
import { isRenpy } from '../shared/family.js'
import { HttpError } from '../util/paths.js'

/** A separate install must never silently fall back to the legacy shared save folder. */
export function usesSaveProfile(cfg: Config, game: GameRow): boolean {
  return isRenpy(game) && !!game.engine && (!!game.separate_installation || !!cfg.saveIsolationPreview)
}

export interface SaveProfile {
  id: string
  user_id: number
  user_created_at: string
  installation_id: string
  game_id: string
  domain: 'python2' | 'python3'
  created_at: string
}

/**
 * Resolves the active Ren'Py profile using server-owned identities, never a client-provided path.
 * Unknown engines have no profile. The logical save directory is not part of this identity.
 * Registry records survive removal of a game or account, for deliberate recovery later.
 */
export function resolveSaveProfile(db: Db, user: number, gameId: string): SaveProfile {
  const account = db.raw.prepare('SELECT created_at FROM users WHERE id = ? AND disabled = 0').get(user) as { created_at: string } | undefined
  if (!account) throw new HttpError(404, 'User not found')
  const game = db.getGame(gameId)
  if (!game) throw new HttpError(404, 'Game not found')
  if (!isRenpy(game)) throw new HttpError(409, 'This engine does not use Ren’Py save profiles')
  const domain = /^7\./.test(game.engine) ? 'python2' : /^8\./.test(game.engine) ? 'python3' : null
  if (!domain) throw new HttpError(409, 'The runtime of this game is not known')
  const installation = game.installation_id
  if (!installation || !/^[a-f0-9]{32}$/.test(installation)) throw new HttpError(409, 'The installation identity is missing')
  db.raw.prepare('INSERT INTO save_profiles (id, user_id, user_created_at, installation_id, game_id, domain, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, user_created_at, installation_id, domain) DO NOTHING')
    .run(randomBytes(16).toString('hex'), user, account.created_at, installation, game.id, domain, new Date().toISOString())
  const profile = db.raw.prepare('SELECT * FROM save_profiles WHERE user_id = ? AND user_created_at = ? AND installation_id = ? AND domain = ?')
    .get(user, account.created_at, installation, domain) as SaveProfile | undefined
  if (!profile || !/^[a-f0-9]{32}$/.test(profile.id)) throw new HttpError(409, 'The save profile identity is invalid')
  return profile
}
