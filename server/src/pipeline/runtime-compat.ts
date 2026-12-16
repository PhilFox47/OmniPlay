// Separate from the inherited web shim: these APIs must exist before a game's
// python early imports (for example 01blur.rpy and definitions.rpy).
export const RUNTIME_COMPAT_PATH = '00_omniplay_compat.rpy'
export const RUNTIME_COMPAT = `# OmniPlay compatibility for older Ren'Py APIs and browser-only capabilities.
python early:
    def _omniplay_compat():
        import sys
        if not renpy.emscripten:
            return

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
            return

        # DDLC-style desktop process detection has no meaning in a browser.
        # Limit the fallback to exact process-list queries made by splash scripts.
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

        def listing(command, caller, options):
            filename = caller.replace(chr(92), "/").rsplit("/", 1)[-1]
            if filename not in ("splash.rpy", "splash.rpyc"):
                return None
            if isinstance(command, (list, tuple)) and all(isinstance(part, str) for part in command):
                command = " ".join(command)
            if not isinstance(command, str) or command not in commands:
                return None
            if options.get("input") is not None or options.get("stdin") is not None or options.get("executable") is not None:
                return None
            text = commands[command]
            if text:
                text += "\\n"
            if options.get("text") or options.get("universal_newlines") or options.get("encoding") or options.get("errors"):
                return text
            return text.encode(options.get("encoding") or "utf-8", options.get("errors") or "strict")

        run = subprocess.run
        check_output = subprocess.check_output

        def browser_run(*args, **kwargs):
            command = args[0] if args else kwargs.get("args")
            value = listing(command, sys._getframe(1).f_code.co_filename, kwargs) if len(args) <= 1 else None
            if value is None:
                return run(*args, **kwargs)
            print("[OmniPlay] Desktop process listing unavailable; using an empty list.")
            capture = kwargs.get("capture_output", False)
            stdout = value if capture or kwargs.get("stdout") == subprocess.PIPE else None
            stderr = value[:0] if capture or kwargs.get("stderr") == subprocess.PIPE else None
            return subprocess.CompletedProcess(command, 0, stdout, stderr)

        def browser_check_output(*args, **kwargs):
            command = args[0] if args else kwargs.get("args")
            value = listing(command, sys._getframe(1).f_code.co_filename, kwargs) if len(args) <= 1 else None
            if value is None:
                return check_output(*args, **kwargs)
            print("[OmniPlay] Desktop process listing unavailable; using an empty list.")
            return value

        subprocess.run = browser_run
        subprocess.check_output = browser_check_output

    _omniplay_compat()
    del _omniplay_compat
`
