# Total conversions in OmniPlay 0.5.4

## Install a DDLC mod

1. Add your own original Doki Doki Literature Club PC ZIP to Add games. A standard PC archive with the original audio, fonts, images and scripts RPAs, four character files and Ren'Py runtime is recognized as a base candidate. This is a structural check, not publisher authentication. No original assets are downloaded or distributed by OmniPlay.
2. Upload the mod archive or copy it to the downloads folder. Open Install or the archive's action menu, then choose Install as DDLC mod.
3. Choose the original archive. Automatic detection uses a mod's own runtime or loose full scripts for asset inheritance, and a replacement scripts.rpa without a runtime for classic overlay. Select an explicit method if the mod instructions differ. Use the runtime override only when necessary.
4. Install as a new separate game. The mod appears in the library, with its own artwork, game time, metadata, saves and personal files.

The existing Ren'Py web importer receives a virtual combined archive. The original archives and installed base are not modified. The mod's entries win, including packed resources. Classic overlays preserve untouched original scripts, while the own-scripts method inherits only the three original resource archives and character data, not the original script archive. Legacy mods also inherit the original loose singleton.py helper when they do not supply their own copy; the browser compatibility patch adapts it during assembly. Old saves, firstrun and caches are excluded. Both archives are retained, and deletion of archives needed by a conversion is refused. Reinstall uses the stored method and original SHA-256. An update uses a new mod archive with the same base. A changed base needs a new installation.

An installed mod does not need the base game installed. Each mod has isolated saves by account, installation and Python generation, including MultiPersistent. Account security keys are intentionally shared. Full server backups and profile recovery ZIPs include profile storage. The normal save-slot export is not a full project or MultiPersistent backup.

This initial implementation targets DDLC. Flat archives and archives containing a game folder are supported when their project root is unambiguous. Mods needing a special install script, arbitrary changes to the Ren'Py runtime, native Python packages or other unsupported browser features may need further compatibility work. An installation succeeding does not prove that the entire mod is playable. Automatic detection is heuristic and does not guarantee every third-party mod's intended installation method.
