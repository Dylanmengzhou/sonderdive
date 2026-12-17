#!/bin/bash
# Check a fully expanded package. Do not run the installer or launch the UI.
set -euo pipefail
cd "$(dirname "$0")/../.."
expanded="${1:?directory created by pkgutil --expand-full}"
payload="$expanded/TerraCore.pkg/LargeSegmentedPayload"
app="$payload/Terra.app"
test -x "$app/Contents/MacOS/Terra"
test -x "$app/Contents/Helpers/terra-backend"
test -x "$app/Contents/Helpers/terra-omni"
test -x "$app/Contents/Helpers/terra-speech"
codesign --verify --strict --deep --verbose=1 "$app"
if [[ ! -f "$app/Contents/Resources/TerraOnline" ]]; then
  (cd "$app/Contents/Resources/voice/model" && shasum -a 256 -c SHA256SUMS)
fi
/usr/bin/python3 -B - "$expanded" <<'PY'
import hashlib, json, pathlib, runpy, subprocess, sys
from xml.etree import ElementTree as xml

root = pathlib.Path(sys.argv[1]).resolve()
dist = xml.parse(root / 'Distribution')
assert dist.find('options').get('hostArchitectures') == 'arm64'
assert dist.find('.//os-version').get('min') == '26.0'
component = root / 'TerraCore.pkg'
info = xml.parse(component / 'PackageInfo').getroot()
assert info.get('install-location') == '/Applications' and info.get('relocatable') == 'false'
payload = component / 'LargeSegmentedPayload'
assert [f.name for f in payload.iterdir()] == ['Terra.app']
contents = payload / 'Terra.app/Contents'
online = (contents / 'Resources/TerraOnline').is_file()
for f in contents.rglob('*'):
    assert not f.is_symlink(), f
    assert f.name not in ('.debug', '.env', 'recordings', 'voice.jsonl', 'local.terra.desktop.plist'), f
    if online:
        assert f.name != 'model' and not f.name.endswith(('.onnx', '.gguf', '.tar.bz2', '.part')), f
        assert f.stat().st_size < 50_000_000, f
if online:
    speech = subprocess.run([contents / 'Helpers/terra-speech', '--check-runtime'],
        cwd='/', env={'PATH':'/usr/bin:/bin'}, input=b'', stdout=subprocess.PIPE, check=True, timeout=90)
    assert json.loads(speech.stdout)['event'] == 'runtime_ready'
    print('Speech runtime ready. Online Installer verified without model files.')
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
print('Embedded speech worker ready. Offline Installer payload verified.')
PY
