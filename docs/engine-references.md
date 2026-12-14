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

No runtime integration or verified game support is implied by this reference document.
