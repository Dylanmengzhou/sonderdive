#!/bin/zsh
cd -- "${0:A:h}" || exit 1
if [[ -d .debug/recordings ]]; then
  open .debug/recordings
elif [[ -d .debug ]]; then
  open .debug
else
  echo "首次开启语音后会生成日志。"
fi
