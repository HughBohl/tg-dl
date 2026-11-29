#!/usr/bin/env bash
# Gửi tin nhắn văn bản thuần (không parse_mode) tới cuộc chat đã yêu cầu.
# OWNER_ID: danh sách ID cách nhau bởi dấu phẩy (vd. 111,222). Chỉ gửi nếu đích nằm trong danh sách.
# Nếu không có CHAT_ID thì gửi tới ID đầu tiên.
set -uo pipefail
msg="${1:-}"
[[ -n "${TG_BOT_TOKEN:-}" ]] || { echo "(chưa có TG_BOT_TOKEN, bỏ qua báo Telegram)"; exit 0; }

OWNERS=()
IFS=',' read -r -a _raw <<< "${OWNER_ID:-}"
for p in "${_raw[@]}"; do
  p="${p#"${p%%[![:space:]]*}"}"
  p="${p%"${p##*[![:space:]]}"}"
  [[ -z "$p" ]] && continue
  if [[ ! "$p" =~ ^-?[0-9]{1,20}$ ]]; then
    echo "::warning::OWNER_ID có mục không phải số, bỏ qua mục đó"
    continue
  fi
  dup=0
  for o in "${OWNERS[@]+"${OWNERS[@]}"}"; do [[ "$o" == "$p" ]] && { dup=1; break; }; done
  (( dup )) || OWNERS+=("$p")
done

in_owners() {
  local x="$1" o
  for o in "${OWNERS[@]+"${OWNERS[@]}"}"; do [[ "$o" == "$x" ]] && return 0; done
  return 1
}

chat="${CHAT_ID:-}"
if [[ -z "$chat" ]]; then
  chat="${OWNERS[0]:-}"
fi
[[ -n "$chat" ]] || { echo "(không có chat_id)"; exit 0; }
if (( ${#OWNERS[@]} > 0 )) && ! in_owners "$chat"; then
  echo "::warning::chat_id không nằm trong OWNER_ID, không gửi"
  exit 0
fi
# shellcheck source=lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
msg="$(redact "${msg:0:3900}")"
curl -fsS --max-time 20 --retry 2 -o /dev/null \
  --data-urlencode "chat_id=${chat}" --data-urlencode "text=${msg}" \
  --data-urlencode "disable_web_page_preview=true" \
  --config - <<<"url = \"https://api.telegram.org/bot${TG_BOT_TOKEN}/sendMessage\"" \
  || echo "::warning::gửi Telegram thất bại"
