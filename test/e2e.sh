#!/usr/bin/env bash
# shellcheck disable=SC2034
# Kiểm tra toàn bộ luồng tải/chia thư mục/upload bằng tdl GIẢ + rclone alias cục bộ (không Telegram, không Drive).
# Chạy trong job selftest sau khi đã dựng sandbox (user tdlrun).
set -uo pipefail
export LC_ALL=C.UTF-8
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASE="$(mktemp -d)"; FD="$BASE/fakedrive"; mkdir -p "$FD"
sudo install -o root -g root -m 755 "$ROOT/test/fake_tdl.sh" /opt/tdl/tdl
cat > "$BASE/rclone.conf" <<RC
[gdrive]
type = alias
remote = $FD
RC
SESS="$(printf '{"default":{"session":"eA=="}}' | base64 -w0)"
nfd() { python3 -c 'import sys,unicodedata;print(unicodedata.normalize("NFD",sys.argv[1]))' "$1"; }
# Drive có sẵn: album 17 (và thư mục không phải số), đơn lẻ dạng NFD
mkdir -p "$FD/Tlg/album/17" "$FD/Tlg/album/abc" "$FD/Tlg/$(nfd 'đơn lẻ')"
fail=0; n=0
run() { # run <mô tả> <links_json> <account> <group> <folder> -> in mã thoát
  n=$((n+1)); local out rc
  out="$(RUNNER_TEMP="$BASE/run$n" GITHUB_WORKSPACE="$BASE" JOB_ID="e2e$n" CHAT_ID="" LINKS="$2" ACCOUNT="$3" GROUP="$4" FOLDER="$5" \
    DRIVE_ROOT=Tlg DL_DELAY=0s TDL_SESSION_SUB="$SESS" TDL_SESSION_MAIN="$SESS" CONF_RCLONE="$(cat "$BASE/rclone.conf")" \
    bash "$ROOT/scripts/download.sh" 2>&1)"; rc=$?
  echo "--- [$n] $1 (rc=$rc)"; echo "$out" | tail -3
  LAST_RC=$rc
}
expect() { # expect <điều kiện mô tả> <lệnh test>
  if eval "$2"; then echo "OK   $1"; else echo "::error::FAIL $1"; fail=1; fi
}
L() { printf '["https://t.me/c/123456/%s"' "$1"; shift; for x in "$@"; do printf ',"https://t.me/c/123456/%s"' "$x"; done; printf ']'; }
dirs() { find "$FD/Tlg" -mindepth 1 -type d | sed "s#$FD/##" | sort; }
cnt() { find "$FD/Tlg/$1" -maxdepth 1 -type f 2>/dev/null | wc -l; }

# 1) 1 link, 1 ảnh -> đơn lẻ (dùng lại thư mục NFD có sẵn, không tạo bản trùng)
run "1 link 1 ảnh" "$(L 1)" auto false ""
expect "rc=0" '[[ $LAST_RC -eq 0 ]]'
SINGLE_DIR="$(find "$FD/Tlg" -mindepth 1 -maxdepth 1 -type d | while read -r d; do python3 -c 'import sys,unicodedata;print(unicodedata.normalize("NFC",sys.argv[1]))' "$(basename "$d")"; done | grep -c '^đơn lẻ$')"
expect "chỉ có 1 thư mục đơn lẻ (không trùng NFC/NFD)" '[[ "$SINGLE_DIR" == 1 ]]'
expect "file nằm trong đơn lẻ" '[[ $(find "$FD/Tlg" -path "*/album" -prune -o -type f -name "*ảnh*" -print | wc -l) -eq 1 ]]'

# 2) cùng link lần nữa -> đụng tên -> _2, không ghi đè
run "trùng tên" "$(L 1)" auto false ""
expect "có 2 file (đã đổi tên _2)" '[[ $(find "$FD/Tlg" -path "*/album" -prune -o -type f -print | wc -l) -eq 2 ]]'
expect "có file _2" '[[ -n "$(find "$FD/Tlg" -type f -name "*_2.jpg")" ]]'

# 3) 1 link là album 3 file -> album/18 (max 17 + 1, bỏ qua 'abc')
run "album 3 file" "$(L 2)" auto false ""
expect "album/18 có 3 file" '[[ $(cnt album/18) -eq 3 ]]'

# 4) nhiều link cùng 1 tin, tổng chỉ 1 file (link 3 không có media) -> vẫn là album/19
run "nhiều link, tổng 1 file" "$(L 5 3)" auto true ""
expect "album/19 có 1 file" '[[ $(cnt album/19) -eq 1 ]]'

# 5) nhiều link cùng 1 tin, nhiều file -> album/20
run "nhiều link nhiều file" "$(L 1 2 5)" auto true ""
expect "album/20 có 5 file" '[[ $(cnt album/20) -eq 5 ]]'

# 6) dự phòng tài khoản: auto, sub bị CHANNEL_PRIVATE -> main
run "fallback sub->main" "$(L 4)" auto false ""
expect "rc=0" '[[ $LAST_RC -eq 0 ]]'
expect "secret.mp4 đã lên Drive" '[[ -n "$(find "$FD/Tlg" -type f -name "*secret.mp4")" ]]'
# 6b) chỉ định sub -> lỗi truy cập, không dự phòng
run "chỉ sub, bị chặn" "$(L 4)" sub false ""
expect "rc!=0" '[[ $LAST_RC -ne 0 ]]'

# 7) thư mục tuỳ chọn
run "thư mục tuỳ chọn" "$(L 5)" auto false "album/17"
expect "album/17 có file" '[[ $(cnt album/17) -eq 1 ]]'
run "thư mục tuỳ chọn có dấu" "$(L 5)" auto false "Bộ sưu tập/Mới"
expect "tạo thư mục Unicode" '[[ $(cnt "Bộ sưu tập/Mới") -eq 1 ]]'

# 8) không có media -> rc!=0 và không tạo thư mục mới
before="$(dirs | wc -l)"
run "tin chỉ có văn bản" "$(L 3)" auto false ""
expect "rc!=0" '[[ $LAST_RC -ne 0 ]]'
expect "không tạo thư mục mới" '[[ "$(dirs | wc -l)" == "$before" ]]'

# 9) lỗi lạ -> báo lỗi, không upload
run "lỗi tdl lạ" "$(L 6)" auto false ""
expect "rc!=0" '[[ $LAST_RC -ne 0 ]]'

echo; echo "Cây thư mục kết quả:"; (cd "$FD" && find . | sort | head -60)
echo "$fail" > "$BASE/fail"
sudo rm -rf /home/tdlrun/work/* 2>/dev/null || true
exit "$fail"
