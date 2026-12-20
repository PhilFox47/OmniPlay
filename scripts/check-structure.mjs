// Checks the structure of the server and the library, so it stays the way it was untangled:
// no import cycles, each layer importing only what is below it, no exports nothing uses, controls
// only from the UI kit, and no source file growing past the size budget. AGENTS.md › Structure
// rules says why.
//
//   node scripts/check-structure.mjs
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

const root = resolve(dirname(new URL(import.meta.url).pathname), '..')
const SERVER = join(root, 'server/src')
const SELECTOR = join(root, 'selector/src')
const SHARED = join(SERVER, 'shared')

/** Lines a source file may have. A few older files are larger, and may only shrink. */
const MAX_LINES = 600
const LARGER = {
  'selector/src/index.css': 2256,
  'runtime/renplay-runtime.js': 1571, // Includes project checkpoints and injection of the legacy surface adapter.
  'server/src/art/store.ts': 839,
}

/**
 * Lines of test code (the server's tests, the browser specs and the layout check), counted the way the size budget counts.
 * The ceiling is today's count with a little room, and it only goes down: a new test is paid for by removing duplicate
 * ones. When the count falls ROOM below it, lower it to match. Raising it takes a one-line reason here, next to the number.
 */
// 14760: the backup job's guards (room first, sweep, back off) and the low disk warning, which no earlier test covered.
// 15309: the trash for the saves of removed games, which no earlier test covered: the list, the refusals, the move under the save lock, links, History-only people, a restored database, restore, the 30 days and a failed purge.
// 15457: the review round of that trash: who gets saves back, an entry made whole or not at all, a restore that refuses or rolls back, dropped names, the adult folder in other capitals.
// 15651: crash recovery of the trash, which no earlier test covered: an interrupted deletion and restore, a second interruption, a conflict that must never expire.
// 15690: the fresh 30 days for data that stays in an entry after its protection ends, and a crash on the way.
// 15762: admin Settings tab switching (General, This browser, About), which no earlier browser spec covered.
// 15779: logging non-2xx telemetry collector answers at info while keeping 2xx at debug.
// Browser game entry detection and stale inspection cache regression coverage.
// Fork telemetry defaults and shared settings regression coverage.
// Local game metadata editing, identity preservation and authorization.
// Fork build identity and access-matrix regression coverage.
// Artemis PF8 recognition and blocked-import regression coverage.
// Experimental native resource isolation regression coverage.
// Native Artemis account isolation, snapshot validation and conflict regression coverage.
// Native Python 2 engine selection and legacy browser loader regression coverage.
// Preserve character resources and protect detected Python generation from defaults.
// Preserve diagnostics when the legacy runtime exits before its first frame.
// Exercise the actual legacy shell exit signal, bounded diagnostics and non-error shutdown.
// Legacy desktop singleton adaptation and stale module bytecode regression coverage.
// Save-profile registry, reused identities and actual storage/history isolation across reopen.
// Bounded save protocol inspection and read-only legacy candidate inventory.
// Verified copy-only migration, explicit selection, retained history and retry safety.
// Preview API identity checks, cross-profile rejection and browser queue isolation.
// Explicit duplicate installation matching regression.
// 7 lines cover the opt-in environment and hidden-game migration routes.
// Independent copies remain isolated with the preview off and are not implicit update targets.
// Per-account migration activation and runtime switching with the preview disabled.
// Profile-aware import and cross-store copy tests.
// Default profile activation, existing profile adoption, safe loads, account copying and logical sync addresses.
// Reconstruct both runtime profiles and history from an actual backup and its library database.
// A blocked cleanup regression test protects the shared save-import concurrency budget.
// Round-trip global archive names and domain-scoped MultiPersistent routing.
// Absolute personal play time, stale corrections, account and content access, and unchanged recorded sessions.
// Project file journal, bounded data paths, tombstones, conflict recovery and profile isolation.
// Checkpoint authorization, isolation, reset and backup round-trip.
// Personal file editor permissions, live session exclusion and revision restore.
// Total conversion archive composition, dependency guards and private MultiPersistent coverage.
// Loose legacy DDLC Python helper inheritance and mod override regression.
// Valid empty RPA index regression for DDLC archive-name compatibility.
// Early compatibility script is present in the assembled game ZIP.
// Preserve four original archive identities for MAS while excluding vanilla scripts.
// Cover MAS inherited GUI and qualified configuration assignments before save boot.
// Cover both loose and packed inherited GUI dependencies and mod overrides.
// Cover missing original visual helpers and the modern process-list caller.
// Include runtime save-capability message diagnostics in the browser regression.
// Cover compiled and packed effect dependencies and preserve the modern runtime capability regression.
// Cover the SDL loose-file name contract and preserve archive/callback semantics.
// Cover shared singleton inheritance and recognized versus unrelated source on modern web builds.
// Preserve coverage for predictive image caching, priority, deduplication, eviction, retry, and frame isolation.
// Per-game and account-local screen variant isolation, including native touch preservation.
// Exercise compiled file reuse, invalidation and recovery in the browser runtime.
// Check Python 2 cache timing and account and build isolation.
// Verify account-scoped legacy bundles, the upgrade path and a second device.
// Protect mobile download priority and byte limits on chunked image responses.
// Check long prediction windows, branch changes and foreground priority under load.
// Check Android profile selection and idle image variants without delaying visible files.
// Guard against stack overflow when packing thousands of streaming folders.
// Check that Ren’Py can import a bytecode-only game package and its children.
// Check that the WebGL blur keeps its radius and leaves other shaders alone.
// Check that legacy web builds receive the current surface adapter without caching it.
// Check that DDLC’s legacy mask keeps a native Render and leaves other effects alone.
// Check legacy save pixel serialization and preserve existing Surface reducers.
// Check that early Python compilation preserves legacy numeric literal values.
const TEST_LINES = 17520
const TEST_ROOM = 100

