# Personal project files (0.5.2)

DDLC and Ren'Py recipes opting in with `build.mutableFiles: true` or an array of additional root filenames can persist story data. Existing installations must activate their isolated save profile first. The overlay never changes the installed ZIP. Python generations, accounts and independent installations use separate journals.

The policy covers character .chr files, game/firstrun, and selected root files including DDLC's story messages. Additional names must be safe exact root data names. Code, executable files, engine data and paths outside this policy are not synchronized. Limits are 128 changes, 256 KiB per file and 1 MiB total.

The runtime restores the overlay before scripts load. Local IndexedDB holds pending changes. A server checkpoint reserves a revision before the profile's normal save uploads and commits once those uploads are acknowledged. Other devices cannot boot an unfinished checkpoint. Conflicting candidates are retained separately, not silently merged. A compatible rebuild retains the overlay. Changed base content requires explicit recovery rather than silently applying old changes.

The profile recovery ZIP and daily backup include the project-files journal and retained history. Reset through the authenticated project reset API requires the active profile, base and expected revision. It archives the previous overlay and does not erase regular saves. If the base changed, pass the previous base identity as well. A pending checkpoint must be completed from its original device or recovered manually before reset. Full file-management and interactive conflict recovery are later milestones.

Offline play requires a previous successful online boot and available local browser storage and game assets. Browsers supporting Web Locks prevent two tabs sharing the same local project queue. Use one tab per profile on browsers without Web Locks. Sync status includes project checkpoints. A blocked or incomplete sync is not reported as successfully saved.

## Personal file management (0.5.3)

The Personal files tab is available for supported games. Edit only after closing the game on every device. The player has a Game files menu for live changes. Both editors use the same path policy and limits. A server lease reflects online sessions and expires after 50 seconds without a heartbeat. Revisions still protect offline edits. Recovery lists retained revisions and conflict copies, with export and explicit restore for the current base. Local pending project records can also be exported. A pending server checkpoint must still be completed on the originating device. Restoring personal files does not roll back save slots.

Save upload conflicts and rejected writes report the HTTP status, relative save path and the server's error, while leaving the local queue intact. Export local project files and the profile recovery ZIP before any manual recovery; do not clear browser storage or reset a pending checkpoint.
