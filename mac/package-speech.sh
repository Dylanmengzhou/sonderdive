#!/bin/bash
# Populate a fresh Terra.app/Contents using the interpreter provisioned by voice/setup.sh.
# No package downloads and no symlinks to the developer's venv or Homebrew.
set -euo pipefail
cd "$(dirname "$0")/.."
contents=$1
python=voice/.venv/bin/python
if [[ ! -x $python ]]; then echo '请先运行 bash voice/setup.sh' >&2; exit 1; fi
if [[ ! -f "$contents/Resources/TerraOnline" ]]; then (cd voice/model && shasum -a 256 -c SHA256SUMS); fi
"$python" -I -B - "$contents" <<'PY'
from pathlib import Path
from shutil import copyfile, copytree
from subprocess import check_output, run, DEVNULL
import json, sys, sysconfig, zipfile

contents = Path(sys.argv[1]).resolve()
helper = contents / "Helpers/terra-speech"
framework = contents / "Frameworks/libterra-python.dylib"
voice = contents / "Resources/voice"
version = sysconfig.get_config_var("VERSION")
base = Path(sys.base_prefix)
stdlib = Path(sysconfig.get_path("stdlib"))
packages = Path(sysconfig.get_path("platlib"))
library = voice / "lib" / ("python" + version)
extensions = library / "lib-dynload"
helper.parent.mkdir(parents=True, exist_ok=True)
framework.parent.mkdir(parents=True, exist_ok=True)
extensions.mkdir(parents=True)
copyfile("voice/asr.py", voice / "asr.py")
online = (contents / "Resources/TerraOnline").is_file()
if not online:
    (voice / "model").mkdir()
    for name in ("decoder.onnx", "encoder.int8.onnx", "joiner.int8.onnx", "silero_vad.onnx",
                 "tokens.txt", "SHA256SUMS", "README.md"):
        copyfile(Path("voice/model") / name, voice / "model" / name)
copyfile(stdlib / "LICENSE.txt", voice / "PYTHON-LICENSE.txt")

def checked(command):
    # install_name_tool warns about the original signature, replaced immediately below.
    process = run(command, capture_output=True, text=True)
    if process.returncode:
        raise SystemExit(process.stderr or process.stdout or f"{command[0]} failed")

def sign(path):
    path.chmod(0o755)
    checked(["codesign", "--force", "--sign", "-", "--timestamp=none", path])

def bundle_binary(src, dst, *, optional=False):
    # Optional CPython modules (e.g. _ssl and _sqlite3) can depend on packages
    # outside macOS. The offline decoder doesn't use them. Reject external
    # dependencies on all mandatory libraries instead of silently relying on them.
    flags = []
    command = None
    for row in check_output(["otool", "-l", src], text=True).splitlines():
        item = row.strip()
        if item.startswith("cmd "):
            command = item[4:]
        elif command == "LC_RPATH" and item.startswith("path "):
            value = item[5:].rsplit(" (offset ", 1)[0]
            if not value.startswith("@"):
                flags.extend(["-delete_rpath", value])
        elif command in ("LC_LOAD_DYLIB","LC_LOAD_WEAK_DYLIB") and item.startswith("name "):
            value = item[5:].rsplit(" (offset ", 1)[0]
            if not value.startswith(("/usr/lib/", "/System/Library/", "@")):
                if optional:
                    return
                raise SystemExit(f"{src.name} requires an external library: {value}")
    dst.parent.mkdir(parents=True, exist_ok=True)
    copyfile(src, dst)
    if dst == framework:
        flags.extend(["-id", "@executable_path/../Frameworks/" + dst.name])
    if flags:
        checked(["install_name_tool", *flags, dst])
    sign(dst)

libpython = base / "Python"
if not libpython.is_file():
    libpython = base / "lib" / sysconfig.get_config_var("LDLIBRARY")
bundle_binary(libpython, framework)

# Use the standard Python zip search path. Only ship source, never .pyc files
# containing absolute build paths or third-party site configuration.
with zipfile.ZipFile(voice / "lib" / ("python" + version.replace(".", "") + ".zip"), "w") as archive:
    for src in sorted(stdlib.rglob("*.py")):
        rel = src.relative_to(stdlib)
        if rel.parts[0] not in ("site-packages", "test", "ensurepip", "idlelib", "venv", "tkinter"):
            archive.write(src, str(rel))
for src in sorted((stdlib / "lib-dynload").glob("*.so")):
    if not src.name.startswith("_test"):
        bundle_binary(src, extensions / src.name, optional=True)
for name in ("numpy", "sherpa_onnx"):
    for src in sorted((packages / name).rglob("*")):
        rel = src.relative_to(packages)
        if "tests" in rel.parts or not src.is_file():
            continue
        dst = library / rel
        if src.suffix == ".so" or src.name == "libonnxruntime.dylib":
            bundle_binary(src, dst)
        elif src.suffix == ".py":
            dst.parent.mkdir(parents=True, exist_ok=True)
            copyfile(src, dst)
    for licenses in packages.glob(name + "-*.dist-info/licenses"):
        copytree(licenses, voice / "licenses" / name)
run(["xcrun", "clang", "-O2", "-I", sysconfig.get_path("include"),
     "mac/SpeechHost.c", framework, "-o", helper], check=True)
sign(helper)

# Check imports from an unrelated working directory with no external Python.
args = ["--check-runtime"] if online else ["--clock", "--fast-clock", "--no-preview"]
p = run([helper, *args], env={"PATH": "/usr/bin:/bin"}, cwd="/",
        stdin=DEVNULL, stdout=-1, timeout=90, check=True)
if json.loads(p.stdout)["event"] != ("runtime_ready" if online else "ready"):
    raise SystemExit("语音识别运行环境未就绪")
PY
