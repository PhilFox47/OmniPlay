# Installed in the legacy web engine's memory after extracting game.zip.
# Capture the previous render tree because the browser may discard its framebuffer.
init python hide:
    def install_surface_capture():
        original = getattr(renpy.store, "screenshot_srf", None)
        code = getattr(original, "__code__", None)
        if (code is None or code.co_argcount != 0
                or "screenshot" not in code.co_names
                or code.co_filename.replace(chr(92), "/").rsplit("/", 1)[-1] not in ("effects.rpy", "effects.rpyc")):
            return

        def screenshot_srf():
            try:
                return original()
            except TypeError as error:
                if "screenshot() takes exactly 1 positional argument (2 given)" not in str(error):
                    raise
                return renpy.display.draw.screenshot(renpy.game.interface.surftree)

        renpy.store.screenshot_srf = screenshot_srf
        print("[OmniPlay] Legacy surface capture API available.")

    renpy.game.post_init.append(install_surface_capture)
