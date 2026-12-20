// Separate from the inherited web shim: these APIs must exist before a game's
// python early imports (for example 01blur.rpy and definitions.rpy).
export const RUNTIME_COMPAT_PATH = '00_omniplay_compat.rpy'
export const LEGACY_LOCAL_FILE_COMPAT = `            # Preserve the SDL stream itself, but restore the real name of
            # loose game files on older web runtimes. Only the filesystem
            # callback knows the provenance. Archives, custom callbacks and
            # progressive downloads must not acquire invented writable paths.
            import os
            filesystem_open = loader.load_from_filesystem

            def named_local_file(name):
                stream = filesystem_open(name)
                if (not isinstance(stream, loader.RWopsIO)
                        or getattr(stream, "name", None) is not None
                        or name in loader.remote_files):
                    return stream
                try:
                    path = loader.transfn(name)
                    root = os.path.realpath(renpy.config.gamedir)
                    resolved = os.path.realpath(path)
                    if resolved.startswith(root.rstrip(os.sep) + os.sep) and os.path.isfile(resolved):
                        stream.name = path
                except (AttributeError, IOError, OSError, TypeError, ValueError):
                    # An unsupported stream must keep its original behavior.
                    pass
                return stream

            callbacks = loader.file_open_callbacks
            if filesystem_open in callbacks:
                callbacks[callbacks.index(filesystem_open)] = named_local_file`

export const WEB_BYTECODE_IMPORT = `            # Ren'Py's importer looks for .py sources. Some games ship only
            # loose .pyc after OmniPlay splits their archives. Let CPython
            # validate and load those files using its normal bytecode loader.
            import os
            from importlib.machinery import PathFinder, SourcelessFileLoader

            game_root = os.path.realpath(renpy.config.gamedir)

            class GameBytecodeFinder(object):
                def find_spec(self, fullname, path=None, target=None):
                    if path is not None:
                        return None
                    spec = PathFinder.find_spec(fullname, [game_root])
                    if spec is not None and isinstance(spec.loader, SourcelessFileLoader):
                        return spec
                    return None

            # Source imports and installed Python modules keep precedence.
            # The package's normal __path__ handles imports of its children.
            sys.meta_path.append(GameBytecodeFinder())`

export const WEB_BLUR_COMPAT = `        # WebGL 1 requires constant loop limits. Only adapt simple ascending
        # sample loops in custom blur shaders, not general GLSL programs.
        import re
        import renpy.gl2.gl2shadercache as shaders
        shader_text_type = basestring if sys.version_info[0] == 2 else str
        shader_init = shaders.ShaderPart.__init__
        blur_loop = re.compile(
            r"for\\s*\\(\\s*(float|int)\\s+(offset|i)\\s*=\\s*([^;]+);"
            r"\\s*\\2\\s*(<=|<)\\s*([^;]+);\\s*(?:\\2\\s*\\+=\\s*([0-9]+(?:\\.[0-9]+)?)|\\2\\s*\\+\\+|\\+\\+\\s*\\2)\\s*\\)\\s*\\{"
        )

        number_literal = re.compile(r"^[-+]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)$")

        def shader_compat(self, name, *args, **kwargs):
            # The immediate caller is normally register_shader in the
            # engine, not the game's script. Inspect a few caller frames.
            legacy = sys.version_info[0] == 2
            frame = sys._getframe(1) if legacy else None
            blur_origin = False
            for unused in range(8):
                if frame is None:
                    break
                caller = frame.f_code.co_filename.replace(chr(92), "/").rsplit("/", 1)[-1]
                if caller in ("01blur.rpy", "01blur.rpyc"):
                    blur_origin = True
                    break
                frame = frame.f_back
            legacy_blur = legacy and (blur_origin or "blur" in name.lower() or "gaussian" in name.lower())
            if legacy_blur or name == "saga.blur":
                count = [0]
                def bounded(match):
                    kind, variable, start, compare, end, step = match.groups()
                    step = step or "1"
                    if float(step) <= 0 or (kind == "int" and "." in step):
                        return match.group(0)
                    # Avoid rewriting loops whose bounds are already
                    # literal constants. They need no compatibility fix.
                    if number_literal.match(start.strip()) and number_literal.match(end.strip()):
                        return match.group(0)
                    index = "omniplay_sample_%d" % count[0]
                    count[0] += 1
                    # Evaluate the sample coordinate using a constant-loop
                    # counter. Runtime radii still decide when to stop.
                    return ("for (int %s = 0; %s < 128; ++%s) { "
                            "%s %s = (%s) + %s(%s) * %s(%s); "
                            "if (!(%s %s (%s))) break;" %
                            (index, index, index, kind, variable, start, kind, index,
                             kind, step, variable, compare, end))
                for key in list(kwargs):
                    value = kwargs[key]
                    if key.startswith("fragment_") and isinstance(value, shader_text_type) and "texture2D" in value:
                        kwargs[key] = blur_loop.sub(bounded, value)
                if count[0]:
                    print("[OmniPlay] Bounded WebGL blur sample loops: %s (%d)" % (name, count[0]))
            return shader_init(self, name, *args, **kwargs)

        shaders.ShaderPart.__init__ = shader_compat`

