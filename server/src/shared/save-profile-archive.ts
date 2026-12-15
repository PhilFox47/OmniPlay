/** Profile archives are distinct from desktop save folders. Never guess a profile from a title. */
export type SaveDomain = 'python2' | 'python3'
export const profileArchiveFolder = (installation: string, domain: SaveDomain) => '.omniplay-profile-' + installation + '-' + domain
export const sharedArchiveFolder = (domain: SaveDomain) => '.omniplay-shared-' + domain
export function parseProfileArchiveFolder(folder: string): { installation?: string; domain: SaveDomain } | null {
  const match = /^\.omniplay-profile-([a-f0-9]{32})-(python2|python3)$/.exec(folder)
  if (match) return { installation: match[1]!, domain: match[2] as SaveDomain }
  const shared = /^\.omniplay-shared-(python2|python3)$/.exec(folder)
  return shared ? { domain: shared[1] as SaveDomain } : null
}
export const isProfileArchiveFolder = (folder: string) => /^\.omniplay-(profile|shared)-/.test(folder)
