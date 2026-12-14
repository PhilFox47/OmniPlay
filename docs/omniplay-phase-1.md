# OmniPlay Phase 1

OmniPlay extends Renplay into a self-hosted library for multiple engines. Games execute in the browser on the player's device. The server stores archives, builds, accounts, and saves. Remote desktop and video streaming are not part of this design.

## Existing foundation

The fork already detects Ren'Py, RPG Maker MV and MZ, Twine, TyranoScript, Construct, and some Unity and Godot web exports. HTML games share the asset pack and sandboxed player. The existing runtime synchronizes localStorage and IndexedDB through the player. Ren'Py 7 currently uses the Ren'Py 8 runtime by default. A recognized engine is not necessarily a playable one.

See [Engine integration references](engine-references.md) for WVN, VN Web Engine and the experimental Artemis pilot.

## Phase 1 milestones

- [ ] Verify ordinary archives install and play for RPG Maker MV and MZ, Twine, TyranoScript, and plain HTML.
- [ ] Verify existing WebGL exports on desktop Chromium, Android, and iOS/iPadOS WebKit. Document memory, input, and threading limits.
- [ ] Verify save and resume on two devices for each supported engine. Include separate accounts, simultaneous sessions, and failed uploads.
- [ ] Audit the Ren'Py 7 runtime pack and build contract before enabling Python 2 automatically. Investigate Ren'Py 6 separately.
- [ ] Keep existing Ren'Py 8 installs, builds, saves, and configuration compatible.
- [ ] Define a shared engine adapter boundary only after the actual differences in detection, build, launch, and save handling are clear.

The first change strengthens start page detection and archive inspection for browser-ready engines. It does not claim additional runtime compatibility.

## Release gates

Use synthetic or freely redistributable test games. Test upload, install, play, save, resume on another device, reinstall, and failure handling. Games needing native Node modules or Windows APIs must fail clearly rather than appear compatible. Keep imported JavaScript isolated from the application API, and preserve save history. Do not remove the upstream beta label until the corresponding browser and save tests pass.

Keep the upstream MIT license and attribution. See [Independence](omniplay-independence.md) for fork-owned infrastructure and the remaining upstream dependencies. Test with separate copies of the data first. Sharing Renplay volumes requires one writer at a time and verified rollback compatibility.
