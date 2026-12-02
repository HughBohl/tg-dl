#!/usr/bin/env bash
# Tin nhắn trạng thái sống trên Telegram: gửi 1 tin rồi sửa (tối đa ~1 lần/4 giây), có nút "❌ Hủy".
# Dùng bằng cách source; chạy trực tiếp: status.sh <error|canceled|info> "<nội dung>"  (dùng ở bước báo lỗi/hủy).
# Cần env: TG_BOT_TOKEN, CHAT_ID (hoặc OWNER_ID), JOB_ID; tuỳ chọn MSG_ID (tin có sẵn do Worker tạo).
# shellcheck source=lib.sh
declare -F redact >/dev/null || source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
_ST_DIR="${RUNNER_TEMP:-/tmp}/tgdl"
mkdir -p "$_ST_DIR"; chmod 700 "$_ST_DIR" 2>/dev/null || true
export LC_ALL=C.UTF-8 LANG=C.UTF-8
ST_MIN_INTERVAL="${ST_MIN_INTERVAL:-4}"
_ST_API="https://api.telegram.org"
if [[ "${TG_API_TEST:-}" =~ ^http://127\.0\.0\.1:[0-9]{2,5}$ ]]; then _ST_API="$TG_API_TEST"; fi  # chỉ cho e2e cục bộ

_st_chat() {
  local c="${CHAT_ID:-}" first
  first="${OWNER_ID%%,*}"; first="${first//[[:space:]]/}"
  [[ -z "$c" ]] && c="$first"
  if [[ -n "${OWNER_ID:-}" ]]; then
    case ",${OWNER_ID//[[:space:]]/}," in *",$c,"*) ;; *) return 1 ;; esac
  fi
  [[ -n "$c" ]] || return 1
  printf '%s' "$c"
}

# _st_call <method> <json>: gọi Bot API, token không lên dòng lệnh. In JSON trả về.
_st_call() {
  local f; f="$(mktemp "$_ST_DIR/req.XXXXXX")"
  redact "$2" > "$f"   # không bao giờ để lộ token trong tin gửi đi
  curl -sS --max-time 15 -H 'content-type: application/json' --data-binary "@$f" \
    --config - <<<"url = \"${_ST_API}/bot${TG_BOT_TOKEN}/$1\"" 2>/dev/null || true
  rm -f "$f"
}

_st_kb() { jq -nc --arg d "c:${JOB_ID}" '{inline_keyboard:[[{text:"❌ Hủy",callback_data:$d}]]}'; }

st_bar() { # st_bar <0-100>
  local p="${1:-0}" n i out=""
  (( p < 0 )) && p=0; (( p > 100 )) && p=100
  n=$(( p / 10 ))
  for ((i=0;i<10;i++)); do (( i < n )) && out+="▰" || out+="▱"; done
  printf '%s' "$out"
}

# st_init: dùng tin có sẵn (MSG_ID) hoặc gửi tin mới. Lưu id vào file.
st_init() {
  [[ -n "${TG_BOT_TOKEN:-}" ]] || return 0
  local chat; chat="$(_st_chat)" || return 0
  if [[ -n "${MSG_ID:-}" ]]; then printf '%s' "$MSG_ID" > "$_ST_DIR/st_msg"; return 0; fi
  local body r id
  local t="⏳ Job ${JOB_ID}: đang khởi động…"
  [[ -n "${SAVE_LINE:-}" ]] && t+=$'\n'"$SAVE_LINE"
  body="$(jq -nc --arg c "$chat" --arg t "$t" --argjson k "$(_st_kb)" \
    '{chat_id:$c,text:$t,reply_markup:$k,disable_web_page_preview:true}')"
  r="$(_st_call sendMessage "$body")"
  id="$(jq -r '.result.message_id // empty' <<<"$r" 2>/dev/null || true)"
  [[ -n "$id" ]] && printf '%s' "$id" > "$_ST_DIR/st_msg"
  return 0
}

# st_push <text> [force]: sửa tin trạng thái, có nút Hủy. Giới hạn tần suất; bỏ qua nếu nội dung không đổi.
st_push() {
  [[ -n "${TG_BOT_TOKEN:-}" && -f "$_ST_DIR/st_msg" && ! -f "$_ST_DIR/final" ]] || return 0
  local text="$1" force="${2:-}" now last
  now="$(date +%s)"; last="$(cat "$_ST_DIR/st_last" 2>/dev/null || echo 0)"
  if [[ -z "$force" ]] && (( now - last < ST_MIN_INTERVAL )); then return 0; fi
  [[ "$text" == "$(cat "$_ST_DIR/st_text" 2>/dev/null || true)" ]] && return 0
  local chat id body r; chat="$(_st_chat)" || return 0; id="$(cat "$_ST_DIR/st_msg")"
  body="$(jq -nc --arg c "$chat" --argjson m "$id" --arg t "${text:0:3900}" --argjson k "$(_st_kb)" \
    '{chat_id:$c,message_id:$m,text:$t,reply_markup:$k,disable_web_page_preview:true}')"
  r="$(_st_call editMessageText "$body")"
  if jq -e '.ok==true' >/dev/null 2>&1 <<<"$r"; then
    printf '%s' "$now" > "$_ST_DIR/st_last"; printf '%s' "$text" > "$_ST_DIR/st_text"
  elif jq -e '.error_code==429' >/dev/null 2>&1 <<<"$r"; then
    local ra; ra="$(jq -r '.parameters.retry_after // 10' <<<"$r")"
    printf '%s' "$(( now + ra ))" > "$_ST_DIR/st_last"
  elif grep -q 'not modified' <<<"$r"; then
    printf '%s' "$now" > "$_ST_DIR/st_last"; printf '%s' "$text" > "$_ST_DIR/st_text"
  fi
  return 0
}

# st_final <text>: sửa tin trạng thái thành kết quả cuối (bỏ nút Hủy) và gửi 1 tin mới để có thông báo đẩy.
st_final() {
  [[ -n "${TG_BOT_TOKEN:-}" ]] || { echo "(chưa có TG_BOT_TOKEN, bỏ qua báo Telegram)"; return 0; }
  [[ -f "$_ST_DIR/final" ]] && return 0
  : > "$_ST_DIR/final"
  local text="${1:0:3900}" chat id body; chat="$(_st_chat)" || return 0
  if [[ -f "$_ST_DIR/st_msg" ]]; then
    id="$(cat "$_ST_DIR/st_msg")"
    body="$(jq -nc --arg c "$chat" --argjson m "$id" --arg t "$text" \
      '{chat_id:$c,message_id:$m,text:$t,reply_markup:{inline_keyboard:[]},disable_web_page_preview:true}')"
    _st_call editMessageText "$body" >/dev/null
  fi
  body="$(jq -nc --arg c "$chat" --arg t "$text" '{chat_id:$c,text:$t,disable_web_page_preview:true}')"
  _st_call sendMessage "$body" >/dev/null
  return 0
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -uo pipefail
  if [[ ! -f "$_ST_DIR/st_msg" && -n "${MSG_ID:-}" ]]; then printf '%s' "$MSG_ID" > "$_ST_DIR/st_msg"; fi
  case "${1:-}" in
    error)    st_final "${2:-❌ Job ${JOB_ID:-?} lỗi.}" ;;
    canceled) st_final "${2:-⏹ Job ${JOB_ID:-?} đã bị hủy.}" ;;
    info)     st_final "${2:-}" ;;
    *) echo "usage: status.sh error|canceled|info <text>"; exit 2 ;;
  esac
fi