// Install before the engine compiles ordinary game scripts.
export const WEB_PYTHON_SYNTAX_COMPAT = `            import re

            # Ren'Py retries such code with renpy.compat.fixes, which tokenizes it; Python 3.12's
            # tokenizer refuses 0-prefixed numbers, so that retry fails. This one fixes what the
            # error points at and tries again.
            compile_py = renpy.python.py_compile
            statement = re.compile(r"^([ \\t]*)print\\b(?![ \\t]*[(=.])[ \\t]*(.*?)[ \\t]*$", re.M)
            number = re.compile(r"(?<![\\w.])0+([0-9]+)(?![\\w.])")

            def call(m):
                body = m.group(2)
                if body.endswith(","):
                    return '%sprint(%s, end=" ")' % (m.group(1), body[:-1])
                return "%sprint(%s)" % (m.group(1), body)

            def fix(source, e, first):
                msg = str(e.msg)
                if "print" in msg:
                    return statement.sub(call, source)
                if "leading zeros" in msg and e.lineno is not None and e.offset:
                    lines = source.split("\\n")
                    i = e.lineno - first
                    if 0 <= i < len(lines):
                        line = lines[i]
                        near = [n for n in number.finditer(line) if abs(n.start() - (e.offset - 1)) <= 2]
                        m = near[0] if near else None
                        if m:
                            digits = m.group(1)
                            # 010 was octal in Python 2.
                            literal = "0o" + digits if re.match(r"^[0-7]+$", digits) else digits.lstrip("0") or "0"
                            lines[i] = line[: m.start()] + literal + line[m.end() :]
                            return "\\n".join(lines)
                return None

            def py_compile(source, mode, *args, **kwargs):
                try:
                    return compile_py(source, mode, *args, **kwargs)
                except SyntaxError as e:
                    if not isinstance(source, str):
                        raise
                    error = e
                first = getattr(source, "linenumber", None) or kwargs.get("lineno") or (args[1] if len(args) > 1 else 1)
                fixed = source
                for _ in range(50):
                    attempt = fix(str(fixed), error, first)
                    if attempt is None or attempt == str(fixed):
                        raise error
                    try:
                        fixed = type(source)(attempt, source.filename, source.linenumber)
                    except Exception:
                        fixed = attempt
                    try:
                        return compile_py(fixed, mode, *args, **kwargs)
                    except SyntaxError as e:
                        error = e
                raise error

            renpy.python.py_compile = py_compile`

