#!/bin/zsh
cd -- "${0:A:h}" || exit 1
export PATH="$HOME/.volta/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
exec node mac/live.js --kleki
