# tg-dl

Bot Telegram riêng: gửi link tin nhắn `t.me/c/...` → GitHub Actions tải bằng **tdl v0.20.4 (SHA 9d7d49ee, đã audit)** → **rclone v1.76.0** đẩy lên Google Drive → bot báo kết quả.

```
Telegram → Worker tg-dl (Cloudflare, chỉ phục vụ các ID trong OWNER_ID, xếp hàng, giới hạn/ngày)
        → workflow_dispatch (GH_PAT chỉ có quyền Actions trên repo này)
        → job build (không secret) → job download (sandbox mạng) → Drive
```

## An toàn
- tdl build từ source đúng commit đã audit, Go 1.25.14, `CGO_ENABLED=0 -trimpath`, `go mod verify`, `GOTOOLCHAIN=local`.
- tdl chạy bằng user Linux riêng `tdlrun`, `env -i` (không thấy secret nào khác), iptables chỉ cho user đó ra dải IP Telegram (core.telegram.org/resources/cidr.txt); chặn cả DNS/loopback. Bước selftest kiểm tra việc chặn trước mỗi lượt.
  (step-security/harden-runner bản miễn phí không hỗ trợ repo private và không nhận dải CIDR, nên dùng iptables.)
  Giới hạn còn lại: tiến trình tdl vẫn truy cập được unix socket cục bộ (vd. systemd-resolved); mức rủi ro thấp.
- Session ghi ra file chmod 600 của `tdlrun`, xóa bằng `shred` ở bước `always()`. File tải về cũng bị shred sau khi upload.
- Mọi action ghim theo SHA; `permissions: {}` mặc định, job chỉ có `contents: read`; không persist credentials.
- Đầu vào kiểm tra 2 lớp (Worker + `scripts/prepare.sh`): chỉ link `t.me`, khoảng ≤ 50, ≤ 60 link/lượt, chặn `..`, `:`, `\`, ký tự điều khiển.
- Worker: kiểm tra secret-token webhook (sinh từ HMAC của bot token), chỉ các ID trong `OWNER_ID` (danh sách cách nhau bởi dấu phẩy) trong chat riêng, người khác bị im lặng; trả lời đúng cuộc chat đã gửi lệnh; chống trùng update và link (7 ngày, `/force` để tải lại); giới hạn 30 link/ngày; hàng chờ + khóa tuần tự (chỉ 1 job tải tại một thời điểm, cron mỗi phút đẩy job kế tiếp).
- Timeout: job 180 phút, mỗi link 45 phút, upload có retry/timeout. Lỗi/hủy đều báo về Telegram.

## Lệnh bot
Gửi link (hoặc nhiều link, hoặc khoảng `/1521-1530`) · `/main <link>` · `/sub <link>` · `/force <link>` · `/folder` · `/cd <path>` · `/mkdir <tên>` · `/ls [path]` · `/status` · `/cancel` · `/help`

## Việc còn lại (theo thứ tự)

### 1. Tạo bot
BotFather → `/newbot` → đặt tên → nhận token. Lấy user ID của từng tài khoản (chính và/hoặc phụ) qua @userinfobot, rồi ghép vào `OWNER_ID` dạng `111,222`. Chỉ cần một bot; cả hai tài khoản đều nhắn được.

### 2. Secrets cho Worker (Cloudflare → Workers → tg-dl → Settings → Variables and Secrets → Add → loại *Secret*)
| Tên | Giá trị |
|---|---|
| `TG_BOT_TOKEN` | token bot vừa tạo |
| `OWNER_ID` | user ID Telegram, một hoặc nhiều số cách nhau bởi dấu phẩy (vd. `111,222` cho tài khoản chính và phụ). Mọi ID trong danh sách đều dùng được cùng một bot. |
| `GH_PAT` | PAT ở bước 3 |

### 3. Tạo GitHub fine-grained PAT (đăng nhập HughBohl)
GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token
- Token name: `tg-dl-worker`; Expiration: 1 năm (hoặc ngắn hơn)
- Resource owner: **HughBohl**
- Repository access: **Only select repositories** → `tg-dl`
- Repository permissions: **Actions: Read and write** (Metadata: Read-only tự bật). Không cấp gì khác.
- Generate → dán vào secret `GH_PAT` của Worker (không gửi qua chat).

### 4. Secrets cho repo GitHub (repo tg-dl → Settings → Secrets and variables → Actions → New repository secret)
| Tên | Giá trị | Khi nào |
|---|---|---|
| `OWNER_ID` | giống Worker (vd. `111,222`) | ngay |
| `TG_BOT_TOKEN` | token bot (giống trên) | ngay |
| `TDL_SESSION_SUB` | session tài khoản phụ (bước 6) | sau cùng |
| `TDL_SESSION_MAIN` | session tài khoản chính (tùy chọn) | sau cùng |
| `RCLONE_CONF` | nội dung rclone.conf (bước 7) | sau cùng |

Variables (tùy chọn): `DRIVE_ROOT` (mặc định `TeleDownloads`), `SAVE_CAPTION` (`true`), `DL_DELAY` (`3s`).

### 5. Đặt webhook
Sau khi có `TG_BOT_TOKEN` và `OWNER_ID` trong Worker, mở một lần: `https://tg-dl.huyvugc.workers.dev/setup` → thấy "Webhook đã đặt xong ✅". Từ mỗi tài khoản trong danh sách, nhắn `/start` hoặc `/help` cho bot (cùng một bot, không cần bản sao).

### 6. (Sau cùng) Đăng nhập tdl cho tài khoản phụ
Trên máy tin cậy, dùng đúng bản tdl v0.20.4 (build từ SHA trên):
```
tdl login -T code --storage type=file,path=sess_sub.json
base64 -w0 sess_sub.json   # dán kết quả vào secret TDL_SESSION_SUB
shred -u sess_sub.json
```
Thu hồi bất cứ lúc nào: Telegram → Cài đặt → Thiết bị.

### 7. (Sau cùng) rclone cho Google Drive
`rclone config` → tạo remote tên **`gdrive`**, loại `drive`, scope khuyên dùng **`drive.file`** (rclone chỉ thấy file/thư mục do nó tạo – an toàn hơn). Nên dùng client_id riêng. Dán toàn bộ nội dung `rclone.conf` vào secret `RCLONE_CONF`.

### Thử nghiệm
Actions → tg-dl → Run workflow → mode `selftest`: build tdl + kiểm tra sandbox mạng, không cần secret.
