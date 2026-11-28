#!/usr/bin/env bash
# Hàm dùng chung. Chỉ được source, không chạy trực tiếp.
export LC_ALL=C.UTF-8 LANG=C.UTF-8

# Chuẩn hóa Unicode NFC (tên "đơn lẻ" có thể được Drive lưu dạng NFC hoặc NFD).
nfc() { python3 -c 'import sys,unicodedata;sys.stdout.write(unicodedata.normalize("NFC",sys.argv[1]))' "$1"; }

# Thư mục gốc trên Drive: DRIVE_ROOT (mặc định Tlg). "." = gốc của remote (khi rclone dùng root_folder_id).
droot() {
  local r; r="$(nfc "${DRIVE_ROOT:-Tlg}")"
  [[ "$r" == "." ]] && r=""
  printf '%s' "$r"
}
# dpath <phần tương đối...> -> gdrive:<gốc>/<phần tương đối>
dpath() {
  local p x; p="$(droot)"
  for x in "$@"; do
    [[ -z "$x" ]] && continue
    p="${p:+$p/}$x"   # không chuẩn hóa ở đây: tên thật trên Drive (có thể là NFD) phải giữ nguyên
  done
  printf 'gdrive:%s' "$p"
}
# dshow <phần tương đối...> -> chuỗi hiển thị cho người dùng (Tlg/album/18)
dshow() {
  local p x; p="$(droot)"
  for x in "$@"; do
    [[ -z "$x" ]] && continue
    p="${p:+$p/}$x"
  done
  printf '%s' "${p:-(gốc)}"
}

# resolve_dir <cha_tương_đối> <tên>: in ra tên thư mục THẬT đang có trên Drive nếu trùng (NFC, không phân biệt hoa thường),
# nếu chưa có thì in tên đã chuẩn hóa NFC. Cần mảng RCL.
resolve_dir() {
  local parent="$1" want list
  want="$(nfc "$2")"
  list="$("${RCL[@]}" lsf --dirs-only "$(dpath "$parent")" 2>/dev/null || true)"
  python3 -c '
import sys, unicodedata
want = sys.argv[1]
n = lambda s: unicodedata.normalize("NFC", s)
names = [l.rstrip("\n").rstrip("/") for l in sys.stdin if l.strip()]
for x in names:
    if x == want: print(x, end=""); sys.exit(0)
for x in names:
    if n(x).casefold() == want.casefold(): print(x, end=""); sys.exit(0)
print(want, end="")
' "$want" <<<"$list"
}

# next_album_n <tên_thư_mục_album>: tạo thư mục album/<N> mới (N = max số hiện có + 1) và in N.
# Chống đua: kiểm tra lại trước khi mkdir và đếm lại sau khi mkdir.
next_album_n() {
  local album="$1" names max n cnt
  for _ in 1 2 3 4 5; do
    names="$("${RCL[@]}" lsf --dirs-only "$(dpath "$album")" 2>/dev/null || true)"
    max="$(sed 's:/$::' <<<"$names" | grep -E '^[0-9]{1,9}$' | sort -n | tail -1 || true)"
    n=$(( 10#${max:-0} + 1 ))
    # kiểm tra lại ngay trước khi tạo
    if "${RCL[@]}" lsf --dirs-only "$(dpath "$album")" 2>/dev/null | sed 's:/$::' | grep -qx "$n"; then sleep 2; continue; fi
    "${RCL[@]}" mkdir "$(dpath "$album" "$n")" || return 1
    cnt="$("${RCL[@]}" lsf --dirs-only "$(dpath "$album")" 2>/dev/null | sed 's:/$::' | grep -cx "$n" || true)"
    if [[ "$cnt" == "1" ]]; then printf '%s' "$n"; return 0; fi
    sleep 2
  done
  return 1
}

# unique_name <tên> <mảng_đã_dùng_assoc> <biến_kết_quả>: thêm _2, _3... trước đuôi nếu trùng (không phân biệt hoa thường).
# Không dùng $(...) để mảng đã dùng được cập nhật trong shell hiện tại.
unique_name() {
  local name="$1" stem ext i=2 cand
  local -n _taken="$2"
  local -n _out="$3"
  if [[ "$name" == *.* && "$name" != .* ]]; then stem="${name%.*}"; ext=".${name##*.}"; else stem="$name"; ext=""; fi
  cand="$name"
  while [[ -n "${_taken[${cand,,}]:-}" ]]; do cand="${stem}_${i}${ext}"; i=$((i+1)); done
  _taken[${cand,,}]=1
  _out="$cand"
}

# cancel_sig <job_id>: HMAC-SHA256(bot_token, "cancel:<job>") ở dạng hex. Token đọc từ env, không lên dòng lệnh.
cancel_sig() {
  python3 -c 'import hmac,hashlib,os,sys;print(hmac.new(os.environ["TG_BOT_TOKEN"].encode(),("cancel:"+sys.argv[1]).encode(),hashlib.sha256).hexdigest())' "$1"
}
# check_cancel: trả 0 nếu người dùng đã bấm Hủy (hỏi Worker). Không có cấu hình thì coi như chưa hủy.
check_cancel() {
  [[ -n "${WORKER_URL:-}" && -n "${TG_BOT_TOKEN:-}" && -n "${JOB_ID:-}" ]] || return 1
  local sig r
  sig="$(cancel_sig "$JOB_ID" 2>/dev/null)" || return 1
  r="$(curl -fsS --max-time 8 "${WORKER_URL%/}/job-state?job=${JOB_ID}&sig=${sig}" 2>/dev/null || true)"
  [[ "$r" == "cancel" ]]
}
