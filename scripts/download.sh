#!/usr/bin/env bash
# Tải từng link bằng tdl (trong sandbox) rồi rclone copy lên Drive. Không bao giờ in secret.
set -euo pipefail
umask 077

U=tdlrun
WORK=/home/$U/work
TMP="${RUNNER_TEMP:-/tmp}/tgdl"
mkdir -p "$TMP"; chmod 700 "$TMP"
TG() { bash "$(dirname "$0")/tg.sh" "$1" || true; }
as_u() { sudo -u "$U" env -i HOME=/home/$U PATH=/usr/bin:/bin LANG=C.UTF-8 "$@"; }

ACCESS_RE='CHANNEL_PRIVATE|CHANNEL_INVALID|PEER_ID_INVALID|USER_NOT_PARTICIPANT|CHAT_FORBIDDEN|USERNAME_NOT_OCCUPIED|USERNAME_INVALID|failed to get result from|input peer'
AUTH_RE='AUTH_KEY_UNREGISTERED|AUTH_KEY_DUPLICATED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|not authorized'

# ---------- secrets -> file (rồi xóa khỏi env) ----------
declare -A HAS=()
write_session() {
  local acct="$1" val="$2" f="$WORK/sess_$1.json"
  [[ -n "$val" ]] || return 0
  if ! printf '%s' "$val" | base64 -d 2>/dev/null | sudo -u "$U" sh -c "umask 077; cat > '$f'"; then
    echo "::warning::TDL_SESSION_${acct^^} không phải base64 hợp lệ"; return 0
  fi
  if sudo cat "$f" | jq -e 'type=="object" and (.default|type=="object")' >/dev/null 2>&1; then HAS[$acct]=1
  else echo "::warning::TDL_SESSION_${acct^^} sai định dạng"; sudo shred -fuz "$f" || true; fi
}
write_session sub "${TDL_SESSION_SUB:-}"
write_session main "${TDL_SESSION_MAIN:-}"
unset TDL_SESSION_SUB TDL_SESSION_MAIN

RC="$TMP/rclone.conf"
if [[ -n "${CONF_RCLONE:-}" ]]; then printf '%s\n' "$CONF_RCLONE" > "$RC"; fi
unset CONF_RCLONE

case "$ACCOUNT" in
  sub)  ORDER=(sub) ;;
  main) ORDER=(main) ;;
  *)    ORDER=(sub main) ;;
