---
title: How Renplay works
description: How installs, builds, the player and saves fit together.
---

Renplay turns the PC release of a Ren'Py game into a web build, serves it, and keeps the player's
saves on the server. This page explains the parts and why they are built the way they are. HTML
games take a shorter path through the same parts. [Engines](/engines/) covers them and the
engines still to come.

```
browser ── nginx :8080 ─┬─ /                      library UI (React, selector/dist)
                        ├─ /g/<id>/<build>/        game page, rendered from the engine's template
                        ├─ /g/<id>/<build>/game/…  streamed game files (from assets.pack)
                        ├─ /engine/<version>/…     shared Ren'Py web engine (gzip)
                        └─ /api/…                  node server on 127.0.0.1:3000
```

## The server

`services.ts` makes the server's parts once at start: the database, the adult level rules
(`content/mode.ts`), accounts, the catalog with its art cache, jobs, builds, engines and save backups.
Every router and job gets that one object. The person a request is for comes from the request
itself (`accounts/context.ts`), so `services.saves` is always the saves of whoever is asking.
Modules below the routes, like the install pipeline, take only the parts they use.

## Storage

| Path | Contents |
|---|---|
| `/downloads/` or `/games/_archives/` | Original downloads and drop folder. A writable `/downloads` wins unless `ARCHIVES_DIR` is set. Downloads are kept by default. Nothing is moved automatically. |
| `/games/<id>/<build>/` | One web build: `game.zip`, `assets.pack`, `assets.json`, `build.json`, `cache/` |
| `/games/<id>/<build>.m<hash>/` | A mod build: its own `game.zip` and caches. Everything else from the base build |
| `/games/_renplay/engines/<version>/` | Engine packs, downloaded on demand |
| `/games/_renplay/work/`, `purge/`, `uploads/` | Scratch space, deletions in progress, chunked uploads |
| `/data/library.db` | SQLite: games, jobs, settings, catalog cache, users, identities, hashed sessions and tokens, personal progress |
| `/data/job-logs/` | Recent job messages, appended as they happen so interrupted jobs keep their logs |
| `/data/users/<id>/saves/<save folder>/` | Each person's saves, including shared signing keys and HTML storage. History in `../save-history/` |
| `/data/saves/`, `/data/save-history/` | Compatibility symlinks to owner 1's folders |
| `/data/deleted-saves/<ISO time>-<folder>/` | Saves an admin deleted for a removed game, kept 30 days, never in the daily backup |
| `/data/users-removed/` | Archived removed accounts. Never automatically purged |
| `/data/overlays/<id>/` | Mods: the user's files layered over a game |
| `/data/art/` | The art cache: made pictures by content hash, originals in `src/` (`art/store.ts`) |
| `/data/walkthroughs/` | Walkthrough PDFs |

`/data` is what to back up. Everything in `/games` except `_archives` can be rebuilt (from the
archives, while they are kept).

## Database changes

Renplay uses SQLite only, without an ORM. `server/src/db-schema.ts` holds the single declared schema.
On every start it creates that schema in memory and compares tables, columns and indexes with the
open library. It adds missing objects, preserving the declared column definitions. It never changes
an existing definition or drops an unknown object. New columns must be nullable or have a default
that SQLite can add to a populated table. Tests migrate the real 4.0 schema and compare it with a
fresh library, including column types, nullability, defaults and indexes.

`PRAGMA user_version` is the compatibility floor: the oldest schema a release must understand to
open this library. Additive changes leave it alone, so the previous release still opens the library.
The `schema_migration` settings row records numbered migration progress separately. Numbered
migrations run transactionally, each after a successful `VACUUM INTO` copy in the backups folder.
The daily backup uses the same safe copy operation while Renplay runs.

A rename, type change or removal takes two releases. For example, to rename `games.engine_label`
to `games.engine_description`:

1. In release A, add `engine_description TEXT NOT NULL DEFAULT ''`, fill it from `engine_label`,
   and keep both columns working. Continue writing both at the current floor, refreshing the new
   form from the old one after a downgrade. Do not raise the library's compatibility floor.
   Prepare A to accept the next floor too: at that floor, read and write the new form without
   relying on the old column. The highest accepted floor (`VERSION`) is separate from the floor
   required for a fresh library (`FRESH_FLOOR`).
2. In a later release B, remove `engine_label` with a numbered migration and raise the floor to the
   value A already accepts. A then uses the new form even if its additive reconciliation recreates
   an empty legacy column. Test B to A to B with real data before shipping. A copy is required
   before the migration, and the real old-library fixture must still reach the fresh schema.

## Installing a game

