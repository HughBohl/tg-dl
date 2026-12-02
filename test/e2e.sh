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
# Worker giả: kiểm tra chữ ký báo cáo và lưu lại để so sánh
export TG_BOT_TOKEN="123456:E2E-FAKE-TOKEN"
REPORTS="$BASE/reports"
python3 "$ROOT/test/mock_worker.py" 18765 "$REPORTS" & MOCK=$!
trap 'kill $MOCK 2>/dev/null || true' EXIT
for _ in $(seq 1 20); do curl -fsS --max-time 2 "http://127.0.0.1:18765/x" >/dev/null 2>&1 || [[ $? -eq 22 ]] && break; sleep 0.3; done
SESS="$(printf '{"default":{"session":"eA=="}}' | base64 -w0)"
nfd() { python3 -c 'import sys,unicodedata;print(unicodedata.normalize("NFD",sys.argv[1]))' "$1"; }
# Drive có sẵn: album 17 (và thư mục không phải số), đơn lẻ dạng NFD
mkdir -p "$FD/Tlg/album/17" "$FD/Tlg/album/abc" "$FD/Tlg/$(nfd 'đơn lẻ')"
fail=0; n=0
run() { # run <mô tả> <links_json> <account> <group> <folder> -> in mã thoát
  n=$((n+1)); local out rc
  out="$(RUNNER_TEMP="$BASE/run$n" GITHUB_WORKSPACE="$BASE" JOB_ID="e2e$n" WORKER_URL="http://127.0.0.1:18765" CHAT_ID="111" OWNER_ID="111" LINKS="$2" ACCOUNT="$3" GROUP="$4" FOLDER="$5" \
    FILES="${FILES_IN:-[]}" EXPAND="${EXPAND_IN:-true}" TG_API_TEST="http://127.0.0.1:18765" \
    DRIVE_ROOT=Tlg DL_DELAY=0s TDL_SESSION_SUB="$SESS" TDL_SESSION_MAIN="$SESS" CONF_RCLONE="$(cat "$BASE/rclone.conf")" \
    bash "$ROOT/scripts/download.sh" 2>&1)"; rc=$?
  echo "--- [$n] $1 (rc=$rc)"; echo "$out" | tail -6
  LAST_RC=$rc
}
expect() { # expect <điều kiện mô tả> <lệnh test>
  if eval "$2"; then echo "OK   $1"; else echo "::error::FAIL $1"; fail=1; fi
}

