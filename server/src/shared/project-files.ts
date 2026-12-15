/** Personal project files are data, never code or streamed game assets. */
export interface ProjectFilesPolicy {
  version: 1
  characters: boolean
  firstrun: boolean
  rootFiles: string[]
  repeatedI: boolean
}

export type ProjectFileChange = { path: string; kind: 'deleted' } | { path: string; kind: 'file'; data: string }

export interface ProjectFilesSnapshot {
  format: 1
  baseBuild: string
  policyVersion: 1
  revision: number
  changes: ProjectFileChange[]
}

export const PROJECT_FILES_LIMITS = { files: 128, fileBytes: 256 * 1024, totalBytes: 1024 * 1024 } as const

/** Root data paths must be explicit, portable names. No extension is also valid. */
function rootDataName(name: string): boolean {
  if (!/^[A-Za-z0-9][A-Za-z0-9 _!().-]{0,119}$/.test(name) || /[ .]$/.test(name) || name.includes('..')) return false
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) return false
  if (/^(?:log|traceback|errors|game|main|renpy|progressive_download|web-presplash-default)(?:\.|$)/i.test(name)) return false
  return !name.includes('.') || /\.(?:txt|png|chr)$/i.test(name)
}

/** A recipe can explicitly select additional small, safe data files. */
export function storyFilesPolicy(extra: readonly string[] = []): ProjectFilesPolicy {
  const rootFiles = ['hxppy thxughts.png', 'CAN YOU HEAR ME.txt', 'have a nice weekend!']
  for (const name of extra) {
    if (typeof name !== 'string' || !rootDataName(name)) throw new Error('Invalid personal project file policy')
    if (!rootFiles.some(file => file.toLowerCase() === name.toLowerCase())) rootFiles.push(name)
  }
  if (rootFiles.length > 32) throw new Error('Too many personal project file paths')
  return { version: 1, characters: true, firstrun: true, rootFiles: rootFiles.sort(), repeatedI: true }
}

/** No path rewriting: alternative spellings and separators must not reach the overlay. */
export function projectPathAllowed(path: unknown, policy: ProjectFilesPolicy): path is string {
  if (typeof path !== 'string' || path.length > 128) return false
  if (policy.characters && /^characters\/[A-Za-z0-9_-]{1,100}\.chr$/.test(path)) return true
  if (policy.firstrun && path === 'game/firstrun') return true
  return rootDataName(path) && (policy.rootFiles.includes(path) || policy.repeatedI && /^i{4,116}\.txt$/.test(path))
}

/** Recipe opt-in is explicit. DDLC has the built-in story-file policy. */
export function projectPolicyFor(identity: { title?: string; saveDir?: string; recipeId?: string }, configured?: true | string[]): ProjectFilesPolicy | null {
  const ddlc = /^doki doki literature club\b/i.test(identity.title ?? '') || /^ddlc(?:[-_ ]|$)/i.test(identity.saveDir ?? '') || /^(?:ddlc|doki-doki-literature-club)(?:-|$)/i.test(identity.recipeId ?? '')
  if (configured !== true && !Array.isArray(configured) && !ddlc) return null
  return storyFilesPolicy(Array.isArray(configured) ? configured : [])
}

export interface ProjectFilesConfig {
  baseBuild: string
  policy: ProjectFilesPolicy
}

export interface ProjectFilesBoot {
  snapshot: ProjectFilesSnapshot
  pending: { id: string; changes: ProjectFileChange[] } | null
  lastCommit: string | null
}

export interface ProjectFilesPrepare {
  baseBuild: string
  id: string
  expectedRevision: number
  changes: ProjectFileChange[]
}

export interface PersonalFile {
  path: string
  original: string | null
  data: string | null
}
export type PersonalFileEdit =
  | { kind: 'write'; path: string; data: string }
  | { kind: 'delete' | 'restore'; path: string }
  | { kind: 'rename'; path: string; to: string }

export interface PersonalFilesView {
  policy: ProjectFilesPolicy
  revision: number
  files: PersonalFile[]
}
export interface ProjectRecoveryEntry {
  kind: 'history' | 'conflicts'
  id: string
  revision: number
  baseBuild: string
  changes: number
}
export interface PersonalFilesResponse {
  available: boolean
  profile?: string
  baseBuild?: string
  previousBase?: string
  revision?: number
  active?: boolean
  pending?: boolean
  needsProfile?: boolean
  view?: PersonalFilesView
  recovery?: ProjectRecoveryEntry[]
}
