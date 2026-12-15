#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
mkdir -p .local
cd .local
commit=a64932ec615e1463158129feaf2f0752d0c07a2e
if [ ! -f engine/CMakeLists.txt ]; then
  mkdir -p engine
  curl -fsSL --retry 3 "https://codeload.github.com/OpenBMB/llama.cpp-omni/tar.gz/$commit" -o engine.tar.gz
  tar xzf engine.tar.gz -C engine --strip-components=1
  rm engine.tar.gz
fi
if ! grep -Fq 'add_executable(terra-omni ' engine/tools/omni/CMakeLists.txt; then
  cat >> engine/tools/omni/CMakeLists.txt <<'CMAKE'

add_executable(terra-omni ${CMAKE_SOURCE_DIR}/../../worker.cpp)
target_link_libraries(terra-omni PRIVATE llama-common omni Threads::Threads)
target_compile_features(terra-omni PRIVATE cxx_std_17)
CMAKE
fi
cmake -S engine -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DGGML_METAL=ON -DLLAMA_CURL=OFF -DLLAMA_BUILD_TESTS=OFF -DGGML_NATIVE=ON
cmake --build build --target terra-omni -j 5