tg_has() { # tg_has <chuỗi> — tin trạng thái của job hiện tại (e2e$n) có chứa chuỗi (so NFC)
  python3 -c '
import json,sys,unicodedata
job, path, want = sys.argv[1], sys.argv[2], unicodedata.normalize("NFC", sys.argv[3])
ok=False
try:
    with open(path, encoding="utf-8") as f:
        for line in f:
            t=unicodedata.normalize("NFC", json.loads(line).get("text") or "")
            if job in t and want in t:
                ok=True; break
except FileNotFoundError:
    pass
sys.exit(0 if ok else 1)
' "e2e$n" "$REPORTS/tg-msgs.jsonl" "$1"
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
expect "trạng thái ban đầu: tự chia" 'tg_has "📁 Lưu vào: Tlg (tự chia: 1 ảnh/video → đơn lẻ, album → album mới)"'
expect "trạng thái sau khi biết thư mục: đơn lẻ" 'tg_has "📁 Lưu vào: Tlg/đơn lẻ"'

# 2) cùng link lần nữa -> đụng tên -> _2, không ghi đè
run "trùng tên" "$(L 1)" auto false ""
expect "có 2 file (đã đổi tên _2)" '[[ $(find "$FD/Tlg" -path "*/album" -prune -o -type f -print | wc -l) -eq 2 ]]'
expect "có file _2" '[[ -n "$(find "$FD/Tlg" -type f -name "*_2.jpg")" ]]'

# 3) 1 link là album 3 file -> album/18 (max 17 + 1, bỏ qua 'abc')
run "album 3 file" "$(L 2)" auto false ""
expect "album/18 có 3 file" '[[ $(cnt album/18) -eq 3 ]]'
expect "trạng thái tự chia rồi cập nhật album/18" 'tg_has "📁 Lưu vào: Tlg (tự chia: 1 ảnh/video → đơn lẻ, album → album mới)" && tg_has "📁 Lưu vào: Tlg/album/18"'

# 4) nhiều link cùng 1 tin, tổng chỉ 1 file (link 3 không có media) -> vẫn là album/19
run "nhiều link, tổng 1 file" "$(L 5 3)" auto true ""
expect "album/19 có 1 file" '[[ $(cnt album/19) -eq 1 ]]'
expect "group=true: album mới rồi cập nhật album/19" 'tg_has "📁 Lưu vào: Tlg/album mới (số sẽ báo khi xong)" && tg_has "📁 Lưu vào: Tlg/album/19"'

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
expect "folder có sẵn hiện Tlg/album/17 từ đầu" 'tg_has "📁 Lưu vào: Tlg/album/17"'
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

# 9b) abNN: tải tất cả vào album/42 (chưa có -> tạo), rồi tải lại đúng link đó vào album có sẵn -> file trùng tên thêm _2
run "ab42 album chưa có" "$(L 5 2)" auto true "album/42"
expect "rc=0" '[[ $LAST_RC -eq 0 ]]'
expect "album/42 được tạo với 4 file" '[[ $(cnt album/42) -eq 4 ]]'
expect "ab42 hiện Tlg/album/42 từ đầu" 'tg_has "📁 Lưu vào: Tlg/album/42"'
run "ab42 tải lại (trùng)" "$(L 5 2)" auto true "album/42"
expect "album/42 có 8 file, không ghi đè" '[[ $(cnt album/42) -eq 8 ]]'
expect "file trùng được thêm _2" '[[ -n "$(find "$FD/Tlg/album/42" -name "*clip_2.mp4")" && -n "$(find "$FD/Tlg/album/42" -name "*a_2.jpg")" ]]'
expect "album/18 không bị đụng" '[[ $(cnt album/18) -eq 3 ]]'
expect "album khác không bị tạo thêm" '[[ ! -d "$FD/Tlg/album/21" && ! -d "$FD/Tlg/album/42/42" ]]'

# 10) báo cáo thư mục cho Worker (chữ ký đúng, link -> thư mục, tin cùng album)
rep() { jq -r "$2" "$REPORTS/e2e$1.json" 2>/dev/null; }
expect "job1 báo: đơn lẻ" '[[ "$(rep 1 .kind)" == single && "$(rep 1 .folder)" == "đơn lẻ" ]]'
expect "job3 báo: album/18 + 3 tin (2,21,22)" '[[ "$(rep 3 .folder)" == "album/18" && "$(rep 3 "[.items[0].pairs[].m]|sort|join(\",\")")" == "2,21,22" ]]'
expect "job4 (link 3 không media) chỉ báo link 5" '[[ "$(rep 4 ".items|length")" == 1 && "$(rep 4 ".items[0].link")" == "https://t.me/c/123456/5" ]]'
expect "job5 báo album/20 với 3 link" '[[ "$(rep 5 .folder)" == "album/20" && "$(rep 5 ".items|length")" == 3 ]]'
expect "thư mục tuỳ chọn được báo là custom" '[[ "$(rep 8 .kind)" == custom && "$(rep 8 .folder)" == "album/17" ]]'
expect "ab42 báo album/42 (custom) kèm tin cùng album" '[[ "$(rep 12 .folder)" == "album/42" && "$(rep 12 .kind)" == custom && "$(rep 12 "[.items[1].pairs[].m]|sort|join(\",\")")" == "2,21,22" ]]'
expect "job lỗi/không media không báo gì" '[[ ! -e "$REPORTS/e2e10.json" && ! -e "$REPORTS/e2e11.json" ]]'
# ---------- chuyển tiếp + album (tính năng mới) ----------
FW() { # FW <id> [size] [link] -> 1 mục file chuyển tiếp
  printf '{"f":"AgACAgUAAxkBAAI%s_fileid_xxxx","u":"AQAD%sx","s":%s,"n":"fwd_%s_AQAD%sx.jpg","l":"%s"}' "$1" "$1" "${2:-5000}" "$1" "$1" "${3:-}"
}
before_alb="$(find "$FD/Tlg/album" -mindepth 1 -maxdepth 1 -type d | sed 's#.*/##' | grep -E '^[0-9]+$' | sort -n | tail -1)"
NEXT=$((before_alb + 1))
# F1) 3 ảnh chuyển tiếp từ nhóm (không link gốc) -> Bot API -> album mới, tên fwd_…, báo cáo theo file_unique_id
FILES_IN="[$(FW 000001),$(FW 000002),$(FW 000003)]" run "chuyển tiếp 3 ảnh (Bot API)" '[]' auto true ""
expect "rc=0" '[[ $LAST_RC -eq 0 ]]'
expect "album/$NEXT có 3 file fwd_" '[[ $(find "$FD/Tlg/album/$NEXT" -maxdepth 1 -name "fwd_*" -type f | wc -l) -eq 3 ]]'
expect "báo cáo 3 mục có fu" '[[ "$(rep $n "[.items[].fu]|join(\",\")")" == "AQAD000001x,AQAD000002x,AQAD000003x" && "$(rep $n .folder)" == "album/$NEXT" ]]'
# F2) 1 ảnh chuyển tiếp -> đơn lẻ
FILES_IN="[$(FW 000004)]" run "chuyển tiếp 1 ảnh" '[]' auto false ""
expect "vào đơn lẻ" '[[ "$(rep $n .kind)" == single && -n "$(find "$FD/Tlg" -name "fwd_000004_*")" ]]'
expect "chuyển tiếp 1 ảnh: tự chia rồi đơn lẻ" 'tg_has "📁 Lưu vào: Tlg (tự chia: 1 ảnh/video → đơn lẻ, album → album mới)" && tg_has "📁 Lưu vào: Tlg/đơn lẻ"'
# F3) file quá 20 MB / Bot API báo too big / đường dẫn lạ -> lỗi rõ ràng, ảnh hợp lệ vẫn lên
FILES_IN="[$(FW 000005 30000000),$(FW BIG006 0),$(FW EVIL07 0),$(FW 000008)]" run "lỗi Bot API" '[]' auto true "album/77"
expect "rc=0 (ảnh hợp lệ vẫn lên, lỗi được liệt kê)" '[[ $LAST_RC -eq 0 ]]'
expect "chỉ 1 file lên album/77" '[[ $(cnt album/77) -eq 1 ]]'
expect "báo cáo chỉ ảnh hợp lệ" '[[ "$(rep $n "[.items[].fu]|join(\",\")")" == "AQAD000008x" ]]'
expect "không có file ngoài thư mục (đường dẫn lạ bị chặn)" '[[ -z "$(find "$BASE" -name passwd)" ]]'
# F4) mục chuyển tiếp từ kênh có link gốc: tdl tải (không --group), báo cáo có cả link + fu + cặp id
FILES_IN="[$(FW 000009 0 https://t.me/c/123456/2)]" run "chuyển tiếp từ kênh (tdl)" '[]' auto false ""
expect "báo cáo link + fu, chỉ tin 2 (không --group)" '[[ "$(rep $n ".items[0].link")" == "https://t.me/c/123456/2" && "$(rep $n ".items[0].fu")" == "AQAD000009x" && "$(rep $n "[.items[0].pairs[].m]|join(\",\")")" == "2" ]]'
# F5) link gốc bị chặn (sub CHANNEL_PRIVATE) -> dự phòng Bot API
FILES_IN="[$(FW 000010 0 https://t.me/c/123456/4)]" run "kênh bị chặn -> Bot API" '[]' sub false ""
expect "rc=0 nhờ Bot API" '[[ $LAST_RC -eq 0 && -n "$(find "$FD/Tlg" -name "fwd_000010_*")" ]]'
# F6) link 1 ảnh trong album -> tự lấy cả album; link khác cùng album trong cùng tin không tải trùng
NEXT2="$(find "$FD/Tlg/album" -mindepth 1 -maxdepth 1 -type d | sed 's#.*/##' | grep -E '^[0-9]+$' | sort -n | tail -1)"; NEXT2=$((NEXT2 + 1))
run "album: 3 link cùng album" "$(L 2 21 22)" auto true ""
expect "album/$NEXT2 đúng 3 file (không trùng)" '[[ $(cnt album/$NEXT2) -eq 3 ]]'
expect "báo cáo đủ 3 link" '[[ "$(rep $n ".items|length")" == 3 ]]'
# F7) /one (expand=false): chỉ đúng tin trong link
EXPAND_IN=false run "/one: không lấy cả album" "$(L 2)" auto false ""
expect "1 file vào đơn lẻ" '[[ "$(rep $n .kind)" == single ]]'
unset FILES_IN EXPAND_IN

# bộ đọc % tiến độ: lấy % của tracker đang chạy (khung go-pretty), bỏ qua "done!"
source "$ROOT/scripts/lib.sh"
export DRIVE_ROOT=Tlg
expect "dest_line album/47" '[[ "$(dest_line "album/47" false)" == "📁 Lưu vào: Tlg/album/47" ]]'
expect "dest_line đơn lẻ" '[[ "$(dest_line "đơn lẻ" false)" == "📁 Lưu vào: Tlg/đơn lẻ" ]]'
expect "dest_line /cd Unicode" '[[ "$(dest_line "Bộ sưu tập/Mới" false)" == "📁 Lưu vào: Tlg/Bộ sưu tập/Mới" ]]'
expect "dest_line album mới" '[[ "$(dest_line "" true)" == "📁 Lưu vào: Tlg/album mới (số sẽ báo khi xong)" ]]'
expect "dest_line tự chia" '[[ "$(dest_line "" false)" == "📁 Lưu vào: Tlg (tự chia: 1 ảnh/video → đơn lẻ, album → album mới)" ]]'
printf 'a.mp4  10.0%% [=>   ] [1MiB in 1s]\n\x1b[1A\x1b[Ka.mp4 done!\n\x1b[1A\x1b[Kb.mp4  42.7%% [===>  ] [3MiB in 2s; 1MiB/s]\n' > "$BASE/pct.log"
expect "tdl_pct đọc 42" '[[ "$(tdl_pct "$BASE/pct.log")" == "42.7" ]]'
printf '' > "$BASE/pct0.log"
expect "tdl_pct log rỗng -> rỗng" '[[ -z "$(tdl_pct "$BASE/pct0.log")" ]]'

echo; echo "Cây thư mục kết quả:"; (cd "$FD" && find . | sort | head -60)
echo "$fail" > "$BASE/fail"
sudo rm -rf /home/tdlrun/work/* 2>/dev/null || true
exit "$fail"
