#!/usr/bin/env bash
# Chuẩn hóa + kiểm tra đầu vào (không dùng secret). Mọi giá trị đều coi là không tin cậy.
set -euo pipefail

MAX_LINKS=60          # tối đa link/lượt (sau khi mở rộng khoảng)
MAX_RANGE=50          # tối đa 50 tin trong một khoảng a-b

die() { echo "::error::$*"; exit 1; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=mask.sh
source "$SCRIPT_DIR/mask.sh"

EXPORT_ENV=0
[[ "${1:-}" == "--export-env" ]] && EXPORT_ENV=1

# Tests truyền INPUTS/PAYLOAD. Trên Actions đọc $GITHUB_EVENT_PATH — không đưa
# payload vào khối env của workflow (GitHub in khối đó ra log).
EVENT_NAME="${EVENT_NAME:-${GITHUB_EVENT_NAME:-}}"
if [[ "$EVENT_NAME" == "repository_dispatch" ]]; then
  if [[ -n "${PAYLOAD:-}" ]]; then
    SRC="${PAYLOAD}"
  else
    [[ -n "${GITHUB_EVENT_PATH:-}" && -f "$GITHUB_EVENT_PATH" ]] || die "không đọc được event"
    SRC="$(jq -c '.client_payload // {}' "$GITHUB_EVENT_PATH")"
  fi
  MODE="${EVENT_ACTION:-}"
  if [[ -z "$MODE" && -n "${GITHUB_EVENT_PATH:-}" && -f "$GITHUB_EVENT_PATH" ]]; then
    MODE="$(jq -r '.action // empty' "$GITHUB_EVENT_PATH")"
  fi
else
  if [[ -n "${INPUTS:-}" ]]; then
    SRC="${INPUTS}"
  else
    [[ -n "${GITHUB_EVENT_PATH:-}" && -f "$GITHUB_EVENT_PATH" ]] || die "không đọc được event"
    SRC="$(jq -c '.inputs // {}' "$GITHUB_EVENT_PATH")"
  fi
  MODE="$(jq -r '.mode // "selftest"' <<<"$SRC")"
fi

mask_prepare_src "$SRC"

get() { jq -r --arg k "$1" '.[$k] // "" | if type=="string" then . else tojson end' <<<"$SRC"; }

case "$MODE" in download|drive|selftest) ;; *) die "mode không hợp lệ" ;; esac

CHAT_ID="$(get chat_id)"; JOB_ID="$(get job_id)"; MSG_ID="$(get msg_id)"
[[ -z "$CHAT_ID" || "$CHAT_ID" =~ ^-?[0-9]{1,20}$ ]] || die "chat_id không hợp lệ"
[[ -z "$MSG_ID" || "$MSG_ID" =~ ^[0-9]{1,12}$ ]] || die "msg_id không hợp lệ"
[[ -z "$JOB_ID" ]] && JOB_ID="gh${GITHUB_RUN_ID:-0}"
[[ "$JOB_ID" =~ ^[A-Za-z0-9_-]{1,40}$ ]] || die "job_id không hợp lệ"

