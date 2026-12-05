#!/usr/bin/env bash
# /ls và /mkdir trên Drive (chỉ trong DRIVE_ROOT, mặc định Tlg).
set -euo pipefail
umask 077
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"
# shellcheck source=mask.sh
source "$SCRIPT_DIR/mask.sh"
mask_job_env
TMP="${RUNNER_TEMP:-/tmp}/tgdl"; mkdir -p "$TMP"; chmod 700 "$TMP"
TG() { bash "$SCRIPT_DIR/tg.sh" "$1" || true; }
RC="$TMP/rclone.conf"
if [[ -n "${CONF_RCLONE:-}" ]]; then printf '%s\n' "$CONF_RCLONE" > "$RC"; chmod 600 "$RC"; mask_rclone_conf "$RC"; fi
unset CONF_RCLONE
if [[ ! -s "$RC" ]] || ! rclone listremotes --config "$RC" | grep -qx 'gdrive:'; then
  TG "⚠️ Chưa cấu hình Drive (secret RCLONE_CONF)."; touch "$TMP/notified"; exit 1
fi
RCL=(rclone_safe --config "$RC" --retries 2 --timeout 2m --contimeout 30s)
REL=(); if [[ -n "${DPATH:-}" ]]; then IFS=/ read -r -a REL <<<"$(nfc "$DPATH")"; fi
T="$(dpath "${REL[@]+"${REL[@]}"}")"
S="$(dshow "${REL[@]+"${REL[@]}"}")"
case "$OP" in
  mkdir)
    "${RCL[@]}" mkdir "$T"
    TG "📁 Đã tạo: ${S}" ;;
  ls)
    "${RCL[@]}" mkdir "$(dpath)"
    if ! out="$("${RCL[@]}" lsjson --dirs-only "$T" 2>&1)"; then TG "❌ Không mở được ${S}"; exit 0; fi
    list="$(jq -r 'sort_by(.Name) | .[:80] | map("📂 " + .Name) | join("\n")' <<<"$out")"
    total="$(jq length <<<"$out")"
    TG "📁 ${S} (${total} thư mục)
${list:-(trống)}" ;;
esac