`server/src/pipeline/import.ts` runs as a background job:

1. **Read the archive in place** (`archive.ts`): zip, 7z, rar or tar, without unpacking it to disk.
   Find the game folder and the Ren'Py version (`renpy/vc_version.py`). Other engines' games are
   recognized (`family.ts`) and refused with the reason. See [Engines](/engines/).
2. **Match the catalog** (`catalog/catalog.ts`): by sha256, name and size, or a `match` pattern. The recipe
   can choose the engine, files to keep or exclude, and small patches.
3. **Pick the engine** (`engines.ts`): the recipe's, `RENPLAY_ENGINE`, or the newest published
   engine of the game's major version. Games made with Ren'Py 7 or older get the newest Ren'Py 8
   engine, which loads their scripts. Only Python 2-only code fails. Engine packs come from
   renplay-org/engines and are checksum-verified.
4. **Split RPA archives** (`rpa.ts`) in one sequential pass. The archive index is a Python pickle.
   `util/pickle.ts` reads it as data only, so nothing from the game is executed.
5. **Optimize images** (`optimize.ts`): PNG and JPEG become WebP under the same names. Each
   streamed image gets a small placeholder. Image tasks reserve a slot before reading their input,
   and a shared pixel budget limits simultaneous decoding to 16 megapixels (16 × 1024² pixels).
   Inputs over 32 MiB or that pixel limit stay intact in `game.zip`, without a placeholder.
   Concurrency remains an upper bound. High-resolution images may run with fewer tasks at once.
   The container preloads jemalloc so glibc's allocator does not retain fragmented image-processing
   allocations across thousands of conversions. A library symlink resolves the platform's multiarch
   path on both amd64 and arm64.
6. **Decide what streams** (`progressive.ts`): images, audio and video stream on demand, everything
   the engine needs at start goes into `game.zip`. A developer's `progressive_download.txt` wins.
7. **Write the build**: streamed files are appended to `assets.pack` (with an `assets.json`
   index). `game.zip` (`assemble.ts`) holds the engine's Python package, the game's scripts and
   small files, the placeholders and the streaming list. The writer emits streaming folders
   before starting any file streams. This prevents the ZIP library from recursively draining
   thousands of queued folders on the Node stack. The finished folder appears atomically.
   Script sources (`.rpy`) whose compiled `.rpyc` is there too go into the pack instead of
   `game.zip` (`setSourcesAside`), so Ren'Py loads the developer's compiled scripts: a `.rpyc`
   from another Ren'Py version looks stale to Ren'Py 8.5, which would compile the source again
   with a stricter parser and Python 3.12. Every build also gets `game/renplay_web.rpy`
   (`webcompat.ts`), stand-ins for what desktop games expect and a browser lacks (`ssl`, threads,
   Unix sockets, old import hooks, Python 2 print statements and octal numbers).
8. **Delete an uploaded archive** once the archive is closed (on NFS, deleting an open file
   leaves a hidden copy), only when **Keep downloads** is off. `RENPLAY_KEEP_DOWNLOADS` locks this
   choice when set. The deprecated `RENPLAY_DELETE_ARCHIVES` alias has the opposite value. The upload completion records
   the file identity separately from scan metadata. Copied, replaced, edited and unknown archives
   are never automatically deleted. Failed installs keep their archive.

Builds never change after that. A reinstall or update makes a new build. The old one is deleted in
the background by `util/purge.ts`.

Large files, including shared or multi-segment RPA entries and script sources moved aside, are
copied in chunks with pack-writer backpressure. Copying an engine or mod zip advances only after
its current entry has been consumed. RPA indexes are capped at 32 MiB compressed and 64 MiB
uncompressed. Archives with unreadable or oversized indexes are kept intact. File indexes and
small image placeholders still scale with the number of files, but file bodies are not queued.

Job logs (`jobs/logs.ts`) use synchronous appends under `/data/job-logs/`, with two files of at most
96 KiB per job. The log API returns the latest 96 KiB after a restart, even if the job never finished.
Jobs from before 2.11 have their log only in the database, and the log API still reads it. Clearing finished activity deletes
its log files. Startup removes any orphan files left by an interrupted cleanup.

### Why packs

On network storage every file creation is a round trip (100 to 250 ms on the reference NAS). A game
with 34,000 images took hours to write as loose files. As one pack it is a sequential write at
disk speed, and deleting a build is instant. The server serves pack entries with byte ranges, and nginx proxies those requests without buffering. Protected files use private,
no-store HTTP responses. The runtime separately caches shared build data in Cache Storage.

## Playing

