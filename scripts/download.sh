#!/usr/bin/env bash
# Tải từng link bằng tdl (trong sandbox), tự chia thư mục Drive, đẩy lên bằng rclone và cập nhật tin trạng thái.
# Chỉ lấy media (ảnh/video/tệp). Không lưu chú thích/văn bản. Không bao giờ in secret.
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"
# shellcheck source=status.sh
source "$SCRIPT_DIR/status.sh"

U=tdlrun
WORK=/home/$U/work
TMP="${RUNNER_TEMP:-/tmp}/tgdl"
mkdir -p "$TMP" "$TMP/stage"; chmod 700 "$TMP"
as_u() { sudo -u "$U" env -i HOME=/home/$U PATH=/usr/bin:/bin LANG=C.UTF-8 LC_ALL=C.UTF-8 "$@"; }

ACCESS_RE='CHANNEL_PRIVATE|CHANNEL_INVALID|PEER_ID_INVALID|USER_NOT_PARTICIPANT|CHAT_FORBIDDEN|USERNAME_NOT_OCCUPIED|USERNAME_INVALID|failed to get result from|input peer'
AUTH_RE='AUTH_KEY_UNREGISTERED|AUTH_KEY_DUPLICATED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|not authorized'
GROUP="${GROUP:-false}"        # true = tin nhắn có nhiều link -> luôn là album
CUSTOM="$(nfc "${FOLDER:-}")"  # thư mục tuỳ chọn (từ /cd), chuẩn hóa NFC; rỗng = tự chia
SAVE_LINE="$(dest_line "$CUSTOM" "$GROUP")"

human() { numfmt --to=iec --suffix=B "$1" 2>/dev/null || echo "${1}B"; }
lasterr() { { grep -E -i 'error|failed|rpc' "$1" | tail -1 | sed -E 's/[[:cntrl:]]//g' | cut -c1-200 || true; } | { IFS= read -r x || true; redact "${x:-}"; }; }
fatal() { st_final "❌ Job ${JOB_ID}: $1"; : > "$TMP/notified"; exit 1; }

# ---------- trạng thái ----------
PHASE=prepare; LINK_I=0; LINK_N=0; FILES_DONE=0; CUR_NAME=""; CUR_PCT=0; FAILS=0; UP_DONE=0; UP_TOTAL=0; BEST=0; DEST_TXT=""
render() {
  local ph label dlfrac upfrac overall
  case "$PHASE" in
    prepare)   label="🔧 Chuẩn bị" ;;
    download)  label="⬇️ Đang tải" ;;
    upload)    label="☁️ Đang tải lên Drive" ;;
    *)         label="$PHASE" ;;
  esac
  ph="$PHASE"
  if (( LINK_N > 0 )); then
    if [[ "$ph" == "download" ]]; then dlfrac=$(( ( (LINK_I-1)*100 + CUR_PCT ) / LINK_N )); else dlfrac=100; fi
  else dlfrac=0; fi
  if [[ "$ph" == "upload" && "$UP_TOTAL" -gt 0 ]]; then upfrac=$(( UP_DONE*100 / UP_TOTAL )); else upfrac=0; fi
  overall=$(( (dlfrac*60 + upfrac*40) / 100 ))
  (( overall < BEST )) && overall=$BEST
  BEST=$overall
  local out bar
  bar="$(st_bar "$overall")"
  out="$label · job ${JOB_ID}
${bar} ${overall}%
${SAVE_LINE}"
  if [[ "$ph" == "download" ]]; then
    out+="
${ITEM_LBL} ${LINK_I}/${LINK_N} · ${FILES_DONE} file đã tải"
    local pcttxt=""
    if (( CUR_PCT > 0 )); then pcttxt=" (${CUR_PCT}%)"; fi
    if [[ -n "$CUR_NAME" ]]; then out+="
