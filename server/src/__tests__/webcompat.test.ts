import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { WEB_COMPAT } from '../pipeline/webcompat.js'
import { LEGACY_LOCAL_FILE_COMPAT, WEB_BLUR_COMPAT, WEB_BYTECODE_IMPORT, WEB_PYTHON_SYNTAX_COMPAT } from '../pipeline/runtime-compat.js'

// Runs Renplay's `python early` block the way the engine does, with a Python in which
// `sys.platform` is emscripten and a urllib3 shaped like the one Ren'Py 8.5 bundles.
function runGame(dir: string, game: string): string {
  const block = WEB_COMPAT.split('\n').slice(WEB_COMPAT.split('\n').indexOf('python early:') + 1)
  const body = block.map((line) => line.replace(/^ {4}/, '')).join('\n')
  const script = [
    'import sys, types',
    `sys.path.insert(0, ${JSON.stringify(dir)})`,
    'sys.platform = "emscripten"',
    'renpy = types.SimpleNamespace(emscripten=True, python=types.SimpleNamespace(py_compile=compile))',
    'exec(' + JSON.stringify(body) + ', {"renpy": renpy})',
    game,
  ].join('\n')
  return execFileSync('python3', ['-I', '-c', script], { encoding: 'utf8' }).trim()
}

function bundledUrllib3(dir: string): void {
  const files: Record<string, string> = {
    'urllib3/__init__.py': 'import sys\nif sys.platform == "emscripten":\n    from .contrib.emscripten import inject_into_urllib3\n    inject_into_urllib3()\nconnection = "sockets"\n',
    'urllib3/contrib/__init__.py': '',
    'urllib3/contrib/emscripten/__init__.py': 'from .connection import inject_into_urllib3\n',
    'urllib3/contrib/emscripten/connection.py': 'from .fetch import send\n\ndef inject_into_urllib3():\n    pass\n',
    'urllib3/contrib/emscripten/fetch.py': 'import js\n\ndef send():\n    return js\n',
    'requests.py': 'import urllib3\nname = "requests"\n',
  }
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
}

