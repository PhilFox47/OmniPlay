# Artemis laboratory (not the production player)

A separately hosted development prototype. The pinned VN Web Engine runtime is built from source, and the lab binds its archive reader and browser player to an OmniPlay-owned host. No upstream authorization substitutions are imported. Native executables are read for identification only. Supported reference games use local IndexedDB in a dedicated namespace; the opt-in Rev.3067 trial uses disposable memory only; no library access, uploads or server-side save sync. Original savedata is excluded. No release or Docker distribution is made from this workflow.

CI uses synthetic fixtures, including an actual HTTP byte-range source, and verifies that unregistered EXE hashes remain blocked, except for the exact Rev.3067 hash when explicitly opted in. Browser bundle compilation is not a real-game acceptance test.

Local experiment on a development machine with Node.js 24 and Git (separate directory, not the live library):

```powershell
git clone https://github.com/SirOlaf/vn-web-engine.git artemis-reference
cd artemis-reference
git checkout ded893567114df9af37e26a7c4ef00bfba1b8ef0
Copy-Item -Recurse C:\Github\OmniPlay\experiments\artemis .\omniplay-lab
node omniplay-lab/prepare-trial.mjs
npm ci
npm run build:runtime
node --test tests/artemis-formats.test.mjs omniplay-lab/mount.test.mjs
npx vite build --config omniplay-lab/vite.config.mjs
npx vite preview --config omniplay-lab/vite.config.mjs --host 127.0.0.1 --port 8000
```

Adjust the source checkout path as needed. Open http://127.0.0.1:8000/omniplay-lab/index.html . Do not deploy the experiment on the same origin as the library or expose it publicly. Audit all third-party codec licenses before distributing any built files. The exact Rev.3067 build can be started only after checking the trial checkbox; this distinct candidate uses verified boot values and explicitly unverified Rev.3083 x64 behavior. See [static evidence](rev3067-evidence.md). All trial saves are discarded on close. Do not copy native saves into the lab. Test saves are not production saves. Use the game's save menu before closing the lab; there is no cloud flush or recovery guarantee yet.

Future: the production host needs authenticated manifest/range delivery through existing asset-pack routes, a restricted iframe/message bridge, and per-account native save storage. Do not mark Artemis installable before these contracts and the actual game revision pass.

## Integrated OmniPlay player

Installed, identity-checked Artemis builds use `integrated.html` and `integrated-host.mjs`, not the standalone lab's opt-in controls. The integrated player starts automatically after mounting the validated archive. The browser audio host can resume blocked sound on ordinary game interaction. A failed runtime launch offers a retry, and the player menu links to the packaged runtime source and licenses. The laboratory's explicit trial checkbox and disposable save policy are unchanged. Reinstall an existing integrated game to pick up the new packaged host while retaining account-scoped saves.