The game page is the engine's own `index.html` with Renplay's runtime
(`runtime/renplay-runtime.js`, after `runtime/renplay-player.js`, which the HTML games' runtime
shares) injected. The server builds it at start and serves it at `/renplay/runtime.js`. The runtime:

- **Paces frames** to the display with `requestAnimationFrame`. Without it, Ren'Py's web build
  drew about 8 frames a second in tested games.
- **Loads the engine** compressed and keeps it in Cache Storage, so later starts skip the download.
- **Downloads `game.zip`** and resumes it with Range requests when the connection drops.
- **Predicts and caches streamed Ren’Py images** (OmniPlay): after the engine initializes,
  `runtime/renplay-asset-prediction.py` extends the existing image prediction on supported
  Ren’Py 7 and 8 loaders. `runtime/renplay-asset-streaming.js` starts bounded speculative downloads,
  gives current images priority, joins requests for the same file, and retries transient failures.
  With the default game setting, capable phones and tablets look ahead up to 160 script
  statements and queue up to 96 extra images. Desktops can reach 256 statements and 160
  queued images. Android uses the larger mobile window even when hardware information
  is missing or rounded to 4 GiB, keeping a 64 MiB image budget in these cases. Android
  devices reporting at most 2 GiB and other devices reporting at most 4 GiB use a
  smaller window. A new prediction pass prioritizes its own paths over
  older queued guesses so a choice can redirect the buffer without restarting downloads.
  Fast responses allow up to four speculative transfers on mobile or five on desktop.
  Slow transfers reduce concurrency. One slot stays available for an unexpected draw.
  Data Saver and 2G disable extra prefetching. Game-specific prediction settings still win.
  On Android with the larger window, the first use of a layer such as `images/actor/a.png`
  can also warm other single-letter images in the same folder and format. The adapter
  requires at least two alternatives in the remote manifest. These downloads start only
  while idle, one at a time, with a 1 MiB file limit and a 24 MiB session budget for
  completed alternatives. The adapter skips custom loaders and disabled prediction.
  Responses without a length are streamed under the same byte cap when a reader is available.
  During optional texture preload, the adapter skips decoding a placeholder for an image
  still being prefetched. Real draws always go through the engine, even on a miss.
  The in-frame LRU stores only compressed original image bytes (64 to 384 MiB depending on device).
  Cache hits restore missing image files before the native loader needs a placeholder. Ren’Py
  retains ownership of texture decoding, cache invalidation and file expiry. Audio, saves and
  HTTP no-store policy are unchanged. Prediction is optional, with no scene wait and no rebuild.
  `window.__renplayRuntime.assets()` reports local cache, network, prediction and retry counters.
  The `buffered` counter counts prefetched original files still awaiting their first engine
  read. This excludes images already decoded by Ren’Py and cannot measure visible frames.
  Downloaded game logs include this snapshot under `[omniplay] images`. `latePredictions`
  counts misses with a pending transfer. `variantHits` counts first reads from the
  alternative cache. The snapshot contains no file names or game state.
- **Keeps `~/.renpy` in memory** and syncs every write to the server (`/api/saves`). Other games'
  save folders are fetched on demand, which is how sequels find the previous season's saves.
- **Restores compiled caches**: Python bytecode before the engine starts, and scripts that Ren'Py
  recompiled (games made with an older Ren'Py) right after `game.zip` is unpacked. The first start
  uploads them. Later starts skip the compile. The browser groups up to 64 MiB of compiled
  files into one local Cache Storage entry per game. Its version covers the build, engine and
  ordered file manifest. Missing or invalid bundles fall back to individual file requests.
  Ren’Py 7 keeps its own local IndexedDB entry per account, game and save profile. After a
  successful start it stores up to 64 MiB of Python 2 bytecode, analysis and compiled scripts
  with matching source files. On the same build and engine the shell restores them after
  extraction. Games with mutable project files skip this cache. A late or unavailable database
  does not block startup. The player uploads a missing package after a successful start,
  including when reopening a game with a local cache created before server sharing.
  The server stores one replaceable package per account and game in `/data/legacy-cache`.
  Only the same account, installation, build, engine and profile can retrieve it through
  `/api/games/:id/legacy-cache`. The server validates the manifest and checks the stored
  digest without running any Python. Uninstalling the game or removing the account clears
  its entries. A new browser fetches the package during startup and keeps a local copy
  after successful use. A failed or late download lets the engine compile normally.
  The legacy log reports `compiledSource` as `server` or `local` on a hit.
  The local browser console logs `[renplay] startup` with cumulative milliseconds from runtime
  initialization to each milestone. `readyMs` ends at presplash dismissal. These times overlap.
- **Reports one loading progress** that only goes up (`loadingProgress`). The engine and `game.zip`
  are counted as their bytes arrive (renpy-pre.js keeps its own `game.zip` count private), then
  Ren'Py's own reports for unpacking and loading the scripts. Each step has a share of the bar.
- **Talks to the player** through `postMessage` (`renplay:*`): ready, progress, fullscreen,
  save and exit, load a slot, download the log, options, the controller, and the keys.
  `renplay:save-and-load` runs the same `autosave()` as save and exit, waits for it and then loads,
  and answers `renplay:loaded`. Saving moves the autosaves and quick saves up one place, so the slot
  to load is copied to the hidden slot `_renplay-load` first and read from there.
- **Catches Renplay's keys** in the capture phase (`renplay-player.js`), by `e.code`: ` opens and
  closes the player's menu and \ its guide (only once the player has said, with `renplay:keys`,
  that the game has one). They arrive as `renplay:key`, and the game never sees them.
