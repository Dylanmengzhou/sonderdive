#!/bin/zsh
cd -- "${0:A:h}" || exit 1
app_logs="$HOME/Library/Application Support/Terra"
if [[ -d "$app_logs/recordings" ]]; then
  open "$app_logs/recordings"
elif [[ -d .debug/recordings ]]; then
  open .debug/recordings
elif [[ -d "$app_logs" ]]; then
  open "$app_logs"
elif [[ -d .debug ]]; then
  open .debug
else
  echo "首次开启语音后会生成日志。"
fi
