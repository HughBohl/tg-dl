#!/bin/bash
# tdl GIẢ để kiểm tra luồng (không dùng Telegram). Chỉ dùng trong selftest.
# Quy ước theo số tin nhắn của link: 1 -> 1 ảnh | 2 -> album 3 file (tin 2, 21, 22; không có --group chỉ 1 file) | 3 -> không có media
# 4 -> tài khoản "sub" bị CHANNEL_PRIVATE, "main" tải được | 5 -> 1 video | 6 -> lỗi lạ
sess=""; link=""; dir=""; group=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --storage) sess="$(basename "${2#type=file,path=}")"; sess="${sess%%,*}"; shift ;;
    -u) link="$2"; shift ;;
    -d) dir="$2"; shift ;;
    --group) group=1 ;;
  esac
  shift
done
[[ "$link" == "version" || -z "$link" ]] && { echo "fake tdl"; exit 0; }
msg="${link##*/}"; chat="123456"
mk() { # mk <tên> <kích thước KB> [id tin nhắn của file, mặc định = msg]
  local id="${3:-$msg}"
  printf 'x' > "$dir/${chat}_${id}_$1.tmp"
  # mô phỏng khung tiến độ của go-pretty: lùi dòng + xóa dòng, rồi "<tên>  <%>  [thanh]  [thống kê]"
  printf '%s  10.0%% [=>        ] [1.0KiB in 1s; 1.0KiB/s]\n' "$1"
  printf '\x1b[1A\x1b[K%s done!\n\x1b[1A\x1b[K\x1b[1A\x1b[K%s  55.5%% [=====>    ] [2.0KiB in 1s]\n' "$1" "$1"
  head -c "$(( $2 * 1024 ))" /dev/zero > "$dir/${chat}_${id}_$1.tmp"
  sleep 1
  mv "$dir/${chat}_${id}_$1.tmp" "$dir/${chat}_${id}_$1"
}
case "$msg" in
  1) mk "ảnh đẹp.jpg" 4 ;;
  2) mk a.jpg 4; if (( group )); then mk b.mp4 8 21; sleep 2; mk c.jpg 4 22; fi ;;   # album 2,21,22 (chỉ đủ khi --group)
  3) : ;;
  4) if [[ "$sess" == sess_sub.json ]]; then echo "rpc error: CHANNEL_PRIVATE" >&2; exit 1; fi; mk secret.mp4 8 ;;
  5) mk clip.mp4 8 ;;
  *) echo "boom unexpected" >&2; exit 1 ;;
esac
exit 0