- **Holds a streamed file's fetch while offline.** A `GET` under `/g/` that fails while
  `navigator.onLine` is false waits for the `online` event and goes again (`holdOffline` in
  `renplay-player.js`), so a short drop does not show Ren'Py's error screen. A failure while the
  browser thinks it is online is the server's and is passed on, and an aborted request stops waiting.
- **Hands the controller to the player** for its Menu button: Start is taken out of Ren'Py's
  `config.pad_bindings` (again on each press, since a restarted game reads them anew), and while
  the menu is open `navigator.getGamepads` answers empty, until every button is released after it
  closes. In a game with a guide the press is held back until the button is let go (the menu opens)
  or half a second has passed (the guide toggles): `menuButton` in `renplay-player.js`.

The player (`selector/src/pages/Player.tsx`) sizes the game from the stage's real size and the
device's safe-area insets (`frameRect` in `lib/display.ts`: Fit gives the frame the game's own
shape, Fill crops only the sides), handles fullscreen (the Fullscreen API, or Add to Home Screen on
iPhone), and offers saves, a walkthrough and display options. Outside a game, `lib/padinput.ts` reads
the controller (one direction from the d-pad or the left stick, with a dead zone, hysteresis and a
repeat that starts late) and `lib/gamepad.ts` acts on it: an arrow key first, for the controls that
handle arrows, then the focus engine's move to the nearest control in that direction
(`moveSpatial` in `lantern/focus.ts`; menus and sheets step through their controls in order). The
right stick scrolls, LB and RB switch pages (`renplay:pad-page`) and B goes back (`renplay:pad-back`),
both handled by the app shell. Focus is brought into view with the header, the stuck toolbar and the
tab bar kept clear (`reveal`), without page-wide scroll padding, which would make a field in the
toolbar count as hidden under it.

### The guide's reader

The guide (`components/GuideWindow.tsx`, `components/guide/`) reads walkthroughs itself.

- **PDFs are drawn by PDF.js** (`pdfjs-dist`, Apache 2.0, pinned to an exact version) to canvases at
  the device's pixel ratio, a page at a time as it comes near the window. The browser's own viewer
  could not be set: Chrome fits a Letter page to a small frame at about 56 percent with a nine-button
  toolbar, iPhone Safari draws only the first page of a PDF in a frame, and Android Chrome does not
  draw it at all. The reader has one small bar, remembers the page and zoom per file, and zooms by
  pinch, Ctrl with the wheel and double tap (`useGestures.ts`).
- **It is a separate download.** `lib/pdfjs.ts` is imported only when a PDF guide opens, so the
  library's first download does not grow. The worker is a Vite `?url` asset. The standard fonts and
  decoders PDF.js asks for by name are emitted by `vite.config.ts` under
  `/assets/pdfjs-<version>/` and added to the build's asset list, so a game kept offline keeps them. nginx
  serves `.mjs` as JavaScript, which a module worker needs. There is no Content Security Policy to adapt.
- **The guide is a layer beside the game**, not a trap: `useModal` with `trap: false` in
  `lantern/modal.ts`. Escape closes it only while focus is in it. A guide with focus holds the
  controller (`renplay:pads` with `toGame: false`), and `lib/gamepad.ts` sends its buttons to it as
  `renplay:guide-pad` events. Y toggles see-through, X cycles the zoom, LB and RB switch files, B
  parks it, and Menu held for half a second parks it too.
- **Pop out** is Document Picture-in-Picture where the browser has it (`usePopout.ts`: the app's
  stylesheets are copied into the small window and the reader is moved there with a portal), and a
  popup window on `/guide/<game>/<file>` (`pages/GuidePopup.tsx`) elsewhere.

