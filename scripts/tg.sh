#!/usr/bin/env bash
# Gửi tin nhắn văn bản thuần (không parse_mode) tới chủ bot. Không in token.
# Chỉ gửi tới CHAT_ID nếu nó trùng OWNER_ID (nếu OWNER_ID có đặt).
set -uo pipefail
msg="${1:-}"
[[ -n "${TG_BOT_TOKEN:-}" ]] || { echo "(chưa có TG_BOT_TOKEN, bỏ qua báo Telegram)"; exit 0; }
chat="${CHAT_ID:-}"
[[ -z "$chat" ]] && chat="${OWNER_ID:-}"
[[ -n "$chat" ]] || { echo "(không có chat_id)"; exit 0; }
if [[ -n "${OWNER_ID:-}" && "$chat" != "$OWNER_ID" ]]; then echo "::warning::chat_id khác OWNER_ID, không gửi"; exit 0; fi
msg="${msg:0:3900}"
curl -fsS --max-time 20 --retry 2 -o /dev/null \
  --data-urlencode "chat_id=${chat}" --data-urlencode "text=${msg}" \
  --data-urlencode "disable_web_page_preview=true" \
  --config - <<<"url = \"https://api.telegram.org/bot${TG_BOT_TOKEN}/sendMessage\"" \
  || echo "::warning::gửi Telegram thất bại"
