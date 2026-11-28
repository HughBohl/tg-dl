#!/usr/bin/env bash
# /ls và /mkdir trên Drive (chỉ trong DRIVE_ROOT).
set -euo pipefail
umask 077
TMP="${RUNNER_TEMP:-/tmp}/tgdl"; mkdir -p "$TMP"; chmod 700 "$TMP"
TG() { bash "$(dirname "$0")/tg.sh" "$1" || true; }
RC="$TMP/rclone.conf"
[[ -n "${CONF_RCLONE:-}" ]] && printf '%s\n' "$CONF_RCLONE" > "$RC"
unset CONF_RCLONE
if [[ ! -s "$RC" ]] || ! rclone listremotes --config "$RC" | grep -qx 'gdrive:'; then
  TG "⚠️ Chưa cấu hình Drive (secret RCLONE_CONF)."; touch "${RUNNER_TEMP:-/tmp}/notified"; exit 1
fi
RCL=(rclone --config "$RC" --retries 2 --timeout 2m --contimeout 30s)
T="gdrive:${DRIVE_ROOT}${DPATH:+/$DPATH}"
S="Drive/${DRIVE_ROOT}${DPATH:+/$DPATH}"
case "$OP" in
  mkdir)
    "${RCL[@]}" mkdir "$T"
    TG "📁 Đã tạo: ${S}" ;;
  ls)
    "${RCL[@]}" mkdir "gdrive:${DRIVE_ROOT}"
    if ! out="$("${RCL[@]}" lsjson --dirs-only "$T" 2>&1)"; then TG "❌ Không mở được ${S}"; exit 0; fi
    list="$(jq -r 'sort_by(.Name) | .[:80] | map("📂 " + .Name) | join("\n")' <<<"$out")"
    total="$(jq length <<<"$out")"
    TG "📁 ${S} (${total} thư mục)
${list:-(trống)}" ;;
esac
