# Engine integration references

These are technical references, not dependencies automatically fetched at runtime. OmniPlay keeps its own library, accounts, authorization, sandbox, save history, and local-device execution. Do not copy game assets or native proprietary runtime binaries into the repository or container.

## VN Web Engine

- Repository: https://github.com/SirOlaf/vn-web-engine
- Reviewed revision: ded893567114df9af37e26a7c4ef00bfba1b8ef0
- MIT project license; audit third-party codecs and assets separately.
- Relevant areas: `src/engines/artemis/`, `src/formats/artemis/`, shared range-based ByteSource, media, storage and browser host interfaces. The project also implements BURIKO, MAGES/SC3 and codeX RScript. Support for one game does not imply support for all games using its engine.
- Artemis status and per-executable revision notes: https://github.com/SirOlaf/vn-web-engine/blob/ded893567114df9af37e26a7c4ef00bfba1b8ef0/docs/artemis-revisions.md
- The revision notes report regression runs for NUKITASHI 1 and 2, but the README does not yet list Artemis among complete titles. Validate the specific executable SHA-256 and actual behavior before claiming support. Do not assume compatibility from an engine version or filename alone.
- Reuse only independently licensed engine functionality. Preserve legitimate authorization; do not integrate authorization-bypass patches.

## WVN / Web Visual Novel

- Repository: https://github.com/AdingApkgg/wvn
- Reviewed revision: 0a5931a2daede09ea2d64a0efb9fe4325b59661e
- Player Kit's own code is MIT; do not assume the same license covers all repository or engine contents.
- Relevant areas: https://github.com/AdingApkgg/wvn/tree/0a5931a2daede09ea2d64a0efb9fe4325b59661e/player-kit
- References for isolated player hosting, resource manifests, range requests, engine version registries, save compatibility IDs, account-scoped cloud saves and loading progress.
- Requires compatible prepared resource manifests and separately supplied engine artifacts. Not a generic Windows-to-browser converter; do not use external game resource catalogs or account services as implicit dependencies.

## Artemis pilot

1. Confirm a base PFS signature and exact native executable revision by a read-only local inventory; never run a Windows binary on the server.
2. Prove the selected browser runtime on a legitimately obtained local installation before exposing an installable engine.
3. Build an adapter that mounts game files with bounded range reads. Preserve archive precedence and original media names. Do not require multi-gigabyte whole-archive buffers on mobile.
4. Keep the existing library data schema and save paths backward compatible. Store Artemis save files per user and per stable game identity, including global state and thumbnails; test synchronization and history before enabling cross-device resume.
5. Keep the imported game isolated from the app's account APIs. Verify desktop and mobile browsers, input, audio, video, save/load, offline behavior and a safe return to the existing Renplay installation.
6. Only mark an engine playable after the runtime and these acceptance checks pass. Use synthetic or freely redistributable fixtures in public CI.

## Pilot implementation status (0.2.0)

- Archive inspection recognizes base PF8 archives, resolves a same-stem executable, reads its embedded revision and computes its SHA-256 if the executable is at most 16 MiB. It neither executes the binary nor reads entire resource archives. Inspection caches are refreshed with version 5.
- Native Artemis imports are explicitly refused while the runtime is missing. No database or save migration is needed. No upstream runtime has been bundled yet.
- The first local test installation reports Artemis Rev.3067 (x64, July 2022), PF8, executable SHA-256 `7e777ababac64bf6ac8f7c1dc26d9d5776918312ec5441e0b88d596453f50dda`. The reviewed VN Web Engine revision registry does not contain this hash or revision. Rev.3083 x64 is a candidate for comparison, not a compatible replacement. Do not register an unsupported executable as a different revision.
- Next runtime milestone: select a licensed, pinned runtime, validate it on a supported test installation, then wire its byte source and native save storage to OmniPlay's sandbox and existing user-scoped synchronization. Validate Rev.3067 independently before offering it as playable.

No verified game support is implied by detection.

