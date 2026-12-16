import { HttpSource } from './dist/core/source.js'
import { ArtemisFiles } from './dist/engines/artemis/files.js'
import { artemisRevision, enableOmniPlay3067Trial } from './dist/engines/artemis/revision.js'
import { createArtemisSaveStore } from './save-store.mjs'
import { trial3067Hash } from './rev3067.mjs'

const status = document.querySelector('#status')
const start = document.querySelector('#start')
const controls = document.querySelector('#controls')
const surface = document.querySelector('#surface')
const userId = window.__renplay?.userId ?? 1
const parentOrigin = location.origin
const post = (type, extra = {}) => parent.postMessage({ type: 'renplay:' + type, userId, ...extra }, parentOrigin)
const report = error => {
  status.hidden = false
  status.textContent = String(error instanceof Error ? error.message : error)
  console.error('[Artemis]', error)
  // Avoid exposing the signed asset URL in diagnostic text copied from the UI.
  if (error instanceof Error && error.stack) {
    const stack = error.stack.replace(/\/s\/[^/\s]+\/game\//g, '/s/[redacted]/game/')
    const details = document.createElement('details')
    const summary = document.createElement('summary')
    summary.textContent = 'Technical details'
    const trace = document.createElement('pre')
    trace.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px'
    trace.textContent = stack.slice(0, 6000)
    details.append(summary, trace)
    status.append(details)
  }
}
let player, store, files, paths
let verifiedTrialManifest = false
const close = () => {
  player?.dispose()
  player = undefined
  enableOmniPlay3067Trial(false)
  surface.replaceChildren()
}
const NativeWorker = globalThis.Worker
// The frame has an opaque origin. A local blob bootstrap lets the trusted worker
// load its own signed, CORS-enabled module URL without allow-same-origin.
globalThis.Worker = class extends NativeWorker {
  constructor(url, options) {
    const target = new URL(url, location.href)
    const here = new URL('./dist/', location.href)
    if (target.origin !== here.origin || !target.pathname.startsWith(here.pathname) || options?.type !== 'module') throw Error('Unsupported Artemis worker')
    // Chromium can refuse a module worker's opaque-origin blob entry before its
    // module graph loads. Use a classic local entry and load the CORS modules
    // dynamically. Queue early requests until the module installs its handlers.
    // Worker realms have independent module state. Propagate only the exact
    // trial capability established by the validated manifest, not an arbitrary hash.
    const revisionModule = new URL('engines/artemis/revision.js', here).href
    const load = verifiedTrialManifest
      ? 'import(' + JSON.stringify(revisionModule) + ').then(m => { m.enableOmniPlay3067Trial(true); return import(' + JSON.stringify(target.href) + '); })'
      : 'import(' + JSON.stringify(target.href) + ')'
    const bootstrap = [
      'const pending = [];',
      'const hold = e => { e.stopImmediatePropagation(); pending.push(e); };',
      'self.addEventListener("message", hold, true);',
      load + '.then(() => {',
      '  self.removeEventListener("message", hold, true);',
      '  for (const e of pending) self.dispatchEvent(new MessageEvent("message", {data:e.data, ports:e.ports, origin:e.origin}));',
      '}).catch(error => { console.error("[Artemis worker] module load failed", error); setTimeout(() => { throw error; }, 0); });',
    ].join('\n')
    const blob = URL.createObjectURL(new Blob([bootstrap], { type: 'text/javascript' }))
    super(blob, { name: options.name, type: 'classic' })
    // Keep the bootstrap alive for the lifetime of the frame.
    window.addEventListener('pagehide', () => URL.revokeObjectURL(blob), { once: true })
  }
}
try {
  if (!crypto.subtle) throw Error('Artemis requires a secure browser context (HTTPS or localhost).')
  const response = await fetch('./manifest.json')
  if (!response.ok) throw Error('Cannot read Artemis manifest: ' + response.status)
  const manifest = await response.json()
  if (manifest.executableSha256 !== trial3067Hash) throw Error('Unsupported Artemis identity')
  verifiedTrialManifest = true
  store = createArtemisSaveStore(window.__renplay?.artemisSave ?? null, window.__renplay?.artemisBase ?? 0, post)
  const sources = new Map()
  for (const entry of manifest.files) {
    if (!/^native\/\d+\.bin$/.test(entry.url)) throw Error('Invalid resource URL')
    sources.set(entry.path, new HttpSource(new URL(entry.url, location.href).href, entry.size))
  }
  // The trusted reader checks Content-Range and will not fetch an entire archive on a failed range request.
  for (const [path, source] of sources) {
    if (path !== manifest.base && !(path.startsWith(manifest.base + '.') && /^\d{3}$/.test(path.slice(manifest.base.length + 1)))) continue
    const h = await source.read(0, Math.min(11, source.size))
    if (h.length !== 11 || h[0] !== 112 || h[1] !== 102 || h[2] !== 56) throw Error('Invalid PF8 header: ' + path)
    const indexSize = new DataView(h.buffer, h.byteOffset, h.byteLength).getUint32(3, true)
    if (indexSize < 4 || indexSize > 32 * 1024 * 1024 || indexSize > source.size - 7) throw Error('Invalid PF8 index: ' + path)
  }
  files = await ArtemisFiles.mount(manifest.base, parts => sources.get(parts.join('/')))
  paths = new Set(sources.keys())
  for (const {archive} of files.archives) for (const entry of archive.entries) paths.add(entry.name.replaceAll('\\', '/'))
  // Start directly after validated resources are mounted. The shared audio
  // context host retries a browser-blocked resume on ordinary game clicks or keys.
  const { ArtemisBrowserPlayer } = await import('./dist/engines/artemis/browser/player.js')
  const launch = () => {
    if (player) return
    start.disabled = true
    try {
      enableOmniPlay3067Trial(true)
      artemisRevision(trial3067Hash)
      const saves = store
      player = new ArtemisBrowserPlayer({
        document, executableSha256: trial3067Hash, files, paths,
        storage: { read: saves.read, write: saves.write, list: saves.list, delete: saves.delete },
        windowsVersion: { major: 10, minor: 0 }, graphicsFeatureLevel: 0xb000,
        display: { toggleFullscreen: () => post('fullscreen') },
        diagnostic: message => console.warn('[Artemis]', message), readAhead: false,
        exit: error => { close(); controls.hidden = false; start.disabled = false; report(error) },
        closed: () => {
          close()
          void store.flush().then(ok => {
            if (ok) post('exited')
            else {
              controls.hidden = false
              start.disabled = false
              report(Error('Your saves may still be waiting on this device. Reconnect and use the OmniPlay menu to exit safely.'))
            }
          }).catch(report)
        },
      })
      surface.replaceChildren(player.panel)
      controls.hidden = true
      status.hidden = true
      player.start()
    } catch (e) { close(); controls.hidden = false; start.disabled = false; report(e) }
  }
  start.onclick = launch
  post('ready')
  launch()
} catch (e) {
  report(e)
  post('error', { message: String(e instanceof Error ? e.message : e) })
}
window.addEventListener('message', e => {
  if (e.source !== parent || e.origin !== parentOrigin || typeof e.data?.type !== 'string' || (e.data.userId !== undefined && e.data.userId !== userId)) return
  const d = e.data
  if (d.type === 'renplay:storage-kept' || d.type === 'renplay:storage-uploaded') store?.receive(d)
  else if (d.type === 'renplay:flush' || d.type === 'renplay:save-and-exit') {
    // Flush the native runtime's async file writes, then the trusted parent's upload.
    // This does not invent an autosave or quick-save slot.
    void (async () => {
      let ok = false
      try {
        await player?.flushSaves()
        ok = !!store && await store.flush()
        if (ok && d.type === 'renplay:save-and-exit') close()
      } catch (error) { report(error) }
      post('flushed', { id: d.id, ok })
    })()
  } else if (d.type === 'renplay:save-now') post('saved-now', { id: d.id, saved: false })
  else if (d.type === 'renplay:focus') surface.querySelector('canvas')?.focus()
})
window.addEventListener('resize', () => player?.relayout())
window.addEventListener('online', () => { void store?.flush().catch(report) })
window.addEventListener('pagehide', close)