### Offline

`selector/public/sw.js` is Renplay's service worker. Online, pages and answers come from the server
first. With a copy at hand, a server that does not answer in 6 seconds, or answers 5xx, counts as
unreachable.

- **The library** (`index.html`, the content-hashed `/assets/`) and a few answers (`/api/me`, the
  games, a game, the defaults) are kept for a library that opens offline. Saves are never cached:
  the runtime's own queue keeps them in IndexedDB and sends them with the conflict rule.
- **A kept game** lives in `renplay-offline-<id>` (its page, the runtime, the engine, the build's
  files and every streamed file listed by `GET /api/games/:id/offline`), and its `game.zip` in the
  runtime's own cache. Byte ranges are sliced from the cached files for videos.
- **The game page offline** is the kept copy with `userId` written over from the saved `/api/me`, so
  the game keeps each person's unsent saves apart on a shared browser. Without a signed-in person,
  or for a game that person never opened online, it does not play. At Blurred the game's presplash
  gives way to the engine's.
- `lib/offline.ts` downloads a few files at a time, resumes with Range requests, checks
  `navigator.storage.estimate()` first and asks for persistent storage.

## Saves

`server/src/saves/store.ts` has one instance per account, under `/data/users/<id>/saves/`, laid out
like desktop Ren'Py. `saves/stores.ts` makes them and owns where they live, and the names, notes and
pins people give their saves. Every overwrite and delete snapshots the previous version in that
account's `save-history/`. Locks are shared across store instances. Metadata keys include the store root.
Renplay never deletes saves on uninstall or reinstall. The one exception is an admin's "Delete these
saves" for a game no longer in the library, and it deletes nothing at first: `saves/trash.ts` renames each
person's `saves/<folder>` and `save-history/<folder>` (History-only people too) into
`/data/deleted-saves/<ISO time>-<folder>/users/<id>/`, under the same per-folder lock every save write takes,
and asks again under that lock whether a library game uses the folder. A rename moves a link as a link and
never follows it. The saves' names, notes and pins are dropped, as when a single save is deleted. Each
person's part records the account's id and when it was created in `users/<id>/account`, because a restored
older database can give the id to another account. An entry is built under a hidden name (a leading dot)
and takes its own only when every person is done, so nothing lists, restores or purges it half made. A
deletion and a restore each write `journal.json` in the entry before their first rename (written atomically:
a temp file, fsync, rename), with the direction, each person's account and every move in order, and remove it
after the last. At start, before the server takes save writes and before any removal can run, `recover()`
reads each journal under the folder locks: an interrupted deletion is rolled back, so it did nothing and the
admin can delete again, and an interrupted restore is finished. Each step looks at what is where, so a second
interruption is safe. When a folder it needs is not empty, or the account is not the same, nothing moves: the
entry is named, marked in its journal, listed as needing attention and kept out of the 30-day removal for as
long as the journal is there, and the log says what to move. A restart after that finishes it. Nothing
else writes into the trash, so a game that claims the folder later starts from an empty one. The time is the
entry's name, written once, so no restart or restored database can move it. The one exception is an entry that
a journal protected and a start then put right while data remains in it (the person's account is gone, so
their part was never moved): it is renamed with the time of that start, so what stayed gets a fresh 30 days
instead of being due at once. The rename happens before the journal is removed, so a crash between them leaves
the journal, and an entry that ends up empty just disappears. A daily job hands entries older
than 30 days, whole, to a `Purger` (a rename into `deleted-saves-purge/`, on the same volume, then a low-priority `rm`), and never
touches `users/`. "Restore" renames an entry back whole or not at all: under the locks of every person it
checks that both the saves and the History of the folder are missing or empty for each of them, moves
everything, and moves it back again if one move fails. A person whose account is not the one recorded
stays in the trash. A restore and a removal of the same entry never run together. The daily
backup zip leaves the trash out, and "What uses space" counts it. See [Accounts API](/developers/accounts-api/)
for schema 7, migration, sessions, nginx protection and the request-local permission boundary.

## The catalog

`catalog/catalog.ts` fetches the index (`index.v4.json`, catalog schema 4, and `normalizeRecipe` also reads
schemas 2 and 3, turning a schema 3 cover into a grid) every hour (or from Settings). It links
installed games to recipes (by id, archive or save folder) and reports newer working releases as
updates. Library metadata (title, developer, tags, links, summary and game state) comes only from
recipes. Art comes from recipes too, and a person or an admin can choose another picture.

