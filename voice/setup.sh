#!/bin/bash
# Python 3.12, uv, curl, shasum, tar. No global environment changes.
set -eu
cd "$(dirname "$0")"
scratch=$(mktemp -d "$PWD/.setup-XXXXXX")
trap 'rm -rf "$scratch"' EXIT
export TMPDIR="$scratch" UV_NO_CACHE=1 UV_PYTHON_INSTALL_DIR="$PWD/.venv-python"
if [ ! -x .venv/bin/python ]; then
    uv venv --python 3.12 .venv
fi
uv pip install --python .venv/bin/python 'sherpa-onnx==2.0.4' 'sherpa-onnx-core==2.0.4' 'numpy==2.5.5'
if [ -f model/SHA256SUMS ] && (cd model && shasum -a 256 -c SHA256SUMS); then
    exit 0
fi

base=https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models
archive=sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-int8-2026-06-05
fetch() {
    curl -fsSL --retry 2 "$base/$1" -o "$scratch/$1"
    printf '%s  %s\n' "$2" "$scratch/$1" | shasum -a 256 -c -
}
fetch "$archive.tar.bz2" bdf2c0f2474d34bf479871b0f298c74a6f6bf15f24a492dc5401aa3041811915
fetch silero_vad.onnx 9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6
mkdir -p model
tar xf "$scratch/$archive.tar.bz2" --strip-components 1 -C model "$archive/decoder.onnx" \
    "$archive/encoder.int8.onnx" "$archive/tokens.txt" "$archive/joiner.int8.onnx" "$archive/README.md"
mv "$scratch/silero_vad.onnx" model/
(cd model && shasum -a 256 *.onnx tokens.txt > SHA256SUMS)
