/**
 * A script added to every build: stand-ins for what desktop games expect and
 * a browser does not have. It runs as `python early`, before any game code.
 *
 * - ssl: the web build has no _ssl, so a game that imports ssl at init (news
 *   feeds, update checks) crashes on start. A stand-in module makes the import
 *   work and every use fail like being offline, which such games handle.
 * - threads: they cannot start. A thread of the game's own (its target or
 *   class comes from the store) that fails to start counts as finished
 *   instead of raising; Ren'Py's own threads are left alone.
 * - socket.AF_UNIX: missing in the browser's Python; Discord status libraries
 *   use it to look for Discord and handle not finding it.
 * - urllib3: Ren'Py's engine bundles it and on the web (sys.platform is emscripten) it
 *   loads urllib3.contrib.emscripten, which needs Pyodide's js module. A stand-in whose
 *   inject_into_urllib3() does nothing keeps the ordinary socket code, so `import requests`
 *   works and a request fails like being offline.
 * - __builtin__: Python 2's name for the builtins module, which games made for Ren'Py 7
 *   import. It is the same module under its old name.
 * - old import hooks: libraries games bundle (six in old requests) register
 *   finders with only find_module(), which Python 3.12 no longer calls.
 * - Python 2 syntax: games made for Ren'Py 7 (Python 2) can have print
 *   statements and 0-prefixed numbers in their Python, which Ren'Py 8
 *   compiles as Python 3. Code that fails for those reasons is fixed where the
 *   error points and compiled again.
 */
export const WEB_COMPAT_PATH = 'renplay_web.rpy'