The cache stores recipes and the tag vocabulary together for offline starts. Vocabulary entries
from multiple indexes merge in configured order, with the first definition winning.
`GET /api/catalog` exposes it as `vocabulary: { [tagId]: { label, group } }`. Recipes retain
`tagIds`, `content`, `state` and `summary`; legacy `tags` labels still work without a vocabulary.
Game JSON returns empty arrays for missing `tagIds`/`content` and null for missing `state`/`summary`.
Content tags are not library chips. Display `version` uses the release matched by the installed
archive's file name, then by version equality, and `detectedVersion` keeps the raw detected value.
The same release determines playability status and available updates.

## Library preferences and activity

Library search, installation filter, tags and sort live in URL query parameters (`q`, `filter`,
`tag` as a comma separated list, `sort`), so returning from a game page restores the view. The list
follows the typed text at once and the address follows after a pause, replacing the entry rather than
adding one. Matching and ranking are in `selector/src/lib/search.ts`: uFuzzy finds the words and our
tiers order them, so a title beats a developer and a developer beats a tag. Recently added sorts by the
library entry's `createdAt`, not the installation date. Library pages reveal 60 games initially,
then 48 at a time. Catalog pages reveal 30 at a time. Tag chips count the games shown now, keep the order of the most common tags over all games, include only play
and story tags shared by at least two games, and use the catalog vocabulary for labels.

Each person's progress (favourite, status, rating, play time, last played) lives in `user_games`,
independently of builds, and their play sessions in `play_sessions`. Both belong to
`progress/store.ts`, and their routes to `progress/routes.ts`.
`PUT /api/games/:id/favorite` accepts `{ "on": boolean }` and returns `{ ok, game }`.
Game JSON exposes `favoriteAt` as an ISO timestamp or null. Setting an existing favourite keeps
its timestamp. Uninstall keeps it. Forgetting the library entry removes it.
`user_games.update_dismissed` (nullable, added without raising the floor) holds the catalog version
whose update notice the person silenced with Not now. `POST` and `DELETE`
`/api/games/:id/update-not-now` set and clear it, and the game JSON's `updateDismissed` is that
version only while it is still the catalog's newest, so a newer release brings the notice back.

Schema 5 adds `games.finished_at` (ISO timestamp or empty) and `games.play_time` (seconds,
initially zero). The migration is transactional and changes no save files. Uninstall and rebuilds
keep both fields. Removing the library entry removes them, but not saves.
`PUT /api/games/:id/finished` accepts `{ "on": boolean }`, preserves an existing timestamp and
returns `{ ok, game }`. Finished stories stay in the library but leave Up next.
`POST /api/games/:id/play-time` accepts `{ "seconds": integer }` from 1 to 60 and atomically adds
that interval. The player samples visible, ready time, reports every 15 seconds, and flushes the
remainder on hiding, exit or unmount with a keepalive request. Hidden tabs, loading and failures
are not counted. Time starts at this upgrade rather than being inferred from overlapping save
slots. A lost network report can undercount time, but never changes saves.

Game JSON includes `playTime`, `finishedAt`, and `latestSave` (file, Ren'Py label, name, creation
time in milliseconds, optional runtime in seconds, and screenshot URL, or null). Library and
save-gallery metadata share a bounded cache keyed by store root, folder, filename, mtime and size.
A changed or deleted save is reflected on the next list. Up next uses the newest played installed,
non-finished game and invalidates on player exit.

The empty library's starter is the first Ren'Py recipe with `free: true` that is not `nsfw` and
has a working release. Without one it shows no starter.

**Adult levels** (`content/mode.ts`). A request's level is the lowest of the installation's, the
person's ceiling, the person's choice and this device's. The interface shows a person one choice
(`AdultChoice` on the account page) with the levels above their limit struck through. The browser keeps the device level in
`localStorage` (`renplay:adult-device`, for everyone using that browser) and sends it as the
`X-Renplay-Adult` header on API calls. The game page, an iframe, gets it as `?adult=` in `playUrl`.
A device value can only narrow, so the server trusts it. It is enforced on every API answer, so a
page below the device level never holds an adult picture's address. Requests a browser makes on its
own (pictures, files nginx serves, the assets of HTML games) carry no header and are checked at the
person's level. At Off an adult game is left out of every
answer and every route addressed to it answers 404: games, files, saves, jobs (also jobs with only
a download or a recipe), downloads, the Users tools, counts and catalog problems. At Blurred the game
is listed and plays, with its walkthrough and the person's own save files, but no picture of it is
sent: no art URL in JSON (each format is its ThumbHash and tint), 404 for art, save screenshots and the build's presplash, directly and
through nginx's `/api/auth/check`. `adult-levels.test.ts` lists every registered route with what
the levels do on it, so a new route fails until it is classified.

