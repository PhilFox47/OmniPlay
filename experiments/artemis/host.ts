import { BlobSource } from '../src/core/source.js'
import { ArtemisFiles } from '../src/engines/artemis/files.js'
import { artemisRevision, enableOmniPlay3067Trial } from '../src/engines/artemis/revision.js'
import { ArtemisBrowserPlayer } from '../src/engines/artemis/browser/player.js'
import { IndexedDbStore, MemoryStore, type RecordStore } from '../src/platform/store.js'
import { inspectInstallation } from './mount.mjs'
import { trial3067Hash } from './rev3067.mjs'

const folder = document.querySelector<HTMLInputElement>('#folder')!
const start = document.querySelector<HTMLButtonElement>('#play')!
const stop = document.querySelector<HTMLButtonElement>('#stop')!
const surface = document.querySelector<HTMLElement>('#surface')!
const status = document.querySelector<HTMLElement>('#status')!
const trial = document.querySelector<HTMLInputElement>('#trial')!
const trialLabel = document.querySelector<HTMLElement>('#trial-label')!
const candidate = () => installation?.executableSha256 === trial3067Hash
let installation: Awaited<ReturnType<typeof inspectInstallation>> | null = null
let player: ArtemisBrowserPlayer | null = null
let store: RecordStore | null = null
let busy = false
const report = (message: unknown) => { status.textContent = String(message instanceof Error ? message.message : message) }
function controls() {
  folder.disabled = busy || !!player
  trialLabel.hidden = !candidate()
  trial.disabled = busy || !!player
  start.textContent = candidate() ? 'Start Rev.3067 trial' : 'Start supported game'
  start.disabled = busy || !!player || !(installation?.profile || (candidate() && trial.checked))
  stop.disabled = busy || !player
}
function close() {
  player?.dispose()
  player = null
  store?.close()
  store = null
  enableOmniPlay3067Trial(false)
  surface.replaceChildren()
  controls()
}
folder.onchange = async () => {
  if (busy || player) return
  busy = true
  installation = null
  trial.checked = false
  enableOmniPlay3067Trial(false)
  controls()
  try {
    const entries = Array.from(folder.files ?? [], file => {
      const path = file.webkitRelativePath.split('/').slice(1).join('/')
      return [path, new BlobSource(file)] as const
    })
    installation = await inspectInstallation(entries, { ArtemisFiles, artemisRevision })
    const i = installation!
    report([
      'Artemis revision: ' + (i.version ?? 'unknown'),
      'Executable SHA-256: ' + i.executableSha256,
      'Mounted PF8 archives: ' + i.files.archives.length,
      'Known paths: ' + i.paths.size,
      i.profile ? 'Exact revision profile found. Experimental start enabled.'
        : candidate() ? 'Exact Rev.3067 identity found. Boot metadata verified; runtime behavior is unverified. Tick the trial checkbox to attempt a start with disposable saves.'
        : 'No exact revision profile found. Inspection only; the engine will not start.',
    ].join('\n'))
  } catch (e) { report(e) }
  finally { busy = false; controls() }
}
start.onclick = async () => {
  const i = installation
  const experimental = candidate() && trial.checked
  if (!i || (!i.profile && !experimental) || busy || player) return
  busy = true
  controls()
  try {
    enableOmniPlay3067Trial(experimental)
    store = experimental ? new MemoryStore() : await IndexedDbStore.open(['omniplay-artemis-lab', i.executableSha256, i.base])
    const saves = store
    player = new ArtemisBrowserPlayer({
      document, executableSha256: i.executableSha256, files: i.files, paths: i.paths,
      storage: {
        read: async name => (await saves.snapshot()).get(name) ?? null,
        write: (name, bytes) => saves.update(records => void records.set(name, bytes.slice())),
        list: async () => [...(await saves.snapshot()).keys()],
        delete: name => saves.update(records => void records.delete(name)),
      },
      windowsVersion: { major: 10, minor: 0 }, graphicsFeatureLevel: 0xb000,
      display: { toggleFullscreen: () => { if (document.fullscreenElement) void document.exitFullscreen(); else void surface.requestFullscreen().catch(report) } },
      readAhead: false,
      diagnostic: message => console.warn('[Artemis lab]', message),
      exit: error => { close(); report(error) },
      closed: () => { close(); report('Game closed.') },
    })
    surface.replaceChildren(player.panel)
    report(experimental ? 'Rev.3067 trial running. All saves are temporary and will disappear when closed.' : 'Running experimental local player. Saves remain in this laboratory browser profile.')
    player.start()
  } catch (e) { close(); report(e) }
  finally { busy = false; controls() }
}
trial.onchange = controls
stop.onclick = () => { const experimental = candidate(); close(); report(experimental ? 'Player closed. Trial saves discarded.' : 'Player closed.') }
window.addEventListener('resize', () => player?.relayout())
window.addEventListener('pagehide', () => close())
controls()
