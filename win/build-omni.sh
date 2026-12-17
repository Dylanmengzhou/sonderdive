#!/bin/bash
# From a macOS host, cross-build a CPU worker for Windows x64.
set -euo pipefail
cd "$(dirname "$0")/.."
out=${1:?build directory}
mkdir -p "$out"
out="$(cd "$out" && pwd)"
src=minicpm/.local/engine
if [[ ! -f "$out/engine/CMakeLists.txt" ]]; then
  mkdir -p "$out/engine"
  if [[ -f "$src/CMakeLists.txt" ]]; then
    cp -cR "$src/." "$out/engine/"
  else
    curl -fLsS --retry 3 "https://codeload.github.com/OpenBMB/llama.cpp-omni/tar.gz/a64932ec615e1463158129feaf2f0752d0c07a2e" -o "$out/engine.tar.gz"
    tar xzf "$out/engine.tar.gz" -C "$out/engine" --strip-components=1
  fi
fi
python3 - "$out/engine/tools/omni/CMakeLists.txt" <<'PY'
from pathlib import Path
import sys
p=Path(sys.argv[1])
h=p.with_name("omni.h")
h.write_text(h.read_text().replace("#ifdef _WIN32\n    typedef int pid_t;", "#ifdef _MSC_VER\n    typedef int pid_t;"))
moe=p.parents[2]/"src/llama-moe-slot.cpp"
if "struct iovec {" not in moe.read_text():
    moe.write_text(moe.read_text().replace("#include <io.h>", "#include <io.h>\nstruct iovec { void *iov_base; size_t iov_len; };"))
# Upstream x86 SIMD helpers only read these arrays.
q=p.parents[2]/"ggml/src/ggml-cpu/arch/x86/repack.cpp"
q.write_text(q.read_text().replace("(ggml_fp16_t *x", "(const ggml_fp16_t *x").replace(", ggml_fp16_t *y", ", const ggml_fp16_t *y").replace("__avx_f32cx8_load(const ggml_fp16_t *x)", "__avx_f32cx8_load(ggml_fp16_t *x)"))
s=p.read_text().split('add_executable(terra-omni ')[0].rstrip()
p.write_text(s+"""
add_executable(terra-omni ${CMAKE_SOURCE_DIR}/../worker.cpp ${CMAKE_SOURCE_DIR}/../utf8.rc)
target_link_libraries(terra-omni PRIVATE llama-common omni Threads::Threads)
target_compile_features(terra-omni PRIVATE cxx_std_17)
""")
PY
cp minicpm/worker.cpp "$out/worker.cpp"
cp win/utf8.manifest "$out/utf8.manifest"
printf '1 24 "%s/utf8.manifest"\n' "$out" > "$out/utf8.rc"
for mode in avx2 baseline; do
  if [[ "$mode" == avx2 ]]; then flags=ON; build=obj; else flags=OFF; build=baseline; fi
cmake -S "$out/engine" -B "$out/$build" -G Ninja -DCMAKE_SYSTEM_NAME=Windows \
  -DCMAKE_SYSTEM_PROCESSOR=AMD64 -DCMAKE_C_COMPILER=x86_64-w64-mingw32-gcc \
  -DCMAKE_CXX_COMPILER=x86_64-w64-mingw32-g++ -DCMAKE_RC_COMPILER=x86_64-w64-mingw32-windres \
  -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DCMAKE_EXE_LINKER_FLAGS="-static" \
  -DCMAKE_CXX_FLAGS="-DNOMINMAX -D_WIN32_WINNT=0x0A00 -D_WIN32_IE=0x0A00 -include cstdint" \
  -DGGML_OPENMP=OFF -DGGML_NATIVE=OFF -DGGML_AVX=$flags -DGGML_AVX2=$flags -DGGML_FMA=$flags \
  -DGGML_METAL=OFF -DGGML_VULKAN=OFF -DLLAMA_CURL=OFF -DLLAMA_BUILD_TESTS=OFF \
  -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_SERVER=OFF -DLLAMA_OPENSSL=OFF -DGGML_CCACHE=OFF
cmake --build "$out/$build" --target terra-omni -j 7
x86_64-w64-mingw32-strip "$out/$build/bin/terra-omni.exe"
done
