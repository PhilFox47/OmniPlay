import { randomBytes } from 'node:crypto'
import type { Db, GameRow } from '../db.js'
import type { Config } from '../config.js'
import { isRenpy } from '../shared/family.js'
import { HttpError } from '../util/paths.js'

/** A separate install must never silently fall back to the legacy shared save folder. */
export function usesSaveProfile(cfg: Config, game: GameRow, db: Db, user: number): boolean {
  if (!isRenpy(game) || !game.engine || !/^[78]\./.test(game.engine)) return false
  if (game.separate_installation || game.isolated_saves || cfg.saveIsolationPreview) return true
  const account = db.raw.prepare('SELECT created_at FROM users WHERE id = ? AND disabled = 0').get(user) as { created_at: string } | undefined
  return !!account && !!game.installation_id && db.getSetting(activationKey(user, account.created_at, game.installation_id), false)
}

function activationKey(user: number, createdAt: string, installation: string): string {
  return 'omniplay:save-isolation:' + user + ':' + createdAt + ':' + installation
}

export function profileActivationRecorded(db: Db, profile: SaveProfile): boolean {
  return db.getSetting(activationKey(profile.user_id, profile.user_created_at, profile.installation_id), false)
}

export function activateSaveProfiles(db: Db, profile: SaveProfile): void {
  db.setSetting(activationKey(profile.user_id, profile.user_created_at, profile.installation_id), true)
}

export function profilesFor(db: Db, user: number, game: GameRow): SaveProfile[] {
  return db.raw.prepare('SELECT p.* FROM save_profiles p JOIN users u ON u.id = p.user_id AND u.created_at = p.user_created_at WHERE u.disabled = 0 AND p.user_id = ? AND p.installation_id = ? ORDER BY p.domain')
    .all(user, game.installation_id ?? '') as unknown as SaveProfile[]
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
export function resolveSaveProfile(db: Db, user: number, gameId: string, requestedDomain?: SaveProfile['domain']): SaveProfile {
  const account = db.raw.prepare('SELECT created_at FROM users WHERE id = ? AND disabled = 0').get(user) as { created_at: string } | undefined
  if (!account) throw new HttpError(404, 'User not found')
  const game = db.getGame(gameId)
  if (!game) throw new HttpError(404, 'Game not found')
  if (!isRenpy(game)) throw new HttpError(409, 'This engine does not use Ren’Py save profiles')
  const domain = requestedDomain ?? (/^7\./.test(game.engine) ? 'python2' : /^8\./.test(game.engine) ? 'python3' : null)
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
