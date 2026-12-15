#!/bin/zsh
set -eu
cd "${0:A:h}"
if [[ ! -f .local/server.pid ]]; then echo '试用服务未运行'; exit 0; fi
pid=$(cat .local/server.pid)
if [[ "$pid" != <-> || "$pid" -le 1 ]]; then exit 1; fi
if /usr/sbin/lsof -a -p "$pid" -d cwd -Fn | grep -Fxq "n$PWD" &&
   /usr/sbin/lsof -a -p "$pid" -iTCP:19745 -sTCP:LISTEN -nP >/dev/null &&
   curl --noproxy '*' -fs --max-time 2 http://127.0.0.1:19745/status | grep -Fq '"app":"terra-minicpm"'; then
  kill -TERM "$pid"
  rm -f .local/server.pid
  echo '已停止 MiniCPM 试用服务'
else
  echo '没有找到本目录启动的 MiniCPM 试用服务'
fi
