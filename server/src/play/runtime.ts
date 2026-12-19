import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The runtime/ folder: next to server/ in the repository and in the image (/app/runtime). */
const RUNTIME_DIR = fileURLToPath(new URL('../../../runtime/', import.meta.url))

export interface Runtimes {
  /** Ren'Py's, served at /renplay/runtime.js. */
  renpy: string
  /** The HTML games', inlined in their pages: the in-memory IndexedDB, then the runtime. */
  html: string
  /** Ren'Py's changes it, so browsers fetch the runtime again after an upgrade. */
  version: string
}

/**
 * Builds the two in-game runtimes from runtime/: renplay-player.js, what both share, in front of
 * each one's own script. One function holds both, so nothing of the shared part is global.
 */
export function readRuntimes(): Runtimes {
  const read = (name: string) => readFileSync(join(RUNTIME_DIR, name), 'utf-8')
  const player = read('renplay-player.js')
  const wrap = (own: string) =>
    `;(function () {\n'use strict'\n// A page that loads the runtime twice keeps the first.\nif (window.__renplayPlayer) return\nwindow.__renplayPlayer = true\n${player}\n${own}\n})()\n`
  // The Ren'Py bridge evaluates in the game store, which replaces built-in
  // container types with rollback-aware versions. Engine hooks need native Python.
  const prediction = [
    'import types as _omniplay_types, sys as _omniplay_sys',
    '_omniplay_prediction = _omniplay_types.ModuleType(b"_omniplay_asset_prediction_runtime" if _omniplay_sys.version_info[0] == 2 else "_omniplay_asset_prediction_runtime")',
    `eval(compile(${JSON.stringify(read('renplay-asset-prediction.py'))}, "<omniplay-asset-prediction>", "exec"), _omniplay_prediction.__dict__)`,
    'result = _omniplay_prediction.result',
    'del _omniplay_prediction, _omniplay_types, _omniplay_sys',
  ].join('\n')
  const renpy = wrap(
    read('renplay-compiled.js') + '\n' + read('renplay-legacy-errors.js') + '\n' + read('renplay-project-files.js') + '\n' +
    read('renplay-frame-pacing.js') + '\n' + read('renplay-screen-layout.js') + '\n' + read('renplay-asset-streaming.js') + '\nvar renpyAssetPrediction = ' +
    JSON.stringify(prediction) + '\nvar renpyLegacySurface = ' +
    JSON.stringify(read('renplay-legacy-surface.rpy')) + '\n' + read('renplay-runtime.js'),
  )
  // Inside a script tag: a closing tag in the text would end it.
  const html = `${read('vendor/fake-indexeddb.js')}\n;\n${wrap(read('renplay-html.js'))}`.replace(/<\/script/gi, '<\\/script')
  return { renpy, html, version: createHash('sha1').update(renpy).digest('hex').slice(0, 10) }
}
