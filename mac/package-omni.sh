#!/bin/bash
# Stage a relocatable MiniCPM desktop worker in a fresh Terra.app/Contents.
set -euo pipefail
: "${1:?Usage: bash mac/package-omni.sh /path/to/Terra.app/Contents}"
contents="$(cd "$1" && pwd -P)"
cd "$(dirname "$0")/.."
exec /usr/bin/python3 -B - "$contents" <<'PY'
from pathlib import Path
import runpy
import shutil
import subprocess
import sys

contents = Path(sys.argv[1])
local = Path("minicpm/.local").resolve()
bin_dir = local / "build/bin"
worker = contents / "Helpers/terra-omni"
frameworks = contents / "Frameworks"
resources = contents / "Resources/minicpm"
licenses = resources / "licenses"
for folder in (worker.parent, frameworks, licenses):
    folder.mkdir(exist_ok=True, parents=True)

# Read Mach-O load commands directly. A dependency may have spaces in its path,
# and the same file may be linked via both Homebrew's opt and Cellar aliases.
def loads(path):
    output = subprocess.check_output(["/usr/bin/otool", "-l", path], text=True)
    command = None
    for line in output.splitlines():
        key, _, value = line.strip().partition(" ")
        if key == "cmd":
            command = value
        elif key in ("name", "path") and command in (
            "LC_RPATH", "LC_LOAD_DYLIB", "LC_LOAD_WEAK_DYLIB", "LC_REEXPORT_DYLIB"
        ):
            yield command, value.rpartition(" (offset ")[0]

origins = {}
def stage(source, target):
    if target in origins:
        if not source.samefile(origins[target]):
            raise RuntimeError(f"Conflicting libraries named {target.name}")
        return
    if target.exists() or target.is_symlink():
        raise FileExistsError(target)
    origins[target] = source
    shutil.copyfile(source, target)
    target.chmod(0o755)
    edits = []
    if target == worker:
        edits.extend(["-add_rpath", "@executable_path/../Frameworks"])
    else:
        edits.extend(["-id", "@rpath/" + target.name])
    for cmd, value in loads(source):
        if cmd == "LC_RPATH":
            edits.extend(["-delete_rpath", value])
            continue
        if value.startswith(("/usr/lib/", "/System/Library/")):
            continue
        if value.startswith("@rpath/"):
            dependency = bin_dir / value[len("@rpath/"):]
        elif value.startswith("@loader_path/"):
            dependency = source.parent / value[len("@loader_path/"):]
        elif value.startswith("/"):
            dependency = Path(value)
        else:
            raise RuntimeError(f"Cannot resolve {value} in {source}")
        stage(dependency, frameworks / dependency.name)
        new_name = "@rpath/" + dependency.name
        if value != new_name:
            edits.extend(["-change", value, new_name])
        if dependency.name.startswith("libcrypto."):
            license_file = dependency.parent.parent / "LICENSE.txt"
            if license_file.is_file():
                shutil.copyfile(license_file, licenses / "LICENSE-OpenSSL")
    subprocess.run(["/usr/bin/install_name_tool", *edits, target], check=True)
    subprocess.run(["/usr/bin/codesign", "--force", "--sign", "-", "--timestamp=none", target], check=True)

stage(bin_dir / "terra-omni", worker)
shutil.copyfile(local / "engine/LICENSE", licenses / "LICENSE-llama.cpp")
shutil.copytree(local / "engine/licenses", licenses, dirs_exist_ok=True)

if (contents / "Resources/TerraOnline").is_file():
    sys.exit(0)

# Reuse the pinned manifest, without running the download script's main block.
# cp -c clones on APFS and falls back to a full copy on other filesystems.
for name, size, _ in runpy.run_path("minicpm/fetch.py")["files"]:
    source = local / "model" / name
    target = resources / "model" / name
    if not source.is_file() or source.stat().st_size != size:
        raise RuntimeError(f"Missing or incomplete {source}. Run python3 minicpm/fetch.py")
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists() or target.is_symlink():
        raise FileExistsError(target)
    subprocess.run(["/bin/cp", "-c", source, target], check=True)
    target.chmod(0o644)
PY
