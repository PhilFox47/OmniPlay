// OmniPlay's host boundary: accepts local or HTTP-backed byte sources.
// The reference engine is injected by the host; no proprietary binaries are executed.
export async function inspectInstallation(entries, { ArtemisFiles, artemisRevision }) {
  const sources = new Map()
  for (const [raw, source] of entries) {
    const path = raw.replaceAll('\\', '/')
    if (!path || path.split('/').some(p => !p || p === '.' || p === '..' || /[:\x00-\x1f]/.test(p))) throw Error('Invalid installation path')
    if (path.split('/')[0].toLowerCase() === 'savedata') continue
    if (sources.has(path)) throw Error('Duplicate installation path: ' + path)
    if (!Number.isSafeInteger(source.size) || source.size < 0) throw Error('Invalid file size')
    sources.set(path, source)
  }
  const bases = [...sources.keys()].filter(p => !p.includes('/') && /\.pfs$/i.test(p))
  if (bases.length !== 1) throw Error('Select the game folder containing one base PFS archive')
  const base = bases[0]
  const exes = [...sources.keys()].filter(p => p.toLowerCase() === base.slice(0, -4).toLowerCase() + '.exe')
  if (exes.length !== 1) throw Error('Missing or ambiguous matching game executable')
  const exe = sources.get(exes[0])
  if (exe.size < 2 || exe.size > 16 * 1024 * 1024) throw Error('Unsupported executable size')
  const bytes = await exe.read(0, exe.size)
  if (bytes.length !== exe.size || bytes[0] !== 77 || bytes[1] !== 90) throw Error('Invalid executable')
  const executableSha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice().buffer)), b => b.toString(16).padStart(2, '0')).join('')
  const version = new TextDecoder('latin1').decode(bytes).match(/Artemis Engine Rev\.\s*(\d{3,8})\b/i)?.[1] ?? null
  let profile = null
  try { profile = artemisRevision(executableSha256) } catch { /* Unknown exact identities are not playable. */ }
  // Reject implausibly large index reads before the reference parser allocates.
  // PFS payloads remain range-backed; numbered packs may have gaps.
  for (const [path, source] of sources) {
    if (path !== base && !(path.startsWith(base + '.') && /^\d{3}$/.test(path.slice(base.length + 1)))) continue
    const h = await source.read(0, Math.min(11, source.size))
    if (h.length !== 11 || h[0] !== 112 || h[1] !== 102 || h[2] !== 56) throw Error('Invalid PF8 header: ' + path)
    const size = new DataView(h.buffer, h.byteOffset, h.byteLength).getUint32(3, true)
    if (size < 4 || size > 32 * 1024 * 1024 || size > source.size - 7) throw Error('Invalid or oversized PF8 index: ' + path)
  }
  const files = await ArtemisFiles.mount(base, parts => sources.get(parts.join('/')))
  const paths = new Set(sources.keys())
  for (const {archive} of files.archives)
    for (const entry of archive.entries) paths.add(entry.name.replaceAll('\\', '/'))
  return { base, executableSha256, version, profile, files, paths }
}
