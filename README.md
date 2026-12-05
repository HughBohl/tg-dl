# tg-dl

Bot Telegram của mình: gửi link tin `t.me/c/...` (hoặc chuyển tiếp ảnh/video), bot nhờ GitHub Actions tải bằng [tdl](https://github.com/iyear/tdl) v0.20.4 rồi đưa lên Google Drive bằng rclone. Chỉ lấy media, không lưu chú thích hay chữ.

Luồng: Telegram → Cloudflare Worker (chỉ trả lời ID trong `OWNER_ID`) → `workflow_dispatch` trên repo này → job tải trong sandbox → Drive. PAT chỉ cần quyền Actions trên đúng repo này.

## Thư mục trên Drive

Gốc mặc định: `MyDrive/Tlg` (đổi bằng biến `DRIVE_ROOT`). Có hai thư mục con: `đơn lẻ` và `album`.

- Một link mà tin đó chỉ có 1 ảnh/video → `Tlg/đơn lẻ/`
- Một link mà tin đó là album nhiều file → `Tlg/album/<N>` (N = số lớn nhất hiện có + 1)
- Nhiều link trong cùng một tin, hoặc khoảng `.../1521-1530` → cũng gom vào một `album/<N>`
- Tin không có media → báo rồi thôi, không tạo thư mục

Trùng tên file thì thêm `_2`, `_3`, không ghi đè. Muốn chỉ định thư mục cho lần tải kế tiếp: `/cd album/17`. `/auto` trở về chế độ tự động. `/folder` xem đang ở chế độ nào.

## Lệnh thường dùng

Gửi link (nhiều link thì cách nhau bằng dấu cách, xuống dòng, hoặc dấu phẩy). Có thể ghi `ab42` trong tin để nhét hết vào `album/42`.

`/search <link>` · `/one <link>` (chỉ đúng tin đó, không kéo cả album) · `/force <link>` · `/cd <path>` · `/auto` · `/folder` · `/mkdir <tên>` · `/ls [path]` · `/status` · `/cancel` · `/help` · `/main` / `/sub` (chọn session tdl)

Khi gửi link, bot sửa một tin trạng thái (có nút Hủy). Bấm Hủy thì hủy job GitHub, xóa file đã tải, không upload dở. Người ngoài `OWNER_ID` bấm nút thì bot bỏ qua.

Hạn mức: 100 lượt/ngày (giờ UTC+7). Còn dưới 100 thì cho hết đợt đang gửi rồi khóa. 1 link = 1 lượt; 10 ảnh/video chuyển tiếp = 1 lượt (làm tròn lên). `/ls` và `/mkdir` tối đa 40 lần/ngày.

## Chuyển tiếp ảnh/video

Chọn ảnh/video trên Telegram, chuyển tiếp vào bot. Worker gom các tin đến trong vài giây rồi hỏi lưu vào album có sẵn, album mới, hoặc đơn lẻ (khi chỉ 1 file). Video từ nhóm/người dùng đi qua Bot API nên bị giới hạn 20 MB — lớn hơn thì gửi link tin gốc. File từ kênh thì tdl tải bản gốc, không dính trần 20 MB.

## Cài đặt

### 1. Bot

BotFather → `/newbot` → lấy token. Lấy user ID (ví dụ qua @userinfobot), ghi vào `OWNER_ID` dạng `111,222` nếu dùng nhiều tài khoản.

### 2. Secret trên Cloudflare Worker (`tg-dl` → Settings → Variables and Secrets)

- `TG_BOT_TOKEN` — token bot
- `OWNER_ID` — user ID, cách nhau bởi dấu phẩy
- `GH_PAT` — fine-grained PAT, chỉ repo này, quyền Actions: Read and write

### 3. Secret trên repo GitHub (Settings → Secrets and variables → Actions)

Cùng `OWNER_ID` và `TG_BOT_TOKEN`. Sau khi login tdl và rclone thì thêm:

- `TDL_SESSION_SUB` (bắt buộc) và `TDL_SESSION_MAIN` (tuỳ chọn)
- `RCLONE_CONF` — toàn bộ file rclone.conf

Biến tuỳ chọn: `DRIVE_ROOT` (mặc định `Tlg`; đặt `.` nếu rclone đã trỏ `root_folder_id` vào đúng thư mục đó), `DL_DELAY` (`3s`), `WORKER_URL` (mặc định `https://tg-dl.huyvugc.workers.dev`).

### 4. Webhook

Mở một lần: `https://tg-dl.huyvugc.workers.dev/setup`. Rồi từ tài khoản trong `OWNER_ID`, nhắn `/start` hoặc `/help`.

### 5. Session tdl

Trên máy tin cậy, dùng đúng tdl v0.20.4 (build từ SHA ghi trong workflow):

```sh
tdl login -T code --storage type=file,path=sess_sub.json
base64 -w0 sess_sub.json   # dán vào secret TDL_SESSION_SUB
shred -u sess_sub.json
```

Thu hồi ở Telegram → Cài đặt → Thiết bị.

### 6. rclone / Google Drive

`rclone config` → remote tên `gdrive`, loại `drive`. Đừng dùng scope `drive.file` (bot sẽ không thấy album đã có, số album bị đếm lại từ 1). Dùng scope `drive`, nên thu hẹp bằng `root_folder_id` của thư mục `Tlg`. Dán cả `rclone.conf` vào secret `RCLONE_CONF`.

## Thử không cần secret

Actions → Run workflow → mode `selftest`: build tdl, kiểm tra sandbox, chạy `test/e2e.sh` (tdl giả + Drive cục bộ). Worker: `node worker/test.mjs`.

## Bảo mật (ngắn)

Secret không nằm trong code; job có secret chỉ chạy trên nhánh `main`. Worker chỉ nghe chat riêng của `OWNER_ID`. Log GitHub được `::add-mask::` cho token rclone, chat id, link Telegram và tên file; script cũng che `TG_BOT_TOKEN` trước khi in. rclone bị chặn các lệnh xoá/move/sync; upload `--immutable`. tdl chạy user Linux riêng, mạng chỉ ra IP Telegram.

tdl là AGPL-3.0, repo này chỉ gọi nó như một công cụ, không kèm source tdl.