const problems = []
const rel = (p) => relative(root, p)

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) {
      if (name !== 'node_modules' && name !== 'dist' && name !== 'vendor') walk(p, out)
    } else out.push(p)
  }
  return out
}

const code = (p) => /\.(ts|tsx)$/.test(p) && !p.endsWith('.d.ts')
const isTest = (p) => p.includes('/__tests__/')
const sources = [...walk(SERVER), ...walk(SELECTOR)].filter(code)
const text = new Map(sources.map((p) => [p, readFileSync(p, 'utf8')]))

/** Where an import points, or null for a package. */
function target(from, spec) {
  let base
  if (spec.startsWith('@shared/')) base = join(SHARED, spec.slice('@shared/'.length))
  else if (spec.startsWith('.')) base = resolve(dirname(from), spec)
  else return null
  // The static demo (demo/) is outside the graph. Its tests in the server import it.
  if (!base.startsWith(SERVER) && !base.startsWith(SELECTOR)) return null
  // Styles, scripts and data files are not part of the code's graph.
  if (/\.(css|mjs|json)$/.test(base) && existsSync(base)) return null
  for (const p of [base.replace(/\.js$/, '.ts'), base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) if (text.has(p)) return p
  problems.push(`${rel(from)}: imports ${spec}, which does not exist`)
  return null
}

const IMPORT = /^\s*(?:import|export)\b[^'"]*?\bfrom\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]/gm
const imports = new Map()
for (const [p, s] of text) {
  const to = new Set()
  for (const m of s.matchAll(IMPORT)) {
    const t = target(p, m[1] ?? m[2])
    if (t) to.add(t)
  }
  imports.set(p, to)
}

// ---- no import cycles ----------------------------------------------------------------------------

{
  // Tarjan's strongly connected components over the non-test graph.
  const nodes = sources.filter((p) => !isTest(p))
  let index = 0
  const idx = new Map(), low = new Map(), stack = [], on = new Set()
  const visit = (v) => {
    idx.set(v, index), low.set(v, index++), stack.push(v), on.add(v)
    for (const w of imports.get(v) ?? []) {
      if (isTest(w)) continue
      if (!idx.has(w)) visit(w), low.set(v, Math.min(low.get(v), low.get(w)))
      else if (on.has(w)) low.set(v, Math.min(low.get(v), idx.get(w)))
    }
    if (low.get(v) === idx.get(v)) {
      const scc = []
      let w
      do (w = stack.pop()), on.delete(w), scc.push(w)
      while (w !== v)
      if (scc.length > 1) problems.push(`import cycle: ${scc.map(rel).join(' <-> ')}`)
    }
  }
  for (const v of nodes) if (!idx.has(v)) visit(v)
}

// ---- each layer imports only what is below it ------------------------------------------------------

const inside = (p, dir) => p.startsWith(join(dir, '/'))
for (const [p, to] of imports) {
  if (isTest(p)) continue
  for (const t of to) {
    const say = (why) => problems.push(`${rel(p)} imports ${rel(t)}: ${why}`)
    if (inside(p, SHARED) && !inside(t, SHARED)) say('shared/ is what the library builds with, so it imports only itself')
    if (inside(p, SELECTOR) && inside(t, SERVER) && !inside(t, SHARED)) say('the library reaches the server only through @shared')
    if ((inside(p, join(SERVER, 'pipeline')) || inside(p, join(SERVER, 'util'))) && /\/(routes|[\w-]+-routes)\.ts$|\/(services|app)\.ts$/.test(t)) say('pipeline/ and util/ sit below the routes and the services')
    if (inside(p, join(SERVER, 'util')) && !inside(t, join(SERVER, 'util')) && !inside(t, SHARED)) say('util/ imports only util/ and shared/')
    if (inside(p, join(SELECTOR, 'lantern')) && (inside(t, join(SELECTOR, 'pages')) || inside(t, join(SELECTOR, 'components')))) say('the UI kit sits below the pages and components')
    if (inside(p, join(SELECTOR, 'lib')) && (inside(t, join(SELECTOR, 'pages')) || inside(t, join(SELECTOR, 'components')))) say('lib/ sits below the pages and components')
    if (t === join(SERVER, 'services.ts') && p !== join(SERVER, 'app.ts') && !/export function create\w+Router\b/.test(text.get(p))) say('only app.ts and routers (a create…Router) get the Services')
  }
}

// ---- no exports nothing uses ---------------------------------------------------------------------
// A function or constant is exported only when another file uses it. Types may describe their own
// file's exports.

{
  const EXPORT = /^export (?:async )?(?:function|const|let|class) ([A-Za-z_$][\w$]*)/gm
  for (const [p, s] of text) {
    if (isTest(p)) continue
    for (const m of s.matchAll(EXPORT)) {
      const name = m[1], word = new RegExp(`\\b${name}\\b`)
      let used = false
      for (const [q, t] of text) if (q !== p && word.test(t)) { used = true; break }
      if (used) continue
      const local = (s.match(new RegExp(`\\b${name}\\b`, 'g')) ?? []).length > 1
      problems.push(`${rel(p)}: exports ${name}, which ${local ? 'only this file uses: drop the export' : 'nothing uses: remove it'}`)
    }
  }
}

// ---- controls come from the UI kit ---------------------------------------------------------------

// The kit's button classes, written by hand outside lantern/: use Pill or IconBtn instead.
const KIT_CLASS = /className=(?:"|\{`)(?:ib|btn)(?:[ "`])/
for (const [p, s] of text) {
  if (!inside(p, SELECTOR) || inside(p, join(SELECTOR, 'lantern')) || isTest(p)) continue
  s.split('\n').forEach((line, i) => {
    if (KIT_CLASS.test(line)) problems.push(`${rel(p)}:${i + 1}: a button styled by hand. Use Pill or IconBtn from lantern/controls.tsx`)
  })
}

// ---- the size budget -----------------------------------------------------------------------------

for (const p of [...walk(SERVER), ...walk(SELECTOR), ...walk(join(root, 'runtime')), ...walk(join(root, 'scripts'))]) {
  if (isTest(p) || !/\.(ts|tsx|js|mjs|css)$/.test(p)) continue
  const lines = readFileSync(p, 'utf8').split('\n').length - 1
  const max = LARGER[rel(p)] ?? MAX_LINES
  if (lines > max) problems.push(`${rel(p)}: ${lines} lines, more than ${max}. Split it by what changes together.`)
}
for (const [p, max] of Object.entries(LARGER)) {
  try {
    const lines = readFileSync(join(root, p), 'utf8').split('\n').length - 1
    if (lines < max) problems.push(`${p} shrank to ${lines} lines: lower its budget in scripts/check-structure.mjs to match`)
  } catch {
    problems.push(`${p} is gone: remove it from LARGER in scripts/check-structure.mjs`)
  }
}

// ---- the test-line ceiling -----------------------------------------------------------------------

{
  const testCode = [...walk(join(SERVER, '__tests__')), ...walk(join(root, 'server/scripts/app-ui/specs')), join(root, 'scripts/check-layout-shift.mjs')]
    .filter((p) => /\.(ts|tsx|js|mjs)$/.test(p))
  const lines = testCode.reduce((sum, p) => sum + readFileSync(p, 'utf8').split('\n').length - 1, 0)
  if (lines > TEST_LINES) problems.push(`The tests have ${lines} lines, more than ${TEST_LINES}. A new test names the behaviour it protects, and pays for its lines by removing duplicate coverage. Raising TEST_LINES needs a one-line reason beside it.`)
  else if (lines < TEST_LINES - TEST_ROOM) problems.push(`The tests shrank to ${lines} lines: lower TEST_LINES in scripts/check-structure.mjs to match (${lines + TEST_ROOM / 2} leaves a little room).`)
}

if (problems.length) {
  console.error(problems.join('\n'))
  console.error(`\n${problems.length} structure ${problems.length === 1 ? 'problem' : 'problems'}. AGENTS.md › Structure rules says what each rule is for.`)
  process.exit(1)
}
console.log('The structure holds: no import cycles, layers in order, no unused exports, controls from the kit, files within budget.')
