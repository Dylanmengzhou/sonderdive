#!/bin/bash
# Validate a mounted drag-to-install image without touching /Applications.
set -euo pipefail
root="$(cd "${1:?mounted DMG directory}" && pwd -P)"
cd "$(dirname "$0")/../.."
test "$(readlink "$root/Applications")" = /Applications
app="$root/Terra.app"
test ! -L "$app"
test "$(plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist")" = local.terra.desktop
test "$(plutil -extract LSMinimumSystemVersion raw "$app/Contents/Info.plist")" = 26.0
lipo "$app/Contents/MacOS/Terra" -verify_arch arm64
test -x "$app/Contents/MacOS/Terra"
test -x "$app/Contents/Helpers/terra-backend"
test -x "$app/Contents/Helpers/terra-omni"
test -x "$app/Contents/Helpers/terra-speech"
bash mac/signing.sh verify "$app"
if [[ ! -f "$app/Contents/Resources/TerraOnline" ]]; then
  (cd "$app/Contents/Resources/voice/model" && shasum -a 256 -c SHA256SUMS)
fi
/usr/bin/python3 -B - "$root" <<'PY'
import hashlib, json, pathlib, runpy, subprocess, sys

root = pathlib.Path(sys.argv[1]).resolve()
assert {p.name for p in root.iterdir() if not p.name.startswith('.')} == {'Terra.app', 'Applications'}
contents = root / 'Terra.app/Contents'
online = (contents / 'Resources/TerraOnline').is_file()
for f in contents.rglob('*'):
    assert not f.is_symlink(), f
    assert f.suffix.lower() not in ('.pem', '.p12', '.pfx', '.keychain-db') and f.name != 'rcodesign', f
    assert f.name not in ('.debug', '.env', 'recordings', 'voice.jsonl', 'local.terra.desktop.plist'), f
    if online:
        assert f.name != 'model' and not f.name.endswith(('.onnx', '.gguf', '.tar.bz2', '.part')), f
        assert f.stat().st_size < 50_000_000, f
if online:
    speech = subprocess.run([contents / 'Helpers/terra-speech', '--check-runtime'],
        cwd='/', env={'PATH':'/usr/bin:/bin'}, input=b'', stdout=subprocess.PIPE, check=True, timeout=90)
    assert json.loads(speech.stdout)['event'] == 'runtime_ready'
    print('Speech runtime ready. Online DMG verified without model files.')
    sys.exit(0)
for name, size, expected in runpy.run_path('minicpm/fetch.py')['files']:
    model = contents / 'Resources/minicpm/model' / name
    assert model.stat().st_size == size, name
    digest = hashlib.sha256()
    with model.open('rb') as source:
        for block in iter(lambda: source.read(4*1024*1024), b''):
            digest.update(block)
    assert digest.hexdigest() == expected, name
    print(name, 'OK')
speech = subprocess.run([contents / 'Helpers/terra-speech', '--clock', '--fast-clock', '--no-preview'],
    cwd='/', env={'PATH':'/usr/bin:/bin'}, input=b'', stdout=subprocess.PIPE, check=True, timeout=90)
assert json.loads(speech.stdout)['event'] == 'ready'
print('Embedded speech worker ready. Offline DMG verified.')
PY