`GET /api/jobs` retains `jobs` and `busy` and adds `total`. It accepts `limit` (default 30,
clamped to 1 to 200) and `offset` (default 0). Invalid or unsafe integers use the defaults.
Jobs sort running first, then the waiting ones (queued or paused) in the order they will run, then
the finished, newest first, with the id breaking timestamp ties. Offset pages reflect the current
queue. Running jobs can move between pages as their status changes. A job that was retried gives
way to its retry, which carries `attempts` (the chain of `retry_of`, so a mod added, a mod removed
and a mod build of one game are three jobs of one attempt each) and `title` (the library's game or
the recipe the archive matched, null when no game is known).

`POST /api/jobs/:id/pause` holds a queued job back, or stops a running one the way a cancel does
and returns it to the front of the queue as `paused`. `POST /api/jobs/:id/resume` queues it again,
and it starts from its parameters: an install reads its archive again, since a build only appears
once it is whole. `POST /api/jobs/:id/move` with `{ "to": "up" | "down" | "first" }` reorders a
waiting job. The order (`position`) and the paused state are in the library, so a restart keeps
them. All three are admin only, and a job about a game that does not exist for the admin answers 404.

**Art** (`art/store.ts`). A game has five formats: grid 600x900, wide 920x430, hero 1920x620, a logo and
a square icon. For each, the chosen picture is a person's choice, else the admin's for everyone
(`art_choices`, scope 0), else the catalog's default. `planFormat` decides how a format is made:
real art in the shape is resized. Another shape is cropped around its focal point when the recipe
gives one or when the crop keeps 60 percent (else sharp's attention guess), and a crop from a
picture of another format enlarges it at most 2.25 times (`MAX_ENLARGE`). Otherwise a wide from a
poster puts the poster at the left on its glow, a grid from a wide picture puts it across the upper
half, a missing hero is a glow of the picture's colours (made from a copy 1/48 of the size, so no
shape is left to smear), and anything else is the picture whole on its glow. The icon is cut from the grid (62 percent of its short side). Logos are never made. Each
original is downloaded once into `/data/art/src/<sha256>` and checked against the index. Made
pictures are WebP at 1x, and at 2x only when the source has 1.5 pixels per 1x pixel, named by their
content and recorded in `art_made` with a ThumbHash and a tint (the catalog build's method). The
key of a made picture is its source, method and focal point, so a change of either makes a new one.
`sync()` runs after each catalog refresh and at start: it makes every format of every recipe and
library game for everyone and for each person who chose something, then forgets made pictures and
originals nothing uses. A request that finds a format not made yet gets the source's hash and the
format is made in the background. `/api/art/<file>` and nginx's location serve made pictures only,
with a year of private caching, after the same level check. Uploads (`art_uploads`) stay in the
instance's cache.

## Mods

`games/mods.ts` keeps the user's files in `/data/overlays/<id>/`. Applying mods (`applymods.ts`) builds a
new `game.zip` from the base build plus the overlay into `<build>.m<hash>/`; streamed files still
come from the base build's pack. Updating a game can re-apply mods or move them aside.

## Adult games

`content/levels.ts` holds the three levels, Off, Blurred and Shown, and `content/mode.ts` applies them. The installation's level is
`RENPLAY_ADULT_GAMES=off|blurred|shown` when set (it locks it, and `allow` and `block` still mean
Shown and Off), else the `adult_level` setting, else Shown until the owner answers the one question
in the empty library (`GET`/`PUT /api/content`). Each person has a ceiling, set by an admin, by a
sign-in group, or `RENPLAY_ADULT_DEFAULT` for new people, and their own choice. A request's level is
the lowest of these and the browser's (see Adult levels above).

At Off adult games are left out where the data enters and where it leaves:

- **Catalog.** Each configured URL is read from its safe-for-work sibling (`index.v4.json` becomes
  `index.v4.sfw.json`). If that is missing, the full index is fetched and its adult recipes and
  content tags are dropped, with a log line. Adult recipes are never cached at Off, and the next art
  sync forgets their pictures. Below Shown no adult picture is downloaded. Only a stub is kept per
  known adult recipe (id, archive names, sizes and checksums, save folder, no title, tags or art), so that
  `match()` can recognize its archive: `POST /api/imports` and the install job refuse it with a plain
  reason, and `GET /api/archives` marks it `blocked`.
- **Library.** `games.adult` remembers, from the last catalog that knew the recipe, which games are
  adult. At Off, `ContentMode.hides` makes the games list leave them out and every route that names
  one (game, saves, files, play pages and streamed assets, copy targets, jobs, the saves export)
  answer 404. Nothing is deleted, and a higher level shows them again. A game without a recipe
  counts as adult for a person at Off until an admin marks it safe.
- **Blurred.** No picture of an adult game is downloaded at the installation's Blurred, and none is
  sent to a person at Blurred: the API gives formats as a ThumbHash and a tint, with no address, save
  pictures as `screenshotHash`, and the presplash stays out of the game page.
- **Static files.** nginx's server-level `auth_request` checks art, walkthroughs and build files
  too. Successful permission checks have a 60-second cache. Proxied routes check in Node. Public
  engines, the runtime, UI and health remain open.

## People on a shared browser

**PINs** (`accounts/accounts.ts`). A person's PIN is hashed with scrypt like a password (`users.pin_hash`). Each
browser has a `renplay_device` cookie of its own, stored hashed, that outlives sign-out, and every
sign-in records the person against it (`device_people`). **Who is playing?** lists and switches to
only those people. A switch counts its try before the PIN is checked, so tries sent at once cannot
get past the limit of five. A missing person, an admin and a wrong PIN all get the same answer after
the same wait. Revoking a person's sessions clears their PIN and their entries on other browsers.

**Defaults for everyone** live in the settings table (`defaults_for_everyone`). `/api/me/tags`
answers the admin's tags until the person saves their own. The player sends the defaults with each
`renplay:options` message, and the runtime applies Rollback, Skip and the text size until the
person chooses (their choice and a size-chosen flag live in the game's persistent data). The
admin's text size is applied once each time it changes, so the game's own setting keeps working.

## Player security checklist

Use this checklist when changing the game frame (`selector/src/pages/Player.tsx`), the runtimes
(`runtime/`) or the play routes (`server/src/play/`). Apply the sandbox items to the sandboxed HTML
path. Ren'Py uses a different, trusted runtime path.

- [ ] Keep the HTML frame's opaque-origin sandbox. Do not add `allow-same-origin` or
  `allow-popups-to-escape-sandbox`. Popups must inherit the sandbox.
- [ ] Keep the response-level CSP sandbox on every HTML game pack response, not just its entry page.
  Keep `frame-ancestors 'self'` on game responses, including Ren'Py pages, so another site cannot
  embed them. Check direct navigation, secondary pages and popups too (`server/src/play/routes.ts`).
- [ ] Keep signed asset links bound to the game, the build and a live session or access token
  (`assetUrl` and `verifyAsset` in `server/src/accounts/accounts.ts`). A link must not authorize a
  different game or build, and sign-out, account disabling or token revocation must invalidate it.
- [ ] Send runtime messages to the parent only at Renplay's own address (`location.origin` in
  `runtime/renplay-player.js`), never `*` or an arbitrary embedding parent's address. Preserve the
  player's incoming message checks for the frame window, origin and user. The player's `*`
  destination for messages to its own opaque-origin frame is a different direction and is intentional.
- [ ] Test new workers in a real browser inside the sandboxed player. Check origins, credentials and
  CORS, successful loading of the game's own assets, and denied access to the authenticated library,
  API and another game's assets. Mocks alone cannot establish these browser security properties.
- [ ] Keep asset streaming bounded. A byte-range or HEAD request must not trigger a whole-file read
  of an asset. Resolve sizes without buffering payloads, stream only the requested range and return
  HEAD without reading the payload. Test bounded reads for HEAD and a small range on a large asset.
- [ ] Do not treat the sandbox as a network firewall. It restricts origin privileges, not all outgoing
  requests. Review any new network access or permission grant separately.

Record the evidence in the pull request, distinguishing checks on real devices from automated test
browsers and mocks. For Python compatibility, mocked tests supplement rather than replace a
regression that loads the assembled game on the supported web engine, including save/load and rollback.
See [nginx and sandboxed games](/developers/accounts-api/#nginx-and-sandboxed-games) for the asset
permission boundary.

## Security notes

- Game code never runs on the server: no Ren'Py SDK, no Python. Archives are parsed as data.
- Every path from a request or an archive goes through `util/paths.ts` (`cleanRelPath`,
  `safeJoin`), which rejects traversal.
- The container runs as a non-root user with a read-only root filesystem.
- Local accounts separate saves and restrict management to admins. Use HTTPS outside a trusted
  network. Proxy hop counts, CSRF, hashed credentials and sessions, and sandboxed HTML asset URLs
  are documented in [Accounts API](/developers/accounts-api/).