esac
avail=(); for a in "${ORDER[@]}"; do [[ -n "${HAS[$a]:-}" ]] && avail+=("$a"); done
if (( ${#avail[@]} == 0 )); then
  TG "⚠️ Job ${JOB_ID}: chưa có session Telegram cho tài khoản '${ACCOUNT}' (secret TDL_SESSION_SUB/TDL_SESSION_MAIN). Chưa tải gì."
  touch "${RUNNER_TEMP:-/tmp}/notified"; exit 1
fi
if [[ ! -s "$RC" ]] || ! rclone listremotes --config "$RC" | grep -qx 'gdrive:'; then
  TG "⚠️ Job ${JOB_ID}: chưa cấu hình Drive (secret RCLONE_CONF với remote tên 'gdrive'). Chưa tải gì."
  touch "${RUNNER_TEMP:-/tmp}/notified"; exit 1
fi
RCL=(rclone --config "$RC" --retries 3 --low-level-retries 10 --timeout 10m --contimeout 30s)

DEST="gdrive:${DRIVE_ROOT}${FOLDER:+/$FOLDER}"
SHOWN="Drive/${DRIVE_ROOT}${FOLDER:+/$FOLDER}"
"${RCL[@]}" mkdir "$DEST"
FID="$("${RCL[@]}" lsjson --stat "$DEST" 2>/dev/null | jq -r '.ID // empty' || true)"
FURL=""; [[ -n "$FID" ]] && FURL="https://drive.google.com/drive/folders/${FID}"

mapfile -t L < <(jq -r '.[]' <<<"$LINKS")
N=${#L[@]}
TG "⏳ Job ${JOB_ID}: bắt đầu ${N} link → ${SHOWN} (tài khoản: ${ACCOUNT})"

human() { numfmt --to=iec --suffix=B "$1" 2>/dev/null || echo "${1}B"; }
lasterr() { grep -E -i 'error|failed|rpc' "$1" | tail -1 | sed -E 's/[[:cntrl:]]//g' | cut -c1-200; }

ok=0; bad=0; declare -A DEAD=()
for ((i=0; i<N; i++)); do
  link="${L[$i]}"; n=$((i+1))
  path="${link#https://t.me/}"; IFS=/ read -r -a seg <<<"$path"
  if [[ "${seg[0]}" == "c" ]]; then chat="${seg[1]}"; else chat="${seg[0]}"; fi
  msg="${seg[${#seg[@]}-1]}"

  free_kb=$(df --output=avail -k "$WORK" | tail -1)
  if (( free_kb < 3*1024*1024 )); then TG "❌ ${n}/${N} ${link}: máy chạy hết dung lượng"; bad=$((bad+1)); continue; fi

  d="$WORK/l$n"; done_ok=""; reason=""
  for a in "${avail[@]}"; do
    [[ -n "${DEAD[$a]:-}" ]] && continue
    as_u sh -c "umask 077; rm -rf '$d'; mkdir -p '$d'"
    log="$TMP/l${n}_$a.log"
    set +e
    as_u timeout --kill-after=30s 45m /opt/tdl/tdl \
      --storage "type=file,path=$WORK/sess_$a.json" -n default \
      --reconnect-timeout 2m -l 1 -t 4 --delay "${DL_DELAY}" \
      dl -u "$link" --group --restart -d "$d" </dev/null >"$log" 2>&1
    rc=$?
    set -e
    if (( rc == 0 )); then done_ok="$a"; break; fi
    if grep -Eq "$AUTH_RE" "$log"; then DEAD[$a]=1; reason="session '$a' hết hạn/bị thu hồi, cần đăng nhập lại"; TG "⚠️ Session tài khoản '$a' không còn hiệu lực."; continue; fi
    if (( rc == 124 || rc == 137 )); then reason="quá thời gian 45 phút"; break; fi
    if grep -Eq "$ACCESS_RE" "$log"; then reason="tài khoản '$a' không vào được nhóm/tin này"; continue; fi
    reason="$(lasterr "$log")"; [[ -z "$reason" ]] && reason="tdl lỗi (mã $rc)"
    break
  done

  if [[ -z "$done_ok" ]]; then
    TG "❌ ${n}/${N} ${link}: ${reason}"; bad=$((bad+1))
    sudo rm -rf "$d"; continue
  fi

  if [[ "${SAVE_CAPTION}" == "true" ]]; then
    set +e
    as_u timeout 3m /opt/tdl/tdl --storage "type=file,path=$WORK/sess_$done_ok.json" -n default \
      chat export -c "$chat" -T id -i "$msg,$msg" --with-content --all -o "$d/.cap.json" </dev/null >/dev/null 2>&1
    set -e
    txt="$(sudo cat "$d/.cap.json" 2>/dev/null | jq -r '[.messages[]?.text // empty] | map(select(length>0)) | join("\n\n")' 2>/dev/null || true)"
    sudo rm -f "$d/.cap.json"
    if [[ -n "$txt" ]]; then printf '%s\n\n%s\n' "$link" "$txt" | sudo -u "$U" sh -c "cat > '$d/${chat}_${msg}_caption.txt'"; fi
  fi

  up="$TMP/up$n"; sudo rm -rf "$up"; sudo mv "$d" "$up"; sudo chown -R "$(id -u):$(id -g)" "$up"
  nf=$(find "$up" -type f | wc -l)
  if (( nf == 0 )); then TG "⚠️ ${n}/${N} ${link}: tin này không có media"; bad=$((bad+1)); rm -rf "$up"; continue; fi
  size=$(du -sb "$up" | cut -f1)
  names="$(find "$up" -type f -printf '%f\n' | sort | head -5 | sed 's/^/• /')"
  if "${RCL[@]}" copy "$up" "$DEST" --transfers 2 --stats 0 >"$TMP/rc$n.log" 2>&1; then
    ok=$((ok+1))
    TG "✅ ${n}/${N} (${done_ok}) ${nf} file, $(human "$size") → ${SHOWN}
${names}"
  else
    bad=$((bad+1))
    TG "❌ ${n}/${N} ${link}: upload Drive lỗi: $(lasterr "$TMP/rc$n.log")"
  fi
  find "$up" -type f -exec shred -fuz -n 1 {} + 2>/dev/null || true; rm -rf "$up"
  if (( n < N )); then sleep 3; fi
done

TG "🏁 Job ${JOB_ID} xong: ${ok} thành công, ${bad} lỗi / ${N} link.
📁 ${SHOWN}${FURL:+
${FURL}}"
echo "done ok=$ok bad=$bad"
