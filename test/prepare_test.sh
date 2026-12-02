#!/usr/bin/env bash
# Kiểm tra scripts/prepare.sh (không cần secret, chạy được ở máy bất kỳ có bash + jq + openssl).
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fail=0
run() { # run <inputs_json> -> in GITHUB_OUTPUT ra $OUT, trả mã thoát
  OUT="$(mktemp)"; GITHUB_OUTPUT="$OUT" EVENT_NAME=workflow_dispatch EVENT_ACTION="" PAYLOAD='{}' INPUTS="$1" bash "$ROOT/scripts/prepare.sh" >/dev/null 2>&1
}
val() { awk -v k="$1" -F= '$1==k{print substr($0, length(k)+2); exit}' "$OUT"; }
blk() { awk -v k="$1" 'f&&$0==d{exit} f{print} index($0,k"<<")==1{d=substr($0,length(k)+3); f=1}' "$OUT"; }
ok() { if eval "$2"; then echo "OK   $1"; else echo "FAIL $1"; fail=1; fi; }
F1='{"f":"AgACAgUAAxkBAAI000001_fileid_xx","u":"AQAD00001x","s":5000,"n":"fwd_001_AQAD00001x.jpg","l":""}'
F2='{"f":"AgACAgUAAxkBAAI000002_fileid_xx","u":"AQAD00002x","s":0,"n":"fwd_002_AQAD00002x.mp4","l":"https://t.me/chanA/12"}'
mk() { jq -cn --arg links "$1" --arg files "$2" --arg expand "${3:-}" --arg group "${4:-auto}" '{mode:"download",links:$links,files:$files,account:"auto",folder:"",chat_id:"111",job_id:"j1",msg_id:"",group:$group,expand:$expand}'; }

run "$(mk '["https://t.me/c/123456/5"]' '[]' true)"; ok "link thường" '[[ $? -eq 0 && "$(val count)" == 1 && "$(val fcount)" == 0 && "$(val expand)" == true && "$(val group)" == false ]]'
run "$(mk '[]' "[$F1,$F2]" false)"; ok "chỉ file chuyển tiếp" '[[ $? -eq 0 && "$(val fcount)" == 2 && "$(val count)" == 0 && "$(val expand)" == false && "$(val group)" == true ]]'
ok "files được giữ nguyên (2 mục, có link gốc)" '[[ "$(blk files | jq -r ".[1].l")" == "https://t.me/chanA/12" && "$(blk files | jq length)" == 2 ]]'
run "$(mk '' "[$F1]" '')"; ok "links rỗng + 1 file, expand mặc định true, group=false" '[[ $? -eq 0 && "$(val fcount)" == 1 && "$(val expand)" == true && "$(val group)" == false ]]'
run "$(mk '[]' '[]')"; ok "không có gì -> lỗi" '[[ $? -ne 0 ]]'
run "$(mk '[]' "[${F1/fwd_001/..\/..\/etc}]")"; ok "tên file có ../ -> lỗi" '[[ $? -ne 0 ]]'
run "$(mk '[]' "[${F1/AgACAgUAAxkBAAI000001_fileid_xx/bad id;rm}]")"; ok "file_id xấu -> lỗi" '[[ $? -ne 0 ]]'
run "$(mk '[]' "[${F2/https:\/\/t.me\/chanA\/12/https:\/\/evil.com\/x\/1}]")"; ok "link gốc lạ -> lỗi" '[[ $? -ne 0 ]]'
run "$(mk '[]' "[$F1,$F1]")"; ok "trùng tên file -> lỗi" '[[ $? -ne 0 ]]'
run "$(mk '[]' "[$F1]" maybe)"; ok "expand lạ -> lỗi" '[[ $? -ne 0 ]]'
many="[$(for i in $(seq 1 61); do printf '%s{"f":"AgACAgUAAxkBAAI000001_fileid_xx","u":"AQAD00001x","s":1,"n":"fwd_%03d.jpg","l":""}' "$([[ $i -gt 1 ]] && echo ,)" "$i"; done)]"
run "$(mk '[]' "$many")"; ok "quá 60 file -> lỗi" '[[ $? -ne 0 ]]'
run "$(mk '["https://t.me/c/123456/1-50"]' "[$F1,$F2]")"; ok "50 link + 2 file = 52 <= 60" '[[ $? -eq 0 && "$(val count)" == 50 ]]'
run "$(mk '["https://t.me/c/123456/1-50"]' "$(jq -c '.[0:11]' <<<"$many")")"; ok "50 link + 11 file > 60 -> lỗi" '[[ $? -ne 0 ]]'
exit $fail
