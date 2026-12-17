#!/bin/bash
# Run the same Tauri host as the installed app, with project-local workers.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
cargo build --release --locked --manifest-path backend/Cargo.toml --target-dir backend/target
cargo build --release --locked --manifest-path src-tauri/Cargo.toml --target-dir src-tauri/target
exec src-tauri/target/release/terra-desktop
