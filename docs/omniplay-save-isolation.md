# Save isolation migration (0.5.0)

Status: save isolation is the default for new Ren'Py installations and independent copies. Existing legacy folders remain readable until the account explicitly activates a runtime profile. Migration copies selected, hash-approved files, archives original history and metadata and takes a database recovery copy. No save conversion or automatic attribution of unknown legacy files is attempted. The previous preview flag is retained only as a one-time migration alias for existing preview storage.

## Findings at the 0.4.4 baseline

- `games.save_dir` is both the game-visible name and the server storage key. `existingGame()` also uses it for import matching. Recipe matching can distinguish seasons but cannot distinguish every separate installation.
- `SaveStore` already provides folder locks, atomic writes, version history and conflict resolution. `SaveStores` scopes the store by account. Save notes and parked notes use the same folder key in SQLite.
- The Ren'Py boot and raw endpoints expose a central tree. The browser IndexedDB key is `userId:path`, and `idbAll()` selects every entry for the account. Pending entries can therefore be replayed by a different game or runtime. A server-only rename is insufficient.
- The backup ZIP includes current saves, but not save history. The SQLite backup alone does not cover the filesystem. Native sync codes hash the original logical save directory, not an internal ID. The content filter, removed-save recovery, copy, export, guided import and game progress all depend on the current folder mapping.
- Reinstall can change the engine after explicit selection. The engine stored today is not evidence that existing files were written by it.

## Read-only inventory

With the server stopped, make a complete copy of the data directory and any external backup directory. Run from a checkout with Node 24:

```sh
node server/scripts/save-isolation-inventory.mjs /path/to/data-copy
node server/scripts/save-isolation-inventory.mjs /path/to/data-copy /path/to/backup-copy
node --test server/scripts/save-isolation-inventory-check.mjs
```

The optional backup argument accepts `off` (daily backups disabled, but the default migration-backup directory is still inventoried). Without an argument the script uses `RENPLAY_BACKUP_DIR` if set, otherwise the default `backups/saves` beneath the copy. Do not point the command at a live library. The database is read through a temporary private copy. Nonempty WAL or rollback journals are refused. No save content, note text, user names or signing keys are included in the report. Folder names and game identifiers may still be private.

The report counts current files, history, metadata rows, pins, parked notes, removed saves and backups. It distinguishes shared, candidate, ambiguous, unclaimed and unknown-account folders, including case and Unicode aliases. Links and special files are not traversed. A candidate is not an approved migration: `runtimeOrigin` remains unknown. Browser queues must be inspected separately. The report always sets `migrationReady` to false. It neither validates backup contents nor performs a restore.

## Proposed implementation sequence

1. Add an installation identity independent of the reusable library slug, and a durable profile registry keyed by account identity, installation identity and runtime/format domain. Do not raise the SQLite compatibility floor. Keep the original game-visible save directory. Preserve registry entries for removed installations so reinstall or recovery can be deliberate.
2. Reuse `SaveStore` with a separate physical profile root, rather than duplicating its history and conflict engine. Keep legacy folders and metadata intact. A previous Renplay release must not mistake isolated profiles for unclaimed old folders. Rollback must preserve the newer data even if the old release cannot use it directly.
3. Implement a restartable, copy-only migration with a full database and filesystem recovery point, per-profile journal, byte/hash verification and atomic activation. No automatic attribution based solely on the current engine or a matching folder name. Unknown or ambiguous data stays available for explicit recovery. A running migration must not race saves, backups, imports or trash operations.
4. Add a bounded structural classifier for Ren'Py ZIP `log` and compressed persistent files. Never execute a pickle. Protocol greater than 2 proves Python 2 incompatibility, not a compatible Python 3 game. Protocol at most 2 does not establish Python generation or game compatibility. Store provenance for newly written files. Keep unknown data out of automatic resume until explicitly recovered.
5. Resolve server access using the authenticated account and server-owned installation/domain mapping. Map the original logical directory into the active profile before the runtime starts. Require a versioned profile identifier on runtime requests and reject old or mismatched clients without changing any files. Bind IndexedDB keys and queued operations to account identity and profile, retain older queues for recovery, and never acknowledge a rejected stale write or delete as synced. Verify the reported save directory and handle initially unknown names without exposing other profiles.
6. Preserve intentional transfers through explicit source and destination profiles. Keep signing tokens account-scoped. Treat MultiPersistent as a separate domain-aware shared facility with explicit sharing semantics. Sync codes continue to use the original logical directory for interoperability, independently of storage keys. Update imports, exports, backups, trash, notes, latest-save and content visibility together with the new profile model.
7. Expose active and archived profiles, compatibility status and explicit recovery/transfer in the UI. Continue uses only eligible saves. Keep a main-menu path available and do not swallow Ren'Py control-flow exceptions when handling load errors.

Before enabling the new storage model, test two accounts, duplicate logical folders, a Python 2 to Python 3 switch and back, stale and offline clients, aborted and repeated migration, explicit transfers, imports, backups and restoration. Verify real Ren'Py 7 and 8 browser runs in separate contexts. Do not bump to 0.5.0 or proceed to 0.5.1 until the milestone is verified.

## Normal use and recovery

New installations use their own per-account Python-generation profiles. Reinstall keeps the selected engine unless explicitly changed. Use Install copy for a second installation. Existing installations can retain legacy storage until the user chooses Activate save profiles on the Saves tab. Original files remain available. Export an individual profile for desktop Ren'Py or use its recovery ZIP for original files and history. Global exports contain tagged profile folders that resolve only to their original installation identity and runtime. Desktop imports with ambiguous destinations stay in legacy storage. Browser recovery exports unsent legacy data from the current device as a JSON file for explicit import into the intended profile. Old delete operations are never replayed. MultiPersistent is shared only within an account and Python generation for isolated games. Old unclassified shared files remain in legacy storage. Daily backups preserve both runtime profiles, history and the library database.

The 0.5.0 workflow verifies server tests, selector builds, container contracts and native browser compatibility. Save conversion between Python generations is deliberately unsupported. Manual testing is still needed for individual games and their custom scripts.