📄 ${CUR_NAME:0:70}${pcttxt}"; fi
  elif [[ "$ph" == "upload" ]]; then
    out+="
📤 ${UP_DONE}/${UP_TOTAL} file lên ${DEST_TXT}"
  fi
  if (( FAILS > 0 )); then out+="
⚠️ ${FAILS} link lỗi"; fi
  printf '%s' "$out"
}
push() { st_push "$(render)" "${1:-}"; }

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
if [[ -n "${CONF_RCLONE:-}" ]]; then printf '%s\n' "$CONF_RCLONE" > "$RC"; chmod 600 "$RC"; mask_rclone_conf "$RC"; fi
unset CONF_RCLONE

st_init
mapfile -t L < <(jq -r '.[]' <<<"${LINKS:-[]}")
NL=${#L[@]}
# media chuyển tiếp (đã kiểm tra ở prepare.sh): mỗi mục {f,u,s,n,l}
FILES="${FILES:-[]}"; jq -e 'type=="array"' >/dev/null 2>&1 <<<"$FILES" || FILES='[]'
NF="$(jq 'length' <<<"$FILES")"
N=$((NL + NF)); LINK_N=$N
EXPAND="${EXPAND:-true}"; [[ "$EXPAND" == false ]] || EXPAND=true
ITEM_LBL="🔗 Link"; (( NF > 0 )) && ITEM_LBL="📎 Mục"
push force

case "$ACCOUNT" in sub) ORDER=(sub) ;; main) ORDER=(main) ;; *) ORDER=(sub main) ;; esac
avail=(); for a in "${ORDER[@]}"; do [[ -n "${HAS[$a]:-}" ]] && avail+=("$a"); done
# link rời cần session; media chuyển tiếp không có link gốc thì tải qua Bot API, không cần session
if (( NL > 0 )) && (( ${#avail[@]} == 0 )); then fatal "chưa có session Telegram cho tài khoản '${ACCOUNT}' (secret TDL_SESSION_SUB / TDL_SESSION_MAIN). Chưa tải gì."; fi
if [[ ! -s "$RC" ]] || ! rclone listremotes --config "$RC" | grep -qx 'gdrive:'; then
  fatal "chưa cấu hình Drive (secret RCLONE_CONF với remote tên 'gdrive'). Chưa tải gì."
fi
RCL=(rclone_safe --config "$RC" --retries 3 --low-level-retries 10 --timeout 10m --contimeout 30s)

if check_cancel; then st_final "⏹ Job ${JOB_ID} đã bị hủy trước khi chạy."; : > "$TMP/notified"; exit 0; fi

# ---------- tải ----------
monitor() { # monitor <thư mục tdl> <log> <chỉ số link> <số file đã có trước đó>
  local dir="$1" log="$2" lastchk=0 now
  LINK_I="$3"; local base="$4"
  while :; do
    sleep 2
    local nf cur pct
    nf="$(sudo find "$dir" -type f ! -name '*.tmp' 2>/dev/null | wc -l)"
    cur="$(sudo find "$dir" -type f -name '*.tmp' -printf '%T@ %f\n' 2>/dev/null | sort -rn | awk 'NR==1' | cut -d' ' -f2- | sed 's/\.tmp$//')"
    pct="$(tdl_pct "$log")"
    FILES_DONE=$(( base + nf )); CUR_NAME="$cur"; CUR_PCT="${pct%%.*}"; CUR_PCT="${CUR_PCT:-0}"
    (( CUR_PCT > 100 )) && CUR_PCT=100
    PHASE=download; push
    now="$(date +%s)"
    if (( now - lastchk >= 8 )); then
      lastchk=$now
      if check_cancel; then : > "$TMP/cancelled"; sudo pkill -TERM -u "$U" 2>/dev/null || true; return 0; fi
    fi
  done
}

# tdl_get <link> <n> <true|false: cả album>: tải bằng tdl trong sandbox vào $d. Đặt done_ok (tài khoản) hoặc reason.
tdl_get() {
  local link="$1" n="$2" grp="$3" a log mon rc gflag=()
  [[ "$grp" == true ]] && gflag=(--group)
  for a in "${avail[@]+"${avail[@]}"}"; do
    [[ -n "${DEAD[$a]:-}" ]] && continue
    as_u sh -c "umask 077; rm -rf '$d'; mkdir -p '$d'"
    log="$TMP/l${n}_$a.log"; : > "$log"
    monitor "$d" "$log" "$n" "$total_files" & mon=$!
    set +e
    as_u timeout --kill-after=30s 45m /opt/tdl/tdl \
      --storage "type=file,path=$WORK/sess_$a.json" -n default \
      --reconnect-timeout 2m -l 1 -t 4 --delay "${DL_DELAY}" \
      dl -u "$link" "${gflag[@]+"${gflag[@]}"}" --restart -d "$d" </dev/null >"$log" 2>&1
    rc=$?
    set -e
    kill "$mon" 2>/dev/null || true; wait "$mon" 2>/dev/null || true
    # Mẫu định dạng tiến độ của tdl (đã che tên file) để kiểm tra bộ đọc % khi cần.
    echo "::group::tdl mục ${n} (${a}) rc=${rc}: mẫu log tiến độ"
    tail -c 1500 "$log" | tr '\r' '\n' | sed -E 's/\x1b\[[0-9;?]*[A-Za-z]//g' | grep -v '^[[:space:]]*$' | tail -4 \
      | sed -E 's/^.*[[:space:]]([0-9]{1,3}(\.[0-9])?%.*)$/<tên file> \1/' | cut -c1-160 || true
    echo "::endgroup::"
    if [[ -f "$TMP/cancelled" ]]; then CANCELED=1; return 0; fi
    if (( rc == 0 )); then done_ok="$a"; return 0; fi
    if grep -Eq "$AUTH_RE" "$log"; then DEAD[$a]=1; reason="session '$a' hết hạn/bị thu hồi, cần đăng nhập lại"; continue; fi
    if (( rc == 124 || rc == 137 )); then reason="quá thời gian 45 phút"; return 0; fi
    if grep -Eq "$ACCESS_RE" "$log"; then reason="tài khoản '$a' không vào được nhóm/tin này"; continue; fi
    reason="$(lasterr "$log" || true)"; [[ -z "$reason" ]] && reason="tdl lỗi (mã $rc)"
    return 0
  done
  [[ -n "$reason" ]] || reason="không có session Telegram để tải link"
  return 0
}

# bot_get <file_id> <file_ra>: tải media chuyển tiếp qua Bot API (getFile, tối đa 20 MB). Chạy ngoài sandbox, chỉ tới api.telegram.org.
# Token chỉ đi qua stdin của curl (--config -), không lên dòng lệnh, không in ra log.
TG_API="https://api.telegram.org"
if [[ "${TG_API_TEST:-}" =~ ^http://127\.0\.0\.1:[0-9]{2,5}$ ]]; then TG_API="$TG_API_TEST"; fi  # chỉ cho e2e cục bộ
BOTAPI_MAX=$((20 * 1024 * 1024))
bot_get() {
  local fid="$1" out="$2" resp desc path
  [[ -n "${TG_BOT_TOKEN:-}" ]] || { reason="thiếu TG_BOT_TOKEN"; return 1; }
  resp="$(curl -sS --max-time 30 --retry 2 --retry-delay 2 --data-urlencode "file_id=${fid}" \
    --config - <<<"url = \"${TG_API}/bot${TG_BOT_TOKEN}/getFile\"" 2>/dev/null || true)"
  if ! jq -e '.ok == true' >/dev/null 2>&1 <<<"$resp"; then
    desc="$(jq -r '.description // empty' 2>/dev/null <<<"$resp" | tr -d '[:cntrl:]' | cut -c1-120 || true)"
    case "$desc" in
      *"too big"*) reason="file lớn hơn 20 MB, bot không tải được qua chuyển tiếp – hãy gửi link tin gốc" ;;
      "") reason="Bot API không trả lời (getFile)" ;;
      *) reason="Bot API: $(redact "$desc")" ;;
    esac
    return 1
  fi
  path="$(jq -r '.result.file_path // empty' <<<"$resp")"
  if [[ ! "$path" =~ ^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$ || "$path" == *..* ]]; then reason="Bot API trả đường dẫn file lạ"; return 1; fi
  if ! curl -sS -f --max-time 900 --retry 3 --retry-delay 3 --max-filesize $((BOTAPI_MAX + 1048576)) -o "${out}.part" \
      --config - <<<"url = \"${TG_API}/file/bot${TG_BOT_TOKEN}/${path}\"" 2>/dev/null; then
    rm -f "${out}.part"; reason="tải file qua Bot API lỗi"; return 1
  fi
  [[ -s "${out}.part" && ! -L "${out}.part" ]] || { rm -f "${out}.part"; reason="file rỗng"; return 1; }
  mv -f "${out}.part" "$out"
}

# "<dialog> <msg>" của link (để biết link đã nằm trong album vừa tải). Kênh riêng: c/<id>/…/<msg>; công khai: tên -> id học từ tên file.
declare -A GOT=() UMAP=() COVER=()
link_pair() {
  local l="$1"
  if [[ "$l" =~ ^https://t\.me/c/([0-9]+)/([0-9]+/)?([0-9]+)$ ]]; then printf '%s %s' "${BASH_REMATCH[1]}" "$((10#${BASH_REMATCH[3]}))"; return 0; fi
  if [[ "$l" =~ ^https://t\.me/([A-Za-z][A-Za-z0-9_]{3,31})/([0-9]+/)?([0-9]+)$ ]]; then
    local u="${BASH_REMATCH[1],,}"; [[ -n "${UMAP[$u]:-}" ]] && { printf '%s %s' "${UMAP[$u]}" "$((10#${BASH_REMATCH[3]}))"; return 0; }
  fi
  return 1
}
covered_by() { # in ra chỉ số link đã tải album chứa link này (nếu có)
  local p d m; p="$(link_pair "$1")" || return 1
  d="${p% *}"; m="${p#* }"
  [[ -n "${GOT["$d $m"]:-}" ]] && { printf '%s' "${GOT["$d $m"]}"; return 0; }
  [[ -n "${GOT["100$d $m"]:-}" ]] && { printf '%s' "${GOT["100$d $m"]}"; return 0; }
  return 1
}

ok=0; bad=0; declare -A DEAD=(); declare -A IDS=(); declare -A LUP_OK=() LUP_BAD=(); FAILMSG=()
total_files=0; CANCELED=0; SKIPPED=0
for ((i=0; i<N; i++)); do
  n=$((i+1))
  if [[ -f "$TMP/cancelled" ]] || check_cancel; then CANCELED=1; break; fi
  fid=""; fname=""; fsize=0
  if (( i < NL )); then
    link="${L[$i]}"; label="$link"
  else
    j=$((i - NL))
    fid="$(jq -r ".[$j].f" <<<"$FILES")"; fname="$(jq -r ".[$j].n" <<<"$FILES")"
    fsize="$(jq -r ".[$j].s // 0" <<<"$FILES")"; link="$(jq -r ".[$j].l // \"\"" <<<"$FILES")"
    label="ảnh/video chuyển tiếp #$((j+1))"
  fi

  # link trỏ vào tin đã có trong album vừa tải ở link trước (cùng job) -> không tải trùng
  if (( i < NL )) && [[ "$EXPAND" == true ]] && cov="$(covered_by "$link")"; then
    COVER[$n]="$cov"; SKIPPED=$((SKIPPED+1)); ok=$((ok+1)); continue
  fi

  free_kb=$(sudo df --output=avail -k "$WORK" | tail -1)
  if (( free_kb < 3*1024*1024 )); then bad=$((bad+1)); FAILS=$bad; FAILMSG+=("${label}: máy chạy hết dung lượng"); continue; fi

  d="$WORK/l$n"; done_ok=""; reason=""; via=""
  stage="$TMP/stage/l$n"; rm -rf "$stage"; mkdir -p "$stage"
  LINK_I=$n; CUR_NAME="${fname}"; CUR_PCT=0; PHASE=download; push
  if [[ -n "$link" ]]; then
    grp=false; (( i < NL )) && grp="$EXPAND"
    if [[ -n "$fid" && ${#avail[@]} -eq 0 ]]; then reason="không có session"; else tdl_get "$link" "$n" "$grp"; fi
    (( CANCELED )) && { sudo rm -rf "$d"; rm -rf "$stage"; break; }
    if [[ -n "$done_ok" ]]; then
      via=tdl
      # chuyển file đã tải sang thư mục của runner (chỉ file hoàn chỉnh, bỏ .tmp)
      sudo find "$d" -type f ! -name '*.tmp' -exec mv -t "$stage" {} + 2>/dev/null || true
      sudo chown -R "$(id -u):$(id -g)" "$stage"
    fi
    sudo rm -rf "$d"
  fi
  # media chuyển tiếp: không có link gốc, hoặc tải bằng link lỗi -> Bot API (chỉ khi file <= 20 MB hoặc chưa rõ dung lượng)
  if [[ -z "$via" && -n "$fid" ]]; then
    if (( fsize > BOTAPI_MAX )); then
      reason="${reason:+$reason; }file lớn hơn 20 MB, bot không tải được qua chuyển tiếp – hãy gửi link tin gốc"
    else
      prev="$reason"; reason=""
      if bot_get "$fid" "$stage/$fname"; then via=bot; else reason="${prev:+$prev; }${reason}"; fi
    fi
  fi
  if [[ -z "$via" ]]; then
    bad=$((bad+1)); FAILS=$bad; FAILMSG+=("${label}: ${reason:-lỗi không rõ}")
    rm -rf "$stage"; continue
  fi

  sanitize_names "$stage"
  nf=$(find "$stage" -type f | wc -l)
  if (( nf == 0 )); then bad=$((bad+1)); FAILS=$bad; FAILMSG+=("${label}: tin này không có media"); rm -rf "$stage"; continue; fi
  # tên file tdl: <DialogID>_<MessageID>_<tên>; ghi lại để biết các tin cùng album cũng đã được tải
  if [[ "$via" == tdl ]]; then
    IDS[$n]="$(find "$stage" -type f -printf '%f\n' | sed -nE 's/^-?([0-9]+)_([0-9]+)_.*/\1 \2/p' | sort -u || true)"
    while IFS=' ' read -r pd pm; do [[ -n "$pd" ]] && GOT["$pd $pm"]="$n"; done <<<"${IDS[$n]}"
    if [[ "$link" =~ ^https://t\.me/([A-Za-z][A-Za-z0-9_]{3,31})/ ]]; then
      dl_ids="$(cut -d' ' -f1 <<<"${IDS[$n]}" | sort -u | grep -v '^$' || true)"
      [[ -n "$dl_ids" && "$(wc -l <<<"$dl_ids")" == 1 ]] && UMAP[${BASH_REMATCH[1],,}]="$dl_ids"
    fi
  fi
  ok=$((ok+1)); total_files=$((total_files+nf)); FILES_DONE=$total_files
  push force
  if (( n < N )) && [[ "$via" == tdl ]]; then sleep 3; fi
done

if (( CANCELED )); then
  st_final "⏹ Job ${JOB_ID} đã hủy. Đã bỏ ${total_files} file đã tải, chưa upload gì lên Drive."
  : > "$TMP/notified"; exit 0
fi

fails_text() {
  local out="" m k=0
  for m in "${FAILMSG[@]+"${FAILMSG[@]}"}"; do k=$((k+1)); (( k > 8 )) && { out+=$'\n'"… và $(( ${#FAILMSG[@]} - 8 )) lỗi khác"; break; }; out+=$'\n'"• ${m}"; done
  printf '%s' "$out"
}

if (( total_files == 0 )); then
  st_final "📭 Job ${JOB_ID}: không có media nào để tải (tin chỉ có văn bản, hoặc lỗi).$(fails_text)"
  : > "$TMP/notified"; exit 1
fi

# ---------- chọn thư mục Drive ----------
PHASE=upload; DEST_TXT="Drive"; UP_TOTAL=$total_files; UP_DONE=0; push force
"${RCL[@]}" mkdir "$(dpath)" || fatal "không tạo/mở được thư mục gốc Drive."
if [[ -n "$CUSTOM" ]]; then
  REL=(); IFS=/ read -r -a REL <<<"$CUSTOM"
  "${RCL[@]}" mkdir "$(dpath "${REL[@]}")" || fatal "không tạo được thư mục '$CUSTOM'."
  KIND="tuỳ chọn"; RKIND=custom
else
  if [[ "$GROUP" == "true" || "$total_files" -ge 2 ]]; then
    ALBUM="$(resolve_dir "" "album")"
    "${RCL[@]}" mkdir "$(dpath "$ALBUM")" || fatal "không tạo được thư mục album."
    NUM="$(next_album_n "$ALBUM")" || fatal "không tạo được thư mục album mới (số thứ tự bị xung đột)."
    REL=("$ALBUM" "$NUM"); KIND="album #${NUM}"; RKIND=album
  else
    SINGLE="$(resolve_dir "" "đơn lẻ")"
    "${RCL[@]}" mkdir "$(dpath "$SINGLE")" || fatal "không tạo được thư mục 'đơn lẻ'."
    REL=("$SINGLE"); KIND="đơn lẻ"; RKIND=single
  fi
fi
DEST="$(dpath "${REL[@]}")"
DEST_TXT="$(dshow "${REL[@]}")"
SAVE_LINE="📁 Lưu vào: ${DEST_TXT}"
push force
FID="$("${RCL[@]}" lsjson --stat "$DEST" 2>/dev/null | jq -r '.ID // empty' || true)"
FURL=""; [[ -n "$FID" ]] && FURL="https://drive.google.com/drive/folders/${FID}"

# ---------- upload (tránh trùng tên) ----------
declare -A TAKEN=()
target=""
# shellcheck disable=SC2034
while IFS= read -r nm; do [[ -n "$nm" ]] && TAKEN[$(nfc "${nm,,}")]=1; done < <("${RCL[@]}" lsf --files-only "$DEST" 2>/dev/null || true)
up_ok=0; up_bad=0; bytes=0; img=0; vid=0; oth=0
while IFS= read -r -d '' f; do
  if [[ -f "$TMP/cancelled" ]] || check_cancel; then CANCELED=1; break; fi
  base="$(basename "$f")"; nbase="$(nfc "$base")"
  ln=""; [[ "$f" =~ /stage/l([0-9]+)/ ]] && ln="${BASH_REMATCH[1]}"
  # shellcheck disable=SC2034
  unique_name "$nbase" TAKEN target
  sz=$(stat -c %s "$f")
  # --immutable: không bao giờ ghi đè file đã có trên Drive (trùng tên đã được đổi _2 ở trên; đây là lớp chặn dự phòng)
  if "${RCL[@]}" copyto "$f" "$DEST/$target" --immutable --stats 0 >"$TMP/rc.log" 2>&1; then
    up_ok=$((up_ok+1)); bytes=$((bytes+sz))
    if [[ -n "$ln" ]]; then LUP_OK[$ln]=$(( ${LUP_OK[$ln]:-0} + 1 )); fi
    case "${base,,}" in *.jpg|*.jpeg|*.png|*.webp|*.gif|*.heic) img=$((img+1)) ;; *.mp4|*.mov|*.mkv|*.webm|*.avi|*.m4v|*.ts) vid=$((vid+1)) ;; *) oth=$((oth+1)) ;; esac
  else
    up_bad=$((up_bad+1)); if [[ -n "$ln" ]]; then LUP_BAD[$ln]=$(( ${LUP_BAD[$ln]:-0} + 1 )); fi
    FAILMSG+=("upload ${base:0:40}: $(lasterr "$TMP/rc.log" || true)")
  fi
  UP_DONE=$((up_ok+up_bad)); push
  shred -fuz -n 1 "$f" 2>/dev/null || rm -f "$f"
done < <(find "$TMP/stage" -type f -print0 | sort -zV)

if (( CANCELED )); then
  st_final "⏹ Job ${JOB_ID} đã hủy khi đang upload: ${up_ok} file đã lên ${DEST_TXT}, phần còn lại bị bỏ."
  : > "$TMP/notified"; exit 0
fi

# ---------- ghi nhớ link -> thư mục (chỉ link đã upload đủ, không lỗi) ----------
RELPATH="$(IFS=/; printf '%s' "${REL[*]}")"; RELPATH="$(nfc "$RELPATH")"
: > "$TMP/items.jsonl"
up_full() { (( ${LUP_OK[$1]:-0} > 0 && ${LUP_BAD[$1]:-0} == 0 )); }
for ((i=0; i<N; i++)); do
  n=$((i+1)); src="$n"; [[ -n "${COVER[$n]:-}" ]] && src="${COVER[$n]}"   # link nằm trong album của link trước
  up_full "$src" || continue
  if (( i < NL )); then
    jq -cn --arg link "${L[$i]}" --arg raw "${IDS[$n]:-}" \
      '{link:$link, pairs:($raw|split("\n")|map(select(length>0)|split(" ")|{d:.[0],m:(.[1]|tonumber)}))}' >> "$TMP/items.jsonl"
  else
    j=$((i - NL))
    jq -c --arg raw "${IDS[$n]:-}" ".[$j] | {link:(.l // \"\"), fu:.u, pairs:(\$raw|split(\"\\n\")|map(select(length>0)|split(\" \")|{d:.[0],m:(.[1]|tonumber)}))}" <<<"$FILES" >> "$TMP/items.jsonl"
  fi
done
if [[ -s "$TMP/items.jsonl" ]]; then
  jq -cn --arg job "$JOB_ID" --arg folder "$RELPATH" --arg kind "$RKIND" --slurpfile items "$TMP/items.jsonl" \
    '{job_id:$job, folder:$folder, kind:$kind, items:$items}' > "$TMP/report.json"
  report_job "$TMP/report.json"
fi

othtxt=""; if (( oth > 0 )); then othtxt=", ${oth} khác"; fi
summary="🏁 Job ${JOB_ID} xong
📁 ${DEST_TXT} (${KIND})${FURL:+
🔗 ${FURL}}
✅ ${up_ok}/${total_files} file · $(human "$bytes") (${img} ảnh, ${vid} video${othtxt})"
if (( SKIPPED > 0 )); then summary+=$'\n'"⏭ ${SKIPPED} link đã nằm trong album của link trước, không tải trùng"; fi
fails=$(( bad + up_bad ))
if (( fails > 0 )); then summary+=$'\n'"⚠️ ${fails} lỗi:$(fails_text)"; fi
st_final "$summary"
: > "$TMP/notified"
echo "done upload_ok=$up_ok upload_bad=$up_bad link_bad=$bad"
(( up_bad == 0 && up_ok > 0 )) || exit 1
