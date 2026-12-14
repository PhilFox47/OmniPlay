// Keep LGPL-derived decoder modules separate and replaceable, include corresponding
// pinned source, local patch, build instructions and notices with the runtime.
import { cp, mkdir, writeFile, readdir } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
const out = 'omniplay-integrated'
await mkdir(out, { recursive: true })
await cp('dist', join(out, 'dist'), { recursive: true, filter: path => !/\.map$|\.d\.ts$/.test(path) })
await cp('omniplay-lab/integrated.html', join(out, 'index.html'))
await cp('omniplay-lab/integrated-host.mjs', join(out, 'host.js'))
await cp('omniplay-lab/rev3067.mjs', join(out, 'rev3067.mjs'))
await cp('omniplay-lab/save-store.mjs', join(out, 'save-store.mjs'))
const source = '/tmp/omniplay-artemis-source'
await mkdir(source, { recursive: true })
execFileSync('bash', ['-c', 'git archive HEAD | tar -x -C /tmp/omniplay-artemis-source'])
await cp('src/engines/artemis/revision.ts', join(source, 'src/engines/artemis/revision.ts'))
await cp('src/engines/artemis/rolling-audio-worklet.ts', join(source, 'src/engines/artemis/rolling-audio-worklet.ts'))
await cp('src/engines/artemis/draw-shader.ts', join(source, 'src/engines/artemis/draw-shader.ts'))
await cp('src/engines/artemis/browser/player.ts', join(source, 'src/engines/artemis/browser/player.ts'))
await cp('omniplay-lab', join(source, 'omniplay-lab'), { recursive: true })
await writeFile(join(source, 'OMNIPLAY-BUILD.txt'), 'Pinned VN Web Engine source ded893567114df9af37e26a7c4ef00bfba1b8ef0 with the OmniPlay laboratory patch. npm ci; npm run build:runtime. Copy the regenerated dist modules over the corresponding runtime dist modules; no rebundling required. The source already includes the revision patch. See LICENSE and component LICENSE/NOTICE files. No native game files included.\n')
execFileSync('tar', ['-czf', join(out, 'runtime-source.tar.gz'), '-C', source, '.'])
await mkdir(join(out, 'notices'), { recursive: true })
for (const path of ['LICENSE','src/formats/vc1/LICENSE','src/formats/vc1/NOTICE','src/formats/wma/LICENSE','src/formats/wma/NOTICE','src/formats/mp2/LICENSE','src/text/outline-font/LICENSE','wasm/lua51/vendor/COPYRIGHT']) {
  await cp(path, join(out, 'notices', path.replaceAll('/', '-')))
}
for (const dir of await readdir('third_party', { withFileTypes: true })) {
  if (dir.isDirectory()) await cp(join('third_party', dir.name), join(out, 'notices', dir.name), { recursive: true })
}
