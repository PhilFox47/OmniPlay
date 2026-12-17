# Installed through the existing Ren'Py JS/Python bridge, after initialization.
# Keep this compatible with both Python 2.7 and 3.x. No game script or save is
# modified. Unsupported loader shapes retain the original engine behavior.
def _omniplay_install_asset_prediction():
    import os
    import json
    import time
    import unicodedata
    from collections import OrderedDict
    import renpy
    import emscripten
    from renpy import loader, webloader
    from renpy.display import im, predict

    # Ren'Py 8 uses //game; POSIX abspath preserves a double leading slash.
    if not renpy.emscripten or os.path.abspath(renpy.config.gamedir).lstrip("/") != "game":
        return False

    cache = im.cache
    if getattr(cache, "_omniplay_asset_prediction", False):
        return True

    if not all(hasattr(loader, attr) for attr in (
            "remote_files", "file_open_callbacks", "load_from_remote_file",
            "load_from_filesystem", "get_prefixes", "loadable_core", "lower_map")):
        return False
    if not all(hasattr(webloader, attr) for attr in ("XMLHttpRequest", "to_unlink")):
        return False
    if not all(hasattr(cache, attr) for attr in ("get", "preload_image", "added", "cache")):
        return False
    if not isinstance(loader.remote_files, dict):
        return False

    remote = loader.load_from_remote_file
    callbacks = loader.file_open_callbacks
    if remote not in callbacks:
        return False

    def js_int(method, *args):
        return emscripten.run_script_int("window.__renplayAssetStreaming.%s(%s)" % (
            method, ",".join(json.dumps(arg, ensure_ascii=True) for arg in args)))

    def is_image(name):
        return loader.remote_files.get(name, {}).get("type") == "image"

    def resolve(name):
        # Match the native loader's search order, translation and case folding.
        # Avoid speculative work for games with custom file-open semantics.
        if renpy.config.file_open_callback or renpy.config.force_archives:
            return None
        name = name.lstrip("/")
        for prefix in loader.get_prefixes(directory="images"):
            candidate = prefix + name
            candidate = loader.lower_map.get(unicodedata.normalize("NFC", candidate.lower()), candidate)
            if loader.loadable_core(candidate):
                if is_image(candidate) and not os.path.isfile(os.path.join(renpy.config.gamedir, candidate)):
                    return candidate
                return None
        return None

    original_get = cache.get
    original_preload = cache.preload_image
    original_texture = getattr(cache, "preload_texture", None)
    original_xhr = webloader.XMLHttpRequest
    pending = OrderedDict()
    prediction_depth = [0]

    def predicting_now():
        return bool(prediction_depth[0] or predict.predicting)

    # Dynamic expressions can bypass statement prediction. Once a layer
    # is used, check the manifest for a small alphabetic series in the same
    # subfolder. Never walk the game or request guessed filenames.
    variants_enabled = emscripten.run_script_int("window.__renplayAssetStreaming.variantsEnabled")
    seen_groups = set()

    def observe(path):
        if not variants_enabled or renpy.config.predict_statements <= 0:
            return
        if renpy.config.file_open_callback or renpy.config.force_archives:
            return
        directory, _, filename = path.rpartition("/")
        if "/" not in directory or not directory.lower().startswith("images/"):
            return
        stem, _, ext = filename.rpartition(".")
        if ext.lower() not in ("png", "webp", "avif") or len(stem) != 1 or not ("a" <= stem.lower() <= "z"):
            return
        group = (directory, ext, stem.isupper())
        if group in seen_groups or len(seen_groups) >= 32:
            return
        seen_groups.add(group)
        alphabet = "abcdefghijklmnopqrstuvwxyz"
        if stem.isupper():
            alphabet = alphabet.upper()
        paths = []
        for letter in alphabet:
            name = directory + "/" + letter + "." + ext
            if name != path and is_image(name) and not os.path.isfile(os.path.join(renpy.config.gamedir, name)):
                paths.append(name)
        if len(paths) >= 2:
            js_int("variants", paths)

    def preload(image):
        # Ask Ren'Py first, preserving its cache and prediction rules.
        try:
            already_added = image in cache.added
        except Exception:
            already_added = True
        result = original_preload(image)
        try:
            if already_added or not isinstance(image, im.ImageBase) or type(image).__module__ != im.__name__:
                return result
            current = cache.cache.get(image)
            if current is not None and current.texture is not None:
                return result
            names = []
            for name in image.predict_files():
                path = resolve(name)
                if path is not None and path not in names:
                    names.append(path)
                    js_int("warm", path, getattr(cache, "time", 0))
                    if len(names) >= 8:
                        break
            if names:
                pending[image] = names
                while len(pending) > max(128, target):
                    pending.popitem(last=False)
        except Exception:
            # Prediction is optional, including on custom image implementations.
            pass
        return result

    def preload_texture(image):
        # The web engine otherwise decodes, scales and uploads a placeholder
        # while predicting, then invalidates dependent renders on completion.
        # Leave the image uncached until a later prediction or real use.
        try:
            names = pending.get(image)
            if names and js_int("warming", names):
                return
        except Exception:
            pass
        return original_texture(image)

    def get(image, predict=False, *args, **kwargs):
        # Native prediction can decode derived images recursively. Keep that
        # whole operation low priority, while promoting the first real use
        # even if Ren'Py already cached a placeholder texture.
        if predict:
            prediction_depth[0] += 1
        try:
            if not predicting_now():
                try:
                    for path in pending.pop(image, ()):
                        observe(path)
                        emscripten.run_script("window.__renplayAssetStreaming.promote(%s)" % json.dumps(path, ensure_ascii=True))
                except Exception:
                    pass
            return original_get(image, predict, *args, **kwargs)
        finally:
            if predict:
                prediction_depth[0] -= 1

    def from_remote(name):
        # This callback is reached only after the normal filesystem, archive
        # and custom callbacks. Satisfy a hit synchronously, before Image.load
        # would catch DownloadNeeded and decode a pixelated placeholder.
        if is_image(name) and not renpy.config.force_archives:
            try:
                visible = not predicting_now()
                if visible:
                    try:
                        observe(name)
                    except Exception:
                        pass
                if js_int("restore", name, visible):
                    stream = loader.load_from_filesystem(name)
                    if stream is not None:
                        # Keep the engine's own expiry mechanism for MEMFS.
                        webloader.to_unlink[os.path.join(renpy.config.gamedir, name)] = time.time()
                        return stream
            except Exception:
                pass
        return remote(name)

    class ImageRequest(object):
        def __init__(self, request_id):
            self.id = request_id

        def __del__(self):
            try:
                emscripten.run_script("window.__renplayAssetStreaming.release(%d)" % self.id)
            except Exception:
                pass

        @property
        def readyState(self):
            return emscripten.run_script_int("window.__renplayAssetStreaming.status(%d).readyState" % self.id)

        @property
        def status(self):
            return emscripten.run_script_int("window.__renplayAssetStreaming.status(%d).status" % self.id)

        @property
        def statusText(self):
            return emscripten.run_script_string("window.__renplayAssetStreaming.status(%d).statusText" % self.id)

    def image_request(path):
        if is_image(path) and not renpy.config.force_archives:
            try:
                request_id = js_int("request", path, not predicting_now())
                if request_id >= 0:
                    return ImageRequest(request_id)
            except Exception:
                pass
        return original_xhr(path)

    # Both supported runtimes default to 32. Respect other game settings,
    # including disabled prediction, rather than overriding every title.
    target = emscripten.run_script_int("window.__renplayAssetStreaming.depth")
    if target not in (32, 48, 64, 160, 256):
        return False

    at = callbacks.index(remote)
    old_depth = renpy.config.predict_statements
    try:
        callbacks[at] = from_remote
        webloader.XMLHttpRequest = image_request
        cache.get = get
        cache.preload_image = preload
        if callable(original_texture):
            cache.preload_texture = preload_texture
        if old_depth == 32:
            renpy.config.predict_statements = target
        cache._omniplay_asset_prediction = True
    except Exception:
        callbacks[at] = remote
        webloader.XMLHttpRequest = original_xhr
        cache.get = original_get
        cache.preload_image = original_preload
        if callable(original_texture):
            cache.preload_texture = original_texture
        renpy.config.predict_statements = old_depth
        return False
    return True


result = _omniplay_install_asset_prediction()
del _omniplay_install_asset_prediction