export const RUNTIME_COMPAT = `# OmniPlay compatibility for older Ren'Py APIs and browser-only capabilities.
python early:
    def _omniplay_compat():
        import sys
        if not renpy.emscripten:
            return

${WEB_BLUR_COMPAT}

        if sys.version_info[0] == 3:
${WEB_BYTECODE_IMPORT}
${WEB_PYTHON_SYNTAX_COMPAT}

        if sys.version_info[0] == 2:
            import renpy.display.accelerator as accelerator
            import renpy.substitutions as substitutions
            import string

            # Ren'Py's module importer decodes source before compiling it.
            # CPython 2 rejects a coding cookie in an already decoded string.
            # Retry only that specific error with the original file bytes so
            # Python itself honors the declared encoding (including non-UTF8).
            import __builtin__
            import renpy.loader as loader
            original_compile = getattr(loader, "compile", __builtin__.compile)

            def compile_module(source, filename, mode, *args, **kwargs):
                try:
                    return original_compile(source, filename, mode, *args, **kwargs)
                except SyntaxError as error:
                    if (mode != "exec" or not isinstance(source, unicode)
                            or not filename.endswith(".py")
                            or error.msg != "encoding declaration in Unicode string"):
                        raise
                    stream = loader.load(filename)
                    try:
                        raw = stream.read()
                    finally:
                        stream.close()
                    code = original_compile(raw, filename, mode, *args, **kwargs)
                    print("[OmniPlay] Compiled declared-encoding module: %s" % filename)
                    return code

            loader.compile = compile_module

${LEGACY_LOCAL_FILE_COMPAT}

            # Desktop Rich Presence uses native Discord IPC. Provide the public
            # lifecycle API of the bundled discord_rpc.py library in its offline
            # state, without importing the native transport or simulating fcntl.
            if ("discord_rpc" not in sys.modules
                    and loader.loadable("python-packages/discord_rpc/__init__.py")
                    and loader.loadable("python-packages/discord_rpc/connection/ipc.py")):
                import types
                # Python 2 ModuleType requires a byte-string name even with unicode_literals.
                rpc = types.ModuleType(b"discord_rpc")
                rpc.__doc__ = "Desktop Discord Rich Presence is unavailable in the browser."
                def offline_rpc(*args, **kwargs):
                    return None
                for name in ("initialize", "shutdown", "run_callbacks",
                             "update_connection", "update_presence", "clear_presence", "respond", "register_game"):
                    setattr(rpc, name, offline_rpc)
                sys.modules["discord_rpc"] = rpc
                print("[OmniPlay] Desktop Discord Rich Presence disabled in browser.")

            # Ren'Py 7.6 moved transform rendering into RenderTransform.
            # Do not call Transform.render: games may have replaced that method.
            if not hasattr(accelerator, "transform_render") and hasattr(accelerator, "RenderTransform"):
                def transform_render(self, width, height, st, at):
                    if st + self.st_offset <= self.st:
                        self.st_offset = self.st - st
                    if at + self.at_offset <= self.at:
                        self.at_offset = self.at - at
                    self.st = st = st + self.st_offset
                    self.at = at = at + self.at_offset
                    self.state.available_width = width
                    self.state.available_height = height
                    self.update_state()
                    return accelerator.RenderTransform(self).render(width, height, st, at)

                accelerator.transform_render = transform_render
                print("[OmniPlay] Legacy transform rendering API available.")

            # Legacy Text subclasses (including FancyText) explicitly finish
            # their own typewriter animations. Restore the removed entry
            # point, but let the current Text.event dispatch the callback.
            # Running game callbacks directly inside render is unsafe.
            import renpy.text.text as text_module
            if not hasattr(text_module.Text, "call_slow_done"):
                def call_slow_done(self, st):
                    self.slow = False
                    if self.slow_done is not None:
                        renpy.game.interface.timeout(0)

                text_module.Text.call_slow_done = call_slow_done
                print("[OmniPlay] Legacy slow text completion API available.")

            # Expose the old Formatter contract without replacing the default
            # interpolator. Only games that install a subclass opt into it.
            if not hasattr(substitutions, "Formatter") and hasattr(substitutions, "parse") and hasattr(substitutions, "convert"):
                class LegacyFormatter(string.Formatter):
                    def parse(self, value):
                        for literal, field, conversion, spec in substitutions.parse(value):
                            yield literal, field, spec or "", conversion

                    def vformat(self, value, args, kwargs):
                        previous = getattr(self, "_omniplay_scope", None)
                        self._omniplay_scope = kwargs
                        try:
                            return string.Formatter.vformat(self, value, args, kwargs)
                        finally:
                            self._omniplay_scope = previous

                    def convert_field(self, value, conversion):
                        if not conversion:
                            return value
                        return substitutions.convert(value, conversion, self._omniplay_scope)

                interpolate = substitutions.interpolate

                def legacy_interpolate(value, scope):
                    formatter = substitutions.formatter
                    if isinstance(formatter, LegacyFormatter):
                        return formatter.vformat(value, (), scope)
                    return interpolate(value, scope)

                substitutions.Formatter = LegacyFormatter
                substitutions.interpolate = legacy_interpolate
                print("[OmniPlay] Legacy text formatter API available.")
            # Old games reassign named styles at runtime (for example
            # style.window = style.window_monika). Ren'Py's language restore
            # mutates the object for each name, which can create a parent cycle
            # when two names now point to the same object. Split aliases only
            # when the saved style graph had distinct definitions.
            style_module = renpy.style
            restore_styles = style_module.restore

            def restore_named_styles(backup):
                styles = style_module.styles
                for name, saved in backup.items():
                    current = styles.get(name)
                    if current is None:
                        continue
                    canonical = current.__getstate__()["name"]
                    if canonical is None or canonical == name or canonical not in backup:
                        continue
                    if saved == backup[canonical]:
                        continue
                    if styles.get(canonical) is not current:
                        continue
                    styles[name] = style_module.Style(None, name=name)
                    print("[OmniPlay] Restored independent style: %s" % (name,))
                return restore_styles(backup)

            style_module.restore = restore_named_styles

            # MAS's mas_utils uses ctypes only to hold unsigned-byte bitfields
            # and nested structures in its integer/float packing helpers.
            # Do not advertise a global ctypes module or emulate native memory.
            import types
            native_import = __builtin__.__import__
            class UnsignedByte(object):
                pass

            class PackedFields(object):
                def __init__(self):
                    if getattr(type(self), "_pack_", None) != 1:
                        raise TypeError("Only explicitly packed fields are supported")
                    for field in self._fields_:
                        name, kind = field[:2]
                        if kind is UnsignedByte and len(field) == 3 and 1 <= field[2] <= 8:
                            setattr(self, name, 0)
                        elif len(field) == 2 and isinstance(kind, type) and issubclass(kind, PackedFields):
                            setattr(self, name, kind())
                        else:
                            raise TypeError("Unsupported packed field layout")

                def __setattr__(self, name, value):
                    for field in self._fields_:
                        if field[0] != name:
                            continue
                        kind = field[1]
                        if kind is UnsignedByte and len(field) == 3:
                            if not isinstance(value, (int, long)):
                                raise TypeError("Packed bitfield requires an integer")
                            value &= (1 << field[2]) - 1
                        elif len(field) == 2 and isinstance(kind, type) and issubclass(kind, PackedFields):
                            if not isinstance(value, kind):
                                raise TypeError("Invalid nested packed structure")
                            copied = kind()
                            for nested in kind._fields_:
                                setattr(copied, nested[0], getattr(value, nested[0]))
                            value = copied
                        else:
                            raise TypeError("Unsupported packed field layout")
                        object.__setattr__(self, name, value)
                        return
                    raise AttributeError(name)

            packed_ctypes = types.ModuleType(b"ctypes")
            packed_ctypes.c_ubyte = UnsignedByte
            packed_ctypes.BigEndianStructure = PackedFields

            def import_compat(name, globals=None, locals=None, fromlist=(), level=-1):
                if (name == "ctypes" and globals is not None
                        and globals.get("__name__") == "store.mas_utils"
                        and not fromlist
                        and sys._getframe(1).f_code.co_filename.replace(chr(92), "/").rsplit("/", 1)[-1] in ("definitions.rpy", "definitions.rpyc")):
                    try:
                        return native_import(name, globals, locals, fromlist, level)
                    except ImportError:
                        print("[OmniPlay] Using Python packed fields for mas_utils (no native ctypes).")
                        return packed_ctypes
                return native_import(name, globals, locals, fromlist, level)

            __builtin__.__import__ = import_compat

            return

        # The modern DDLC template groups native iOS/Android under mobile.
        # Emscripten also sets mobile, but its assets are assembled already.
        # Adapt only the recognized template branch, even for compiled scripts,
        # without changing global platform flags or skipping the disclaimer.
        def install_ddlc_web_splash():
            for node in renpy.game.script.namemap.values():
                if not isinstance(node, renpy.ast.If):
                    continue
                filename = "/" + node.filename.replace(chr(92), "/").lstrip("/")
                if not filename.endswith(("/game/definitions/splash.rpy", "/game/definitions/splash.rpyc")):
                    continue
                for index, (condition, block) in enumerate(node.entries):
                    if condition.strip() != "renpy.mobile" or not block:
                        continue
                    guard = block[0]
                    if not isinstance(guard, renpy.ast.If) or not guard.entries:
                        continue
                    check, failure = guard.entries[0]
                    if check.strip() != "not renpy.android" or len(failure) != 1:
                        continue
                    statement = failure[0]
                    if not isinstance(statement, renpy.ast.Python):
                        continue
                    source = statement.code.source or ""
                    if ("raise NotImplementedError" not in source
                            or "DDLC mods are not supported on iOS devices." not in source):
                        continue
                    node.entries[index] = ("renpy.mobile and not renpy.emscripten", block)
                    print("[OmniPlay] DDLC native-mobile startup guard excluded the browser.")

        renpy.game.post_init.append(install_ddlc_web_splash)

        # DDLC-style desktop process detection has no meaning in a browser.
        # Limit the fallback to documented desktop capability queries from
        # splash scripts and the modern DDLC template's two identity helpers.
        # Never simulate arbitrary subprocess execution or access host processes.
        import subprocess
        commands = {
            "ps -A --format cmd": "CMD",
            "ps -A -o command": "COMMAND",
            "ps -A -o comm": "COMMAND",
            "ps -A -o cmd": "CMD",
            "ps -e -o comm": "COMMAND",
            "ps -eo comm": "COMMAND",
            "ps -A": "PID TTY TIME CMD",
            "ps -ax": "PID TTY STAT TIME COMMAND",
            "ps aux": "USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND",
            "wmic process get Description": "Description",
            "powershell (Get-Process).ProcessName": "",
            "tasklist": "Image Name PID Session Name Session# Mem Usage",
        }

        def desktop_query(command, caller, options):
            filename = "/" + caller.f_code.co_filename.replace(chr(92), "/").lstrip("/")
            splash = filename.rsplit("/", 1)[-1] in ("splash.rpy", "splash.rpyc")
            template = filename.endswith("/game/definitions/py/core_ren.py")
            core = template and caller.f_code.co_name == "get_process_list"
            identity = template and caller.f_code.co_name == "get_user_account_name"
            if not (splash or core or identity):
                return None
            if isinstance(command, (list, tuple)) and all(isinstance(part, str) for part in command):
                command = " ".join(command)
            extra = {
                "ps -eo pid,comm": "PID COMMAND",
                "ps -eo pid,command": "PID COMMAND",
                "ps -eo comm=": "",
                "ps -A -o comm=": "",
                "ps -A -o pid,comm": "PID COMMAND",
                "ps -ef": "UID PID PPID C STIME TTY TIME CMD",
                "ps -e": "PID TTY TIME CMD",
                "tasklist /FO CSV /NH": "",
                "tasklist /fo csv /nh": "",
            } if core else {}
            if options.get("input") is not None or options.get("stdin") is not None or options.get("executable") is not None:
                return None
            if identity:
                # The template returns None when stdout is empty. Never expose
                # an OmniPlay account name or a server/browser host identity.
                if command not in ("whoami", "id -un"):
                    return None
                text = ""
            else:
                if not isinstance(command, str) or (command not in commands and command not in extra):
                    if core:
                        print("[OmniPlay] Unrecognized desktop process listing: %r" % (command,))
                    return None
                text = commands.get(command, extra.get(command))
            if text:
                text += "\\n"
            if options.get("text") or options.get("universal_newlines") or options.get("encoding") or options.get("errors"):
                return text
            return text.encode(options.get("encoding") or "utf-8", options.get("errors") or "strict")

        run = subprocess.run
        check_output = subprocess.check_output

        def browser_run(*args, **kwargs):
            command = args[0] if args else kwargs.get("args")
            value = desktop_query(command, sys._getframe(1), kwargs) if len(args) <= 1 else None
            if value is None:
                return run(*args, **kwargs)
            print("[OmniPlay] Desktop capability unavailable; using the browser-safe result.")
            capture = kwargs.get("capture_output", False)
            stdout = value if capture or kwargs.get("stdout") == subprocess.PIPE else None
            stderr = value[:0] if capture or kwargs.get("stderr") == subprocess.PIPE else None
            return subprocess.CompletedProcess(command, 0, stdout, stderr)

        def browser_check_output(*args, **kwargs):
            command = args[0] if args else kwargs.get("args")
            value = desktop_query(command, sys._getframe(1), kwargs) if len(args) <= 1 else None
            if value is None:
                return check_output(*args, **kwargs)
            print("[OmniPlay] Desktop capability unavailable; using the browser-safe result.")
            return value

        subprocess.run = browser_run
        subprocess.check_output = browser_check_output

    _omniplay_compat()
    del _omniplay_compat
`