describe('web compatibility script', () => {
  it('lets a game import requests, which keeps urllib3’s ordinary socket code', () => {
    const dir = mkdtempSync(join(tmpdir(), 'webcompat-'))
    try {
      bundledUrllib3(dir)
      const out = runGame(dir, 'import requests, urllib3\nprint(requests.name, urllib3.connection)')
      expect(out).toBe('requests sockets')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('lets a game made with Ren’Py 7 import __builtin__, Python 2’s name for builtins', () => {
    const dir = mkdtempSync(join(tmpdir(), 'webcompat-'))
    try {
      const out = runGame(dir, 'import __builtin__, builtins\nprint(__builtin__ is builtins, __builtin__.len("ab"))')
      expect(out).toBe('True 2')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// Exercise the exact injected Python with real local paths and fake SDL streams.
it('names only loose game streams without replacing them or changing loader precedence', () => {
  const script = [
    'import io, os, tempfile, textwrap, types',
    'with tempfile.TemporaryDirectory() as root:',
    '    game = os.path.join(root, "game")',
    '    os.mkdir(game)',
    '    for path in (os.path.join(game, "marker"), os.path.join(root, "outside")):',
    '        with open(path, "wb") as f: f.write(b"1")',
    '    class RWopsIO(io.BytesIO): pass',
    '    streams = {n: RWopsIO(b"1") for n in ("marker", "remote", "outside", "missing", "named")}',
    '    streams["named"].name = "already named"',
    '    def fs(n): return streams.get(n)',
    '    def transfn(n): return os.path.join(root, "outside") if n == "outside" else os.path.join(game, n)',
    '    def custom(n): return None',
    '    def archive(n): return RWopsIO(b"archive")',
    '    loader = types.SimpleNamespace(RWopsIO=RWopsIO, load_from_filesystem=fs, transfn=transfn, remote_files={"remote": {}}, file_open_callbacks=[custom, fs, archive])',
    '    renpy = types.SimpleNamespace(config=types.SimpleNamespace(gamedir=game))',
    '    exec(textwrap.dedent(' + JSON.stringify(LEGACY_LOCAL_FILE_COMPAT) + '), {"loader": loader, "renpy": renpy})',
    '    before, adapted, after = loader.file_open_callbacks',
    '    assert before is custom and after is archive',
    '    assert adapted("marker") is streams["marker"]',
    '    with adapted("marker") as f:',
    '        assert f.name == os.path.join(game, "marker") and f.read() == b"1"',
    '        with open(f.name, "ab") as out: out.write(b"2")',
    '    assert open(os.path.join(game, "marker"), "rb").read() == b"12"',
    '    assert adapted("named").name == "already named"',
    '    assert adapted("unknown") is None',
    '    assert all(not hasattr(adapted(n), "name") for n in ("outside", "missing", "remote"))',
    '    assert not hasattr(after("archive"), "name")',
  ].join('\n')
  expect(() => execFileSync('python3', ['-I', '-c', script])).not.toThrow()
})

it('loads a sourceless game package with relative imports during early initialization', () => {
  const script = [
    'import importlib.util, pathlib, py_compile, sys, tempfile, textwrap, types',
    'with tempfile.TemporaryDirectory() as root:',
    '    package = pathlib.Path(root) / "game_package"',
    '    package.mkdir()',
    '    for name, body in [("__init__", "from .child import VALUE"), ("child", "VALUE = 42")]:',
    '        source = package / (name + ".py")',
    '        source.write_text(body)',
    '        py_compile.compile(str(source), str(package / (name + ".pyc")), doraise=True)',
    '        source.unlink()',
    '    assert importlib.util.find_spec("game_package") is None',
    '    renpy = types.SimpleNamespace(config=types.SimpleNamespace(gamedir=root))',
    '    exec(textwrap.dedent(' + JSON.stringify(WEB_BYTECODE_IMPORT) + '), {"renpy": renpy, "sys": sys})',
    '    import game_package',
    '    assert game_package.VALUE == 42 and root not in sys.path',
  ].join('\n')
  expect(() => execFileSync('python3', ['-I', '-c', script])).not.toThrow()
})

it('preserves the sample radius of the WebGL blur and leaves unrelated shaders alone', () => {
  const script = [
    'import sys, textwrap, types',
    'class ShaderPart:',
    '    def __init__(self, name, **kwargs): self.parts = kwargs',
    'for name in ("renpy", "renpy.gl2", "renpy.gl2.gl2shadercache"):',
    '    sys.modules[name] = types.ModuleType(name)',
    'sys.modules["renpy.gl2.gl2shadercache"].ShaderPart = ShaderPart',
    'exec(textwrap.dedent(' + JSON.stringify(WEB_BLUR_COMPAT) + '), {"sys": sys})',
    'source = "for (float i = 1.; i <= u_radius; i++) { color += texture2D(tex0, uv); }"',
    'adapted = ShaderPart("saga.blur", fragment_300=source).parts["fragment_300"]',
    'assert "omniplay_sample_0 < 128" in adapted and "if (!(i <= (u_radius))) break;" in adapted',
    'assert adapted.count("texture2D") == 1',
    'for name in ("renpy.blur", "saga.radial", "other.blur"):',
    '    assert ShaderPart(name, fragment_300=source).parts["fragment_300"] == source',
    'literal = source.replace("u_radius", "10.")',
    'assert ShaderPart("saga.blur", fragment_300=literal).parts["fragment_300"] == literal',
  ].join('\n')
  expect(() => execFileSync('python3', ['-I', '-c', script])).not.toThrow()
})

it('adapts the legacy DDLC mask constructor without replacing the engine Render type', () => {
  const script = readFileSync(new URL('../../../runtime/renplay-legacy-surface.rpy', import.meta.url), 'utf8')
  const body = script.split('init python hide:\n')[1]!
  const probe = [
    'import textwrap, types',
    'class Render:',
    '    def __init__(self, width, height): self.size = (width, height)',
    'store = types.SimpleNamespace()',
    'renpy = types.SimpleNamespace(store=store, game=types.SimpleNamespace(post_init=[]), Render=Render, IMAGEDISSOLVE=2)',
    'effect = "class AnimatedMask:\\n    def render(self, width, height, st, at):\\n        result = renpy.Render(width, height, opaque=False)\\n        result.operation = renpy.IMAGEDISSOLVE\\n        return result"',
    'for filename in ("other.rpy", "effects.rpyc"):',
    '    scope = {"renpy": renpy}',
    '    exec(compile(effect, filename, "exec"), scope)',
    '    store.AnimatedMask = scope["AnimatedMask"]',
    '    original = store.AnimatedMask.render',
    '    renpy.game.post_init[:] = []',
    '    exec(textwrap.dedent(' + JSON.stringify(body) + '), {"renpy": renpy})',
    '    for hook in renpy.game.post_init: hook()',
    '    if filename == "other.rpy": assert store.AnimatedMask.render is original',
    '    else:',
    '        result = store.AnimatedMask().render(64, 32, 0, 0)',
    '        assert type(result) is renpy.Render is Render and result.size == (64, 32) and result.operation == 2',
  ].join('\n')
  expect(() => execFileSync('python3', ['-I', '-c', probe])).not.toThrow()
})

it('saves legacy screenshot pixels while respecting existing Surface serializers', () => {
  const script = readFileSync(new URL('../../../runtime/renplay-legacy-surface.rpy', import.meta.url), 'utf8')
  const body = script.split('init python hide:\n')[1]!
  const probe = [
    'import copyreg, pickle, sys, textwrap, types',
    'class Surface: pass',
    'class RenderSurface(Surface): pass',
    'def encode(surface, stream, compression): stream.write(b"PNG")',
    'def decode(stream, filename): return stream.read(), filename',
    'pygame = types.ModuleType("pygame_sdl2")',
    'pygame.Surface = Surface',
    'sys.modules.update(pygame_sdl2=pygame, copy_reg=copyreg)',
    'display = types.SimpleNamespace(pgrender=types.SimpleNamespace(Surface=RenderSurface, load_image=decode), module=types.SimpleNamespace(save_png=encode))',
    'renpy = types.SimpleNamespace(game=types.SimpleNamespace(post_init=[]), display=display)',
    'scope = {"renpy": renpy}',
    'exec(textwrap.dedent(' + JSON.stringify(body) + '), scope)',
    'scope["install_surface_saving"]()',
    'for surface in (Surface(), RenderSurface()):',
    '    assert pickle.loads(pickle.dumps(surface, protocol=2)) == (b"PNG", "capture.png")',
    'preserve = lambda surface: (int, (42,))',
    'copyreg.pickle(Surface, preserve)',
    'scope["install_surface_saving"]()',
    'assert copyreg.dispatch_table[Surface] is preserve',
  ].join('\n')
  expect(() => execFileSync('python3', ['-I', '-c', probe])).not.toThrow()
})

it('compiles early Python game code with legacy leading-zero literals at the reported line', () => {
  const script = [
    'import textwrap, types',
    'def native(source, mode, filename, lineno):',
    '    try: return compile(source, filename, mode)',
    '    except SyntaxError as error:',
    '        error.lineno += lineno - 1',
    '        raise',
    'renpy = types.SimpleNamespace(python=types.SimpleNamespace(py_compile=native))',
    'exec(textwrap.dedent(' + JSON.stringify(WEB_PYTHON_SYNTAX_COMPAT) + '), {"renpy": renpy})',
    'source = "pick = 01\\nif pick == 01:\\n    result = (010, 08, \'01\')"',
    'scope = {}',
    'exec(renpy.python.py_compile(source, "exec", filename="game/functions.rpy", lineno=739), scope)',
    'assert scope["result"] == (8, 8, "01")',
  ].join('\n')
  expect(() => execFileSync('python3', ['-I', '-c', script])).not.toThrow()
})