export const WEB_COMPAT = `# Added by Renplay to the browser build: stand-ins for what a desktop game
# expects and a browser does not have. https://github.com/renplay-org/renplay

python early:

    def _renplay_web_compat():
        import sys
        import threading
        import types

        # The legacy engine already runs Python 2.7; do not install Python 3
        # syntax, importlib, or builtins compatibility hooks there.
        if not renpy.emscripten:
            return

        if sys.version_info[0] < 3:
            # Some Ren'Py 6 games check only the minor version to choose
            # their GL transition. On 7.8 this selects the obsolete renderer.
            # Answer only the known legacy capability probe, never change the
            # engine's real version, tuple, or Render class.
            original_version = renpy.version
            if callable(original_version):
                reported = [False]

                def legacy_version(tuple=False):
                    actual = original_version(tuple)
                    if not tuple:
                        code = sys._getframe(1).f_code
                        filename = code.co_filename.replace(chr(92), "/").rsplit("/", 1)[-1]
                        if (code.co_name == "is_glrenpy" and filename in ("ui_code.rpy", "ui_code.rpyc")
                                and 10 in code.co_consts and 1 in code.co_consts and "." in code.co_consts
                                and "split" in code.co_names and "version" in code.co_names):
                            if not reported[0]:
                                print("[OmniPlay] Using the GL path for a legacy minor-version renderer probe.")
                                reported[0] = True
                            return "Ren'Py 6.99.12"
                    return actual

                renpy.version = legacy_version
            return

        try:
            import ssl
        except ImportError:
            class SSLError(OSError):
                pass

            def unavailable(*args, **kwargs):
                raise SSLError("TLS is not available in the browser")

            # Libraries read constants at import: features are off, numbers 0.
            def missing(name):
                if name.startswith("__"):
                    raise AttributeError(name)
                if name.startswith("HAS_"):
                    return False
                if name == "OPENSSL_VERSION":
                    return ""
                if name == "OPENSSL_VERSION_INFO":
                    return (0, 0, 0, 0, 0)
                if name[:1].isupper() and (name.isupper() or "_" in name):
                    return 0
                return unavailable

            stub = types.ModuleType("ssl")
            stub.SSLError = SSLError
            stub.SSLContext = unavailable
            stub.create_default_context = unavailable
            stub.wrap_socket = unavailable
            stub.__getattr__ = missing
            sys.modules["ssl"] = stub

        # urllib3 2.x injects a Pyodide-only backend on emscripten, and that needs Pyodide's js.
        emscripten = types.ModuleType("urllib3.contrib.emscripten")
        emscripten.inject_into_urllib3 = lambda: None
        emscripten.extract_from_urllib3 = lambda: None
        sys.modules["urllib3.contrib.emscripten"] = emscripten

        # Python 2's name for builtins: games made for Ren'Py 7 import it.
        import builtins
        sys.modules.setdefault("__builtin__", builtins)

        start = threading.Thread.start

        def start_or_skip(self):
            try:
                start(self)
            except RuntimeError:
                target = getattr(self, "_target", None)
                owner = target if target is not None else type(self)
                if not getattr(owner, "__module__", "").startswith("store"):
                    raise
                self.is_alive = lambda: False
                self.join = lambda timeout=None: None
                print("Renplay: threads do not run in the browser, skipped %r" % (owner,))

        threading.Thread.start = start_or_skip

        import re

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

        renpy.python.py_compile = py_compile

        # Import hooks with only find_module() (six before 1.16, bundled with old requests and
        # urllib3) stopped working in Python 3.12, and Ren'Py 8.5 runs 3.12. This finder asks
        # them the old way.
        import importlib.util

        class LegacyFinders(object):
            def find_spec(self, fullname, path=None, target=None):
                for finder in list(sys.meta_path):
                    if finder is self or hasattr(finder, "find_spec") or not hasattr(finder, "find_module"):
                        continue
                    try:
                        loader = finder.find_module(fullname, path)
                    except Exception:
                        loader = None
                    if loader is not None:
                        return importlib.util.spec_from_loader(fullname, loader)
                return None

        sys.meta_path.insert(0, LegacyFinders())

        # Discord status libraries look for Discord over a Unix socket; on a PC without
        # Discord that fails and they carry on. Here the constant is missing altogether.
        import socket

        if not hasattr(socket, "AF_UNIX"):
            socket.AF_UNIX = 1

        # connect_ex() returns an error number, which such libraries check; here some
        # failures (an unknown address family) raise instead.
        import errno

        connect_ex = socket.socket.connect_ex

        def connect_ex_or_errno(self, address):
            try:
                return connect_ex(self, address)
            except OSError as e:
                return e.errno or errno.ECONNREFUSED

        socket.socket.connect_ex = connect_ex_or_errno

    _renplay_web_compat()
    del _renplay_web_compat
`

// The old tendo-style singleton library uses OS locks to prevent a second
// desktop process. A web game has its own Emscripten filesystem per frame.
// Do not emulate fcntl globally or claim cross-tab locking. Preserve the
// original library and only bypass its constructor on the web.
export function webSingletonSource(source: string): string | null {
  if (source.includes('# OmniPlay browser singleton compatibility')) return null
  if (!/^class SingleInstance(?:\(object\))?:[ \t]*\r?$/m.test(source)
      || !/^ {4}def __init__\(self, flavor_id=(?:""|'')\):[ \t]*\r?$/m.test(source)
      || !/^ {8}self\.initialized = False[ \t]*\r?$/m.test(source)
      || !/^[ \t]+import fcntl[ \t]*\r?$/m.test(source)
      || !/fcntl\.lockf\(self\.fp, fcntl\.LOCK_EX\s*\|\s*fcntl\.LOCK_NB\)/.test(source)
      || !/def __del__\(self\):[\s\S]*?if not self\.initialized:\s*return/.test(source)) return null
  const lines = source.split(/\r?\n/)
  const at = lines.findIndex(line => /^ {8}self\.initialized = False[ \t]*$/.test(line))
  lines.splice(at + 1, 0,
    '        # OmniPlay browser singleton compatibility',
    '        if sys.platform == "emscripten" or getattr(sys.modules.get("renpy"), "emscripten", False):',
    '            return',
  )
  return lines.join('\n')
}
