#!/bin/bash
# tdl GIẢ để kiểm tra luồng (không dùng Telegram). Chỉ dùng trong selftest.
# Quy ước theo số tin nhắn của link: 1 -> 1 ảnh | 2 -> album 3 file | 3 -> không có media
# 4 -> tài khoản "sub" bị CHANNEL_PRIVATE, "main" tải được | 5 -> 1 video | 6 -> lỗi lạ
sess=""; link=""; dir=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --storage) sess="$(basename "${2#type=file,path=}")"; sess="${sess%%,*}"; shift ;;
    -u) link="$2"; shift ;;
    -d) dir="$2"; shift ;;
  esac
  shift
done
[[ "$link" == "version" || -z "$link" ]] && { echo "fake tdl"; exit 0; }
msg="${link##*/}"; chat="123456"
mk() { # mk <tên> <kích thước KB>
  printf 'x' > "$dir/${chat}_${msg}_$1.tmp"
  printf '\r 10%%\r 55%%\r 100%%\n'
  head -c "$(( $2 * 1024 ))" /dev/zero > "$dir/${chat}_${msg}_$1.tmp"
  sleep 1
  mv "$dir/${chat}_${msg}_$1.tmp" "$dir/${chat}_${msg}_$1"
}
case "$msg" in
  1) mk "ảnh đẹp.jpg" 4 ;;
  2) mk a.jpg 4; mk b.mp4 8; sleep 2; mk c.jpg 4 ;;
  3) : ;;
  4) if [[ "$sess" == sess_sub.json ]]; then echo "rpc error: CHANNEL_PRIVATE" >&2; exit 1; fi; mk secret.mp4 8 ;;
  5) mk clip.mp4 8 ;;
  *) echo "boom unexpected" >&2; exit 1 ;;
esac
exit 0