## Isolated runtime laboratory (0.2.1)

See [the experiment](../experiments/artemis/README.md). A separate CI job builds the pinned reference and our browser host, exercising the real PF8 reader over HTTP ranges and refusing unknown executable profiles. The lab is not included in the production image; no changes to library storage or authorization. Revision 3067 still requires its own verified implementation profile.

## Rev.3067 trial (0.2.2)

[Static evidence](../experiments/artemis/rev3067-evidence.md) verifies boot metadata and D3D11 imports. A separate exact-hash, explicitly enabled candidate in the lab borrows unverified Rev.3083 x64 behavior for a disposable start test. Production remains blocked; no real-game acceptance yet.

## Integrated development path (0.2.3)

The normal OmniPlay development image is the target for user testing. Do not require a separate lab container or a second game-folder selection. Keep the existing laboratory as a CI harness. The intended flow is ZIP import, library game entry, then an explicitly experimental Play action in the regular player. Include the pinned runtime and license notices, test opaque-origin module/worker and WebAssembly execution, use authenticated build-scoped asset ranges, and preserve the existing sandbox without allow-same-origin. Do not copy imported native savedata or executable code into an executable web context. Trial saves must remain isolated until real-game compatibility and account-scoped sync are validated. Keep rollback compatibility with Renplay.

The pack delivery route now exposes Content-Range and Accept-Ranges to sandboxed clients, which the reference HttpSource requires to verify partial reads. Existing asset authorization is unchanged. The production import and Play path for Artemis remain disabled until the integration is implemented and tested.

## Integrated Artemis trial (0.2.4)

The development image builds the pinned runtime and includes its individual modules, corresponding source archive and notices. Only the exact Rev.3067 trial fingerprint is installable. Native resources are packed as inert numbered binary entries, the trusted host uses the existing signed asset URL and sandboxed iframe, and native saves are excluded. The trial uses only memory saves. Keep the uploaded archive for retries. No database migration or authorization substitution. The image build and actual browser start still require verification. LGPL-derived decoder code stays in separate replaceable modules with source and build instructions in the runtime package. The pinned project and third-party notices remain applicable.

## Artemis persistent saves (0.3.0)

The integrated player now stores a versioned snapshot of native binary records in `artemisStorage.json` under the existing account and stable Artemis save directory. The trusted parent persists updates in its existing IndexedDB queue and uploads via the authenticated save API. The server validates snapshots, retains previous versions and handles competing device writes using base versions. Boot restores the selected account's snapshot. A native save uses the game's own save menu; the OmniPlay exit action flushes pending writes but does not create a new scenario save. This first adapter limits the complete encoded snapshot to 32 MiB and 4096 files, including thumbnails. Use one active device per game; conflicts are retained in History, not merged. The separate developer lab still uses disposable saves. Real-game save/load and device switching require acceptance testing. Original Windows save import, per-slot OmniPlay browsing and mobile performance tuning are separate work. Existing installed Artemis games must be reinstalled once to receive the new host; their stable save directory is unchanged.

## Ren’Py legacy (0.4.0)

The official Ren’Py 7.8.7 SDK and web support are downloaded from https://www.renpy.org/dl/7.8.7/ at image build time, pinned against the published SHA-256 sums. The SDK builds only its own sample; OmniPlay packages the shared Python 2.7 runtime and native web loader. The existing engine store copies the verified pack when needed. Ren’Py 6/7 and explicit Python 2 distributions prefer 7.8.7 when available; 8.x keeps its existing path. Existing installations are not migrated automatically. Reinstall can explicitly select a runtime, and existing saves are not deleted or converted. Backup before switching Python generations. Ren’Py 6 is compatibility via 7.8.7, not a separate native 6 runtime. Legacy support remains experimental; scripts relying on obsolete APIs or desktop-only libraries may fail. Official source and license information: https://www.renpy.org/release/7.8.7 and https://www.renpy.org/doc/html/license.html.
