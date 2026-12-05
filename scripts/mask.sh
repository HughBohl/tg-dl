#!/usr/bin/env bash
# Đăng ký ::add-mask:: cho chat id, link Telegram, đường dẫn Drive và tên file.
# Chỉ được source. Gọi sớm, trước khi in bất kỳ giá trị nào ra log.
# GitHub chỉ che trong job hiện tại, và không che chuỗi ngắn hơn 3 ký tự.

# _gh_mask <chuỗi>: một giá trị, hoặc từng dòng nếu có xuống dòng.
_gh_mask() {
  local v="${1:-}"
  [[ -n "$v" ]] || return 0
  if [[ "$v" == *$'\n'* || "$v" == *$'\r'* ]]; then
    local line
    while IFS= read -r line || [[ -n "$line" ]]; do
      _gh_mask "$line"
    done <<<"$v"
    return 0
  fi
  [[ ${#v} -ge 3 ]] || return 0
  printf '::add-mask::%s\n' "$v"
}

# mask_prepare_src <json>: che các trường đầu vào và mọi URL t.me trong JSON thô.
mask_prepare_src() {
  python3 -c '
import json, re, sys

def emit(v):
    if v is None:
        return
    if not isinstance(v, str):
        v = str(v)
    v = v.strip()
    if len(v) < 3:
        return
    if "\n" in v or "\r" in v:
        for line in v.splitlines():
            emit(line)
        return
    print("::add-mask::" + v, flush=True)

raw = sys.argv[1]
for m in re.finditer(r"https?://(?:t\.me|telegram\.me)/[^\s\"\x27<>\\]+", raw, re.I):
    emit(m.group(0).rstrip(").,;"))
try:
    obj = json.loads(raw)
except Exception:
    sys.exit(0)
if not isinstance(obj, dict):
    sys.exit(0)

for k in ("chat_id", "folder", "path", "msg_id"):
    emit(obj.get(k))

links = obj.get("links")
if isinstance(links, str):
    emit(links)
    try:
        links = json.loads(links)
    except Exception:
        for p in re.split(r"[\s,]+", links):
            emit(p)
if isinstance(links, list):
    for x in links:
        emit(x if isinstance(x, str) else None)

files = obj.get("files")
if isinstance(files, str):
    emit(files)
    try:
        files = json.loads(files)
    except Exception:
        files = None
if isinstance(files, list):
    for it in files:
        if not isinstance(it, dict):
            continue
        for k in ("f", "u", "n", "l"):
            emit(it.get(k))
' "${1:-}" 2>/dev/null || true
}

# mask_parsed_links <json array>: mỗi link đã mở rộng khoảng.
mask_parsed_links() {
  python3 -c '
import json, sys
def emit(v):
    if isinstance(v, str) and len(v.strip()) >= 3 and "\n" not in v:
        print("::add-mask::" + v.strip(), flush=True)
try:
    arr = json.loads(sys.argv[1] or "[]")
except Exception:
    sys.exit(0)
if isinstance(arr, list):
    for x in arr:
        emit(x)
' "${1:-[]}" 2>/dev/null || true
}

# mask_files_json <json array [{f,u,n,l}]>
mask_files_json() {
  python3 -c '
import json, sys
def emit(v):
    if isinstance(v, str) and len(v.strip()) >= 3 and "\n" not in v:
        print("::add-mask::" + v.strip(), flush=True)
try:
    arr = json.loads(sys.argv[1] or "[]")
except Exception:
    sys.exit(0)
if not isinstance(arr, list):
    sys.exit(0)
for it in arr:
    if isinstance(it, dict):
        for k in ("f", "u", "n", "l"):
            emit(it.get(k))
' "${1:-[]}" 2>/dev/null || true
}

# mask_job_env: che các biến môi trường nhạy cảm đã có sẵn (bước sau prepare --export-env, hoặc e2e).
mask_job_env() {
  _gh_mask "${CHAT_ID:-}"
  _gh_mask "${FOLDER:-}"
  _gh_mask "${DPATH:-}"
  _gh_mask "${MSG_ID:-}"
  mask_parsed_links "${LINKS:-[]}"
  mask_files_json "${FILES:-[]}"
}
