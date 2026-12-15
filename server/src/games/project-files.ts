import type { GameRow } from '../db.js'
import { isRenpy } from '../shared/family.js'
import { projectPolicyFor, type ProjectFilesConfig } from '../shared/project-files.js'
import { sha1 } from '../util/fsx.js'
import type { Builds } from './builds.js'

/** Immutable per-build policy, with a safe default for already installed DDLC copies. */
export async function projectConfig(game: GameRow, builds: Builds | undefined): Promise<ProjectFilesConfig | null> {
  if (game.status !== 'installed' || !game.build || !isRenpy(game) || !/^[78]\./.test(game.engine)) return null
  const info = await builds?.info(game.id, game.build)
  const policy = info?.projectPolicy ?? projectPolicyFor({ title: game.title, saveDir: game.save_dir, recipeId: game.recipe_id })
  if (!policy) return null
  const base = info?.projectBase ?? game.build
  // Different mods or policy definitions must never silently share tombstones.
  return { policy, baseBuild: sha1(JSON.stringify([base, game.engine, info?.mods?.hash ?? '', policy])) }
}
