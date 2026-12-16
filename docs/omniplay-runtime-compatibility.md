# Ren'Py browser compatibility (OmniPlay 0.5.5)

A new early script is added during PC project assembly. Reinstall an existing game to receive it. Original archives and saves are not changed.

- Ren'Py 7.8: the old accelerator transform_render API delegates to RenderTransform with normal timing, available dimensions, state updates and actual rendering. No replacement of game-specific shaders.
- Ren'Py 7.8: restore the old Formatter interface using the current parser and conversion rules; custom formatter subclasses can opt into legacy interpolation. Ordinary games retain the default interpolation path.
- Ren'Py 8: known process-list commands from splash scripts return an empty listing (with the expected header and text/bytes type). No host process access. Other commands still fail. The exact Interaction release script has not been inspected.
- Browser smoke fixtures exercise early imports, a rendered blur scene, custom field substitution, process-list results and refusal of unknown commands.
- Respect an explicit config.save = False: skip OmniPlay-created quick saves and autosaves, show the game's disabled-save capability in the player menu, and continue synchronizing existing persistent data and personal project files. Existing slots are retained. The browser test exercises a game that disables saves.
- Ren'Py 7.8: during restoration of a named style backup, separate runtime aliases when the backup contains distinct definitions. This prevents mutating one shared object into its own parent during the language rebuild on load. The synthetic browser fixture reproduces the alias and rebuild; the actual Blue Skies archive is not available in CI.
- Known open items: verify Blue Skies native in-game load with its existing saves. I Am Monika intentionally appears to omit native saves, but its exact configuration is unverified; no save capability inference from a directory name. Full MAS compatibility remains unverified.

Real mod archives are not redistributed or used in CI. The tests reproduce the observed API patterns with synthetic fixtures.

- Legacy Python module imports retry the exact Unicode coding-declaration error using original archive bytes, preserving the declared source encoding. All other syntax errors still propagate.
- The bundled `discord_rpc` package with its native `connection/ipc.py` transport is exposed as an offline Rich Presence lifecycle API on Python 2 web builds. No Discord connection, no native IPC, and no global `fcntl` emulation. Real releases may use additional unsupported RPC features.
- The legacy browser fixture exercises UTF-8 and Latin-1 coding declarations and offline Discord lifecycle calls. Blue Skies native in-game loading and Interaction save/resume have now passed user testing.

- On legacy browser runtimes, bound simple ascending texture-sampling loops in custom blur shaders to 128 iterations, preserving dynamic termination for supported radii. Larger sample counts are capped; arbitrary shader code is not rewritten. The exact Exit Music Redux release shader has not been inspected.
- MAS `store.mas_utils` can use a scoped Python implementation of its packed unsigned-byte bitfields and nested value objects when ctypes is unavailable. It does not expose a global ctypes module, native buffers, binary serialization, DLL calls or memory access. Other callers still receive the original ImportError. The browser fixture checks field defaults, bit masks, nested value copying and a dynamic blur loop.

- Detect legacy Gaussian shaders by name and the actual calling script rather than the immediate engine registration frame. The regression fixture now uses a Gaussian shader name and the postfix increment form. The exact Exit Music Redux archive is still unverified.
- Recognize MAS's legacy script layout and retain the verified original scripts.rpa name even in assets mode, filtering out original scripts. Existing assets-mode installations retain their project identity and other mods retain the existing three-archive behavior. No pending checkpoints or saves are discarded.

- MAS assets conversions retain the original GUI script if not replaced by the mod, while continuing to omit original story scripts. The source metadata parser recognizes qualified renpy.config assignments, with a scoped MAS save-directory fallback for older compiled scripts. Reinstall keeps the same project identity and save profile; no pending checkpoint is discarded.

- Preserve loose as well as archived original GUI definitions for MAS. The GUI regression fixture now follows the original GUI init offset (-2) and the MAS screens init offset (-1), invokes gui.init, and checks file availability and the initialized color rather than only archive names.

- Legacy conversions referencing DDLC's scene transition and tear screen can inherit the corresponding transforms and effects scripts from the selected base, without replacing mod-provided helpers or importing vanilla story scripts. Modern process detection recognizes the game/definitions/py/core_ren.py get_process_list caller and common read-only listing commands. Unknown commands remain unsupported. The actual mod archives were not available to inspect.

- Legacy replacement chapter layouts inherit the complete bounded visual effects library (effects, transforms, glitchtext) based on script inventory, including compiled and packed chapters, rather than individual references in the first source file. The mod's scripts take precedence. No original story scripts are added in assets mode.
- The old DDLC screenshot helper adapts the changed GL2 surface-capture signature at its shared boundary, using the previous render tree. The fixture captures a real surface, crops and renders it, and exercises glitch text. This is not a complete old renderer emulation.
- The modern DDLC template's identity helper returns its documented unavailable value on web through empty output for its exact whoami and id -un calls, without using the server or OmniPlay account identity. The template source matches the reported function names and line numbers. Unknown commands remain unsupported.

- Modern DDLC template startup: after script loading, adapt the exact native-mobile splash branch that raises the known iOS error so Emscripten skips native platform setup. Works on loaded source or compiled ASTs without changing renpy.mobile, renpy.android or the disclaimer. The synthetic browser fixture checks story entry and an unrelated mobile condition; the actual mod archive remains untested.

- Ren'Py 7 web loose-file compatibility: add the resolved local game path to the original SDL RWopsIO stream when its name is missing. Do not change archive streams, remote assets, custom loader callbacks or the project file synchronization policy. The synthetic first-run fixture creates a marker, reopens it through renpy.file, appends through its real path and checks retention across reinstall. Relapse itself requires a fresh user test.

- Ren'Py 7 legacy Text subclasses can call the removed call_slow_done(st) method again. It ends the slow animation and requests an immediate event, leaving callback dispatch and clearing to the current engine rather than executing game callbacks in render. Existing methods and ordinary text rendering are unchanged. A synthetic browser fixture exercises the inherited method from a rendered subclass and checks exactly one callback. The FancyText upstream source matches the reported line, but the actual mod archive remains untested.

- DDLC conversions using either Python generation inherit the original loose singleton.py source when the mod does not supply it. The recognized desktop file lock is bypassed on both browser runtimes. The modern conversion fixture imports the real inherited fixture module in python early and requires story entry. Night Rain's archive has not been inspected.
