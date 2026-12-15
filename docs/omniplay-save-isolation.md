# Save isolation migration (0.5.0)

Status: preflight and internal profile storage. The additive schema assigns installation identities, and the internal registry separates accounts, installations and Python generations. SaveStore can address a separate profile root. The opt-in development preview now connects the Ren'Py player and game save browser to the profile store and uses a separate IndexedDB namespace. The normal mode still uses legacy storage. Existing files are unchanged. Legacy candidate files can be inspected with a bounded ZIP or zlib protocol check, without moving them. A low protocol or matching version is still unknown. An internal copy-only migration now accepts explicitly approved file hashes, archives all current and historical bytes and metadata, takes a database recovery copy, and publishes the selected files and a journal with one directory rename. Unselected and unidentified data are never activated. A failed or interrupted staging tree is retried without touching the old folder. History and notes are retained in the recovery archive, not yet attached to the live profile UI. Account lifecycle, browser queues, activation and routine backup integration are still required.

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

## Development preview only

Set `OMNIPLAY_SAVE_ISOLATION_PREVIEW=1` on a separate container with its own data and games volumes. Do not mount the live library or enable this on the production server. The first launch starts with an empty isolated profile unless legacy files have been explicitly migrated before play. Sign-in tokens stay account-scoped, MultiPersistent is private to the profile in this preview, and older browser queues are retained but not replayed. Native sync codes, direct per-game import and cross-profile copy are disabled for preview profiles. Global legacy imports and exports are not profile-aware. Daily backups include profile trees under `save-profiles/<user id>/`, but full restoration and account lifecycle are not verified. Profile inspection and explicit migration use `/api/saves/<id>/profile` and `/api/saves/<id>/profile/migrate`. In Add games, choose Reinstall for an installed Ren'Py archive and turn on Install as a separate game to test two independent copies. The original archive is retained when a separate installation finishes. The full 0.5.0 milestone is not complete.