# Kiểm tra đường dẫn thư mục Drive (tương đối dưới DRIVE_ROOT)
check_path() {
  local p="$1"
  [[ ${#p} -le 200 ]] || die "đường dẫn quá dài"
  [[ "$p" != *$'\n'* && "$p" != *$'\r'* ]] || die "đường dẫn có ký tự xuống dòng"
  if LC_ALL=C grep -q '[[:cntrl:]]' <<<"$p"; then die "đường dẫn có ký tự điều khiển"; fi
  [[ "$p" != *'\'* && "$p" != *':'* && "$p" != *'"'* ]] || die "đường dẫn có ký tự cấm (\\ : \")"
  local seg parts=()
  IFS='/' read -r -a parts <<<"$p"
  for seg in "${parts[@]}"; do
    [[ "$seg" != ".." && "$seg" != "." ]] || die "đường dẫn có . hoặc .."
    [[ "$seg" != -* ]] || die "tên thư mục không được bắt đầu bằng -"
  done
}
norm_path() { local p="$1"; p="${p#/}"; p="${p%/}"; while [[ "$p" == *//* ]]; do p="${p//\/\//\/}"; done; printf '%s' "$p"; }

ACCOUNT="auto"; FOLDER=""; OP=""; DPATH=""; LINKS="[]"; COUNT=0; GROUP="false"; FILES="[]"; FCOUNT=0; EXPAND="true"

if [[ "$MODE" == "download" ]]; then
  ACCOUNT="$(get account)"; [[ -z "$ACCOUNT" ]] && ACCOUNT=auto
  case "$ACCOUNT" in auto|sub|main) ;; *) die "account không hợp lệ" ;; esac
  FOLDER="$(norm_path "$(get folder)")"; check_path "$FOLDER"

  RAW="$(jq -c '.links // empty' <<<"$SRC")"
  if [[ -z "$RAW" || "$RAW" == '""' ]]; then RAW='[]'; fi
  if jq -e 'type=="string"' >/dev/null <<<"$RAW"; then
    s="$(jq -r . <<<"$RAW")"
    if jq -e 'type=="array"' >/dev/null 2>&1 <<<"$s"; then RAW="$s"; else RAW="$(jq -Rc 'split(" ")|map(select(length>0))' <<<"$s")"; fi
  fi
  jq -e 'type=="array" and length<=200 and all(.[]; type=="string")' >/dev/null <<<"$RAW" || die "links phải là mảng chuỗi"

  RE='^https://t\.me/(c/[0-9]{5,20}(/[0-9]{1,10})?|[A-Za-z][A-Za-z0-9_]{3,31}(/[0-9]{1,10})?)/([0-9]{1,10})(-([0-9]{1,10}))?$'
  declare -A seen=(); out=()
  while IFS= read -r l; do
    l="${l%%\?*}"; l="${l/http:\/\//https://}"; l="${l/https:\/\/telegram.me\//https://t.me/}"
    [[ "$l" =~ $RE ]] || die "link không hợp lệ"
    base="${l%/*}"; a="${BASH_REMATCH[4]}"; b="${BASH_REMATCH[6]:-$a}"
    (( b >= a )) || die "khoảng ngược"
    (( b - a + 1 <= MAX_RANGE )) || die "khoảng quá lớn (tối đa $MAX_RANGE)"
    for ((i=a; i<=b; i++)); do
      u="$base/$i"
      [[ -n "${seen[$u]:-}" ]] && continue
      seen[$u]=1; out+=("$u")
    done
  done < <(jq -r '.[]' <<<"$RAW")
  COUNT=${#out[@]}
  if (( COUNT > 0 )); then
    LINKS="$(printf '%s\n' "${out[@]}" | jq -Rsc 'split("\n")|map(select(length>0))')"
  fi

  # Media chuyển tiếp (Worker gom): [{f:file_id, u:file_unique_id, s:size, n:tên file an toàn, l:link gốc hoặc ""}]
  FRAW="$(jq -c '.files // empty' <<<"$SRC")"
  if [[ -z "$FRAW" || "$FRAW" == '""' ]]; then FRAW='[]'; fi
  if jq -e 'type=="string"' >/dev/null <<<"$FRAW"; then FRAW="$(jq -r . <<<"$FRAW")"; fi
  jq -e --argjson max "$MAX_LINKS" '
    type=="array" and length<=$max and all(.[]; type=="object"
      and (.f|type=="string" and test("^[A-Za-z0-9_-]{20,255}$"))
      and (.u|type=="string" and test("^[A-Za-z0-9_-]{4,64}$"))
      and ((.s // 0)|type=="number" and . >= 0 and . < 100000000000 and floor == .)
      and (.n|type=="string" and test("^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$") and (contains("..")|not))
      and ((.l // "")|type=="string" and (. == "" or test("^https://t\\.me/(c/[0-9]{5,20}|[A-Za-z][A-Za-z0-9_]{3,31})/[0-9]{1,10}$"))))
    and ((map(.n)|unique|length) == length)' >/dev/null 2>&1 <<<"$FRAW" || die "files không hợp lệ"
  FILES="$(jq -c 'map({f, u, s: (.s // 0), n, l: (.l // "")})' <<<"$FRAW")"
  FCOUNT="$(jq 'length' <<<"$FILES")"

  (( COUNT + FCOUNT > 0 )) || die "không có link"
  (( COUNT + FCOUNT <= MAX_LINKS )) || die "quá nhiều mục ($(( COUNT + FCOUNT )) > $MAX_LINKS)"
  # expand=true: link trỏ vào 1 tin trong album -> tdl --group tải cả album (quét ±10 tin). false: chỉ đúng tin đó (/one, chuyển tiếp)
  EXPAND="$(get expand)"; case "$EXPAND" in ""|auto|true) EXPAND=true ;; false) ;; *) die "expand không hợp lệ" ;; esac
  # group=true: tin nhắn có nhiều link (hoặc khoảng) -> luôn là album. Mặc định: nhiều hơn 1 link sau khi mở rộng.
  G="$(get group)"; [[ "$G" == "auto" ]] && G=""
  case "$G" in true|false) GROUP="$G" ;; "") (( COUNT + FCOUNT > 1 )) && GROUP=true || GROUP=false ;; *) die "group không hợp lệ" ;; esac
elif [[ "$MODE" == "drive" ]]; then
  OP="$(get op)"; case "$OP" in ls|mkdir) ;; *) die "op không hợp lệ" ;; esac
  DPATH="$(norm_path "$(get path)")"; check_path "$DPATH"
  [[ "$OP" != "mkdir" || -n "$DPATH" ]] || die "mkdir cần tên thư mục"
fi

_gh_mask "$CHAT_ID"
_gh_mask "$FOLDER"
_gh_mask "$DPATH"
_gh_mask "$MSG_ID"
mask_parsed_links "$LINKS"
mask_files_json "$FILES"

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
{
  echo "mode=$MODE"; echo "links=$LINKS"; echo "count=$COUNT"; echo "account=$ACCOUNT"
  echo "op=$OP"; echo "chat_id=$CHAT_ID"; echo "job_id=$JOB_ID"; echo "msg_id=$MSG_ID"; echo "group=$GROUP"
  echo "expand=$EXPAND"; echo "fcount=$FCOUNT"
  d="EOF_$(openssl rand -hex 8)"
  echo "files<<$d"; printf '%s\n' "$FILES"; echo "$d"
  echo "folder<<$d"; printf '%s\n' "$FOLDER"; echo "$d"
  echo "path<<$d"; printf '%s\n' "$DPATH"; echo "$d"
} >> "$GITHUB_OUTPUT"
fi

if [[ "$EXPORT_ENV" -eq 1 && -n "${GITHUB_ENV:-}" ]]; then
  d="EOF_$(openssl rand -hex 8)"
  {
    echo "MODE=$MODE"
    echo "ACCOUNT=$ACCOUNT"
    echo "OP=$OP"
    echo "GROUP=$GROUP"
    echo "EXPAND=$EXPAND"
    echo "COUNT=$COUNT"
    echo "FCOUNT=$FCOUNT"
    echo "JOB_ID=$JOB_ID"
    echo "CHAT_ID=$CHAT_ID"
    echo "MSG_ID=$MSG_ID"
    echo "LINKS<<$d"; printf '%s\n' "$LINKS"; echo "$d"
    echo "FILES<<$d"; printf '%s\n' "$FILES"; echo "$d"
    echo "FOLDER<<$d"; printf '%s\n' "$FOLDER"; echo "$d"
    echo "DPATH<<$d"; printf '%s\n' "$DPATH"; echo "$d"
  } >> "$GITHUB_ENV"
fi

echo "mode=$MODE count=$COUNT files=$FCOUNT expand=$EXPAND account=$ACCOUNT job=$JOB_ID"
