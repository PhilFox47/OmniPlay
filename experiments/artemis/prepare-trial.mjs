// Modify only the isolated, pinned reference checkout used by the lab.
import { readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { trial3067Hash } from './rev3067.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const actual = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
if (actual !== 'ded893567114df9af37e26a7c4ef00bfba1b8ef0') throw Error('Unexpected reference revision')
const path = new URL('../src/engines/artemis/revision.ts', import.meta.url)
const original = await readFile(path, 'utf8')
const marker = "// OMNIPLAY LAB ONLY: unverified Rev.3067 candidate"
if (original.includes(marker)) console.log('Revision trial already installed in this checkout')
const anchor = "export function artemisRevision(executableSha256: string): ArtemisRevision {\n  const revision = revisions.get(executableSha256.toLowerCase());"
if (!original.includes(marker) && !original.includes(anchor)) throw Error('Reference registry has changed')
const replacement = "// OMNIPLAY LAB ONLY: unverified Rev.3067 candidate\nlet omniPlay3067Trial = false;\nexport function enableOmniPlay3067Trial(enabled: boolean): void {\n  omniPlay3067Trial = enabled;\n}\nexport function artemisRevision(executableSha256: string): ArtemisRevision {\n  const identity = executableSha256.toLowerCase();\n  if (omniPlay3067Trial && identity === '7e777ababac64bf6ac8f7c1dc26d9d5776918312ec5441e0b88d596453f50dda') {\n    // Verified boot values, with remaining behavior an explicit 3083-x64 hypothesis.\n    // Never ship in a production runtime or use with original saves.\n    return Object.freeze({\n      ...revisions.get(ARTEMIS_3083_X64_EXECUTABLE_SHA256)!,\n      executableSha256: identity,\n      engineVersion: 3067,\n      buildDate: 'Sun Jul 24 19:54:51 2022',\n      minimumSupportVersion: 1103,\n      saveDataVersion: 1003,\n      llp64: true,\n      publishesGraphicsFeatureLevel: true,\n      graphicsApi: 'd3d11',\n    });\n  }\n  const revision = revisions.get(identity);"
if (!original.includes(marker)) await writeFile(path, original.replace(anchor, replacement))

// AudioWorkletGlobalScope has its own module registry, just like a Worker.
// This entry is shipped only in the experimental runtime, and admits only the
// exact trial identity selected by the host. Other fingerprints still fail.
const workletPath = new URL('../src/engines/artemis/rolling-audio-worklet.ts', import.meta.url)
const worklet = await readFile(workletPath, 'utf8')
const workletMarker = '// OMNIPLAY: initialize exact trial revision in the audio realm'
const workletAnchor = '    super(options);\n    this.processor = new ArtemisRollingAudioProcessor('
if (!worklet.includes(workletMarker)) {
  if (!worklet.includes(workletAnchor)) throw Error('Reference audio worklet has changed')
  const patched = "import {enableOmniPlay3067Trial} from './revision.js';\n" + worklet.replace(workletAnchor, '    super(options);\n    ' + workletMarker + '\n    if (options.processorOptions.hash === ' + JSON.stringify(trial3067Hash) + ') enableOmniPlay3067Trial(true);\n    this.processor = new ArtemisRollingAudioProcessor(')
  await writeFile(workletPath, patched)
}
// Mobile GLSL compilers can reject array constructors such as float[8](...)
// despite the surrounding default precision. Declare explicit highp storage
// and initialize every element from exactly the same uniform component.
const drawPath = new URL('../src/engines/artemis/draw-shader.ts', import.meta.url)
const draw = await readFile(drawPath, 'utf8')
const drawAnchor = "        ? `float ${field.glsl}=${values[0]};`\n        : `float ${field.glsl}[${field.size}]=float[${field.size}](${values.join(',')});`;"
const drawReplacement = "        ? `highp float ${field.glsl}=${values[0]};`\n        : `highp float ${field.glsl}[${field.size}];\\n${values.map((v, i) => `${field.glsl}[${i}]=${v};`).join('\\n')}`;"
if (!draw.includes(drawReplacement)) {
  if (!draw.includes(drawAnchor)) throw Error('Reference shader generator has changed')
  await writeFile(drawPath, draw.replace(drawAnchor, drawReplacement))
}
// Expose the upstream native async save flush to the integrated player's exit bridge.
const playerPath = new URL('../src/engines/artemis/browser/player.ts', import.meta.url)
const playerSource = await readFile(playerPath, 'utf8')
const flushMarker = '  async flushSaves(): Promise<void> {'
if (!playerSource.includes(flushMarker)) {
  const playerAnchor = '  /** Re-reads the canvas placement;'
  if (!playerSource.includes(playerAnchor)) throw Error('Reference player has changed')
  await writeFile(playerPath, playerSource.replace(playerAnchor, flushMarker + '\n    await this.runtime?.flushSaves();\n  }\n' + playerAnchor))
}
console.log('Prepared opt-in Rev.3067 candidate (lab only)')
