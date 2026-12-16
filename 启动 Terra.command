#!/bin/zsh
if [[ -x /Applications/Terra.app/Contents/MacOS/Terra ]]; then
  exec /usr/bin/open /Applications/Terra.app
fi
cd -- "${0:A:h}" || exit 1
exec ./mac/run.sh
