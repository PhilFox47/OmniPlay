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

        install_surface_saving()

        def screenshot_srf():
            try:
                return original()
            except TypeError as error:
                if "screenshot() takes exactly 1 positional argument (2 given)" not in str(error):
                    raise
                return renpy.display.draw.screenshot(renpy.game.interface.surftree)

        renpy.store.screenshot_srf = screenshot_srf
        print("[OmniPlay] Legacy surface capture API available.")

    def install_surface_saving():
        # DDLC keeps a captured frame in its rollback state for later effects.
        # Use the same PNG encoder as Ren'Py's save thumbnails. The save
        # reconstructs the surface with engine and standard-library functions.
        import copy_reg
        from io import BytesIO
        import pygame_sdl2 as pygame

        class PngStream(object):
            def __init__(self, data):
                self.data = data

            def __reduce__(self):
                return BytesIO, (self.data,)

        def reduce_surface(surface):
            png = BytesIO()
            renpy.display.module.save_png(surface, png, 1)
            return renpy.display.pgrender.load_image, (PngStream(png.getvalue()), "capture.png")

        for surface_type in (pygame.Surface, renpy.display.pgrender.Surface):
            if surface_type not in copy_reg.dispatch_table:
                copy_reg.pickle(surface_type, reduce_surface)

    renpy.game.post_init.append(install_surface_capture)

    def install_animated_mask():
        effect = getattr(renpy.store, "AnimatedMask", None)
        method = getattr(effect, "render", None)
        original = getattr(method, "__func__", method)
        code = getattr(original, "__code__", None)
        if (code is None or "Render" not in code.co_names or "IMAGEDISSOLVE" not in code.co_names
                or code.co_filename.replace(chr(92), "/").rsplit("/", 1)[-1] not in ("effects.rpy", "effects.rpyc")):
            return

        from types import FunctionType

        class EffectRenpyAPI(object):
            def __getattr__(self, name):
                return getattr(renpy, name)

            def Render(self, *args, **kwargs):
                # The effect's image dissolve still controls alpha.
                if kwargs.get("opaque") is False:
                    del kwargs["opaque"]
                return renpy.Render(*args, **kwargs)

        effect_api = EffectRenpyAPI()
        original_globals = original.__globals__
        global_names = set(code.co_names) | {"__builtins__"}

        def render(self, width, height, st, at):
            # Keep current store values, with the constructor adapter visible
            # only inside this specific render method.
            namespace = {name: original_globals[name] for name in global_names if name in original_globals}
            namespace["renpy"] = effect_api
            adapted = FunctionType(code, namespace, original.__name__, original.__defaults__, original.__closure__)
            return adapted(self, width, height, st, at)

        effect.render = render
        print("[OmniPlay] Legacy animated mask render API available.")

    renpy.game.post_init.append(install_animated_mask)
