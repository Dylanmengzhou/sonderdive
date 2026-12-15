#!/bin/zsh
set -eu
cd "${0:A:h}"
umask 077
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
ulimit -c 0
url=http://127.0.0.1:19745/
check_service() {
  curl --noproxy '*' --max-time 1 -fs "${url}status" | grep -Fq '"app":"terra-minicpm"'
}
if ! check_service; then
  mkdir -p .local
  node --input-type=module <<'JS'
import {spawn} from 'node:child_process'
import {writeFileSync,openSync} from 'node:fs'
const log=openSync('.local/service.log','w',0o600)
const p=spawn(process.execPath,['server.js'],{detached:true,stdio:['ignore',log,log]})
writeFileSync('.local/server.pid',String(p.pid))
p.unref()
JS
  for i in {1..50}; do
    if check_service; then break; fi
    sleep .2
  done
  if ! check_service; then
    echo "启动失败，请检查 .local/service.log"
    exit 1
  fi
fi
if [[ "${1:-}" != '--background' ]]; then open "$url"; fi
