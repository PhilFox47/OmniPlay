#!/usr/bin/env bash
# Build the shared Python 2 browser package from the official SDK and CPython compatibility files.
# Only the trusted bundled sample is run; uploaded games are never run on the server.
set -euo pipefail
version=7.8.7
out="${1:?output directory}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
base="https://www.renpy.org/dl/$version"
case "$(uname -m)" in
  x86_64) sdk="renpy-$version-sdk.tar.bz2"; sdk_sha=65466068af7c181a143f13d84b0ddf7a6aa58dd8d26e7ccd97cdcadecabcae5a ;;
  aarch64) sdk="renpy-$version-sdkarm.tar.bz2"; sdk_sha=cb42e32fecea6384fe7a6d1634d77da141acd8617ec4aff16ac4dc4a6f745339 ;;
  *) echo "Unsupported legacy pack build host" >&2; exit 1 ;;
esac
web="renpy-$version-web.zip"
download() {
  curl --fail --location --retry 3 --connect-timeout 30 "$base/$1" -o "$work/$1"
  printf '%s  %s\n' "$2" "$work/$1" | sha256sum -c -
}
download "$sdk" "$sdk_sha"
download "$web" 7bebc4c0ad669fd884d9a1ac287da15b42e2ff19ba4158616f9d9f5735ba0cbf
tar -xjf "$work/$sdk" -C "$work"
sdkdir="$(find "$work" -maxdepth 1 -type d -name 'renpy-*-sdk*' -print -quit)"
test -f "$sdkdir/renpy.sh"
unzip -q "$work/$web" -d "$sdkdir"
test -f "$sdkdir/web/index.wasm"
cp -r "$sdkdir/the_question" "$work/sample"
printf '%s\n' '- image game/**' '- music game/**' '- voice game/**' > "$work/sample/progressive_download.txt"
export SDL_VIDEODRIVER=dummy SDL_AUDIODRIVER=dummy HOME="$work/home"
mkdir -p "$HOME"
"$sdkdir/renpy.sh" "$sdkdir/launcher" web_build "$work/sample" --destination "$work/build" > "$work/build.log" 2>&1 || { tail -100 "$work/build.log" >&2; exit 1; }
mkdir -p "$out"
for file in index.html index.js index.wasm pythonhome-data.js pythonhome.data pyapp-data.js pyapp.data; do
  cp "$work/build/$file" "$out/$file"
done
cp "$sdkdir/LICENSE.txt" "$out/LICENSE.txt"
cp /tmp/legacy-cpython/LICENSE "$out/CPYTHON-LICENSE.txt"
printf '%s\n' 'Unmodified Ren’Py 7.8.7 web binaries and official SDK Python files, plus CPython 2.7.18 sets.py (https://github.com/python/cpython/tree/v2.7.18).' 'Official source: https://www.renpy.org/release/7.8.7' 'Source and dependency licenses: https://www.renpy.org/doc/html/license.html' 'Web port source: https://github.com/renpy/renpyweb' > "$out/NOTICE.txt"
python3 - "$work/build/game.zip" "$out" "$sdkdir" <<'PY'
import hashlib, json, pathlib, sys, zipfile
source, out = sys.argv[1], pathlib.Path(sys.argv[2])
sdk = pathlib.Path(sys.argv[3])
# The sample web build can omit classic UI resources it does not use.
# Preserve original static SDK assets, including theme fonts and their licenses.
# Never add SDK scripts or desktop binaries through this resource pass.
common = sdk / 'renpy' / 'common'
resource_suffixes = {'.png', '.gif', '.jpg', '.jpeg', '.webp', '.avif', '.svg', '.ttf', '.otf', '.ogg', '.wav', '.txt'}
resources = {asset.relative_to(sdk).as_posix(): asset for asset in sorted(common.rglob('*')) if asset.is_file() and asset.suffix.lower() in resource_suffixes}
required = {'renpy/common/_theme_threeD/th_box.png', 'renpy/common/_roundrect/rrscrollbar_thumb.png'}
assert required <= resources.keys(), 'Official SDK is missing classic UI resources: ' + str(required - resources.keys())
with zipfile.ZipFile(source) as src, zipfile.ZipFile(out / 'renpy.zip', 'w', zipfile.ZIP_DEFLATED) as dst:
    names = [name for name in src.namelist() if not name.endswith('/') and (name.startswith('renpy/') or name == 'main.py' or name == 'web-presplash-default.jpg')]
    assert 'main.py' in names and len(names) >= 100, 'Incomplete official RenPy package'
    for name in names:
        if name not in resources:
            dst.writestr(name, src.read(name))
    for name, asset in resources.items():
        dst.write(asset, name)
    # Ren'Py adds its project root to sys.path before loading game scripts.
    dst.write('/tmp/legacy-cpython/sets.py', 'sets.py')
with zipfile.ZipFile(out / 'renpy.zip') as packed:
    assert len(packed.namelist()) == len(set(packed.namelist())), 'Duplicate engine archive paths'
    assert resources.keys() <= set(packed.namelist()), 'Incomplete common resource pack'
    for name in required:
        assert packed.read(name).startswith(bytes.fromhex('89504e470d0a1a0a')), 'Invalid SDK PNG: ' + name
print('Packaged ' + str(len(resources)) + ' original common UI and media resources')
files = {}
for path in sorted(out.iterdir()):
    body = path.read_bytes()
    files[path.name] = {'size': len(body), 'sha256': hashlib.sha256(body).hexdigest()}
(out / 'manifest.json').write_text(json.dumps({'version': '7.8.7', 'renpy': '7.8.7.25031702', 'python': 2, 'files': files}))
PY
