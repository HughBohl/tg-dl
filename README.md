# tg-dl

Bot Telegram riêng: gửi link tin nhắn `t.me/c/...` → GitHub Actions tải bằng **tdl v0.20.4 (SHA 9d7d49ee, đã audit)** → **rclone v1.76.0** đẩy lên Google Drive (tự chia thư mục) → bot báo tiến trình sống và kết quả. **Chỉ lấy media (ảnh/video/tệp), không lưu chú thích hay văn bản.**

```
Telegram → Worker tg-dl (Cloudflare, chỉ phục vụ các ID trong OWNER_ID, xếp hàng, giới hạn/ngày)
        → workflow_dispatch (GH_PAT chỉ có quyền Actions trên repo này)
        → job build (không secret) → job download (sandbox mạng) → Drive
```

## Cách bot chia thư mục (mặc định, tự động)
Gốc trên Drive: `MyDrive/Tlg` (biến repo `DRIVE_ROOT`, mặc định `Tlg`), hai thư mục con **`đơn lẻ`** và **`album`** (tên có dấu, chuẩn hóa Unicode NFC; nếu Drive đã có thư mục cùng tên ở dạng NFD hoặc khác hoa/thường thì dùng lại, không tạo trùng).

| Tin nhắn gửi cho bot | Kết quả |
|---|---|
| 1 link, tin đó (sau khi tdl `--group` gom cả album) chỉ có **1** ảnh/video | `Tlg/đơn lẻ/` |
| 1 link, tin đó là album có **nhiều** ảnh/video (vd. mô tả + 3-4 ảnh + 3-4 video) | thư mục mới `Tlg/album/<N>` |
| **Nhiều link trong cùng 1 tin nhắn** (cách nhau bằng dấu cách hoặc xuống dòng) hoặc khoảng `.../1521-1530` | coi là 1 album: tải lần lượt, tất cả vào **một** thư mục mới `Tlg/album/<N>` — kể cả khi tổng chỉ có 1 file |
| Tin chỉ có văn bản / không có media | báo "không có media", không tạo thư mục |

- `N` = số lớn nhất đang có trong `Tlg/album` + 1 (bỏ qua tên không phải số; rỗng thì bắt đầu từ 1). Tính lúc upload bằng `rclone lsf`, kiểm tra lại ngay trước khi `mkdir` và đếm lại sau khi tạo; ngoài ra workflow chỉ chạy 1 job tải một lúc.
- Tin có "mô tả + ảnh + video": bot chỉ lấy ảnh và video, bỏ phần văn bản.
- Trùng tên trong thư mục đích: tự thêm `_2`, `_3`… trước đuôi file, không ghi đè.
- **Thủ công:** `/cd <đường dẫn>` (tính từ `Tlg`, vd. `/cd album/17` để thêm vào album 17) chỉ áp dụng cho **lần tải kế tiếp** rồi tự về tự động (để một lệnh quên không làm lệch các lần sau). `/auto` hủy chọn; `/folder` xem chế độ.

## Tiến trình sống và nút Hủy
- Khi bạn gửi link, bot gửi 1 tin trạng thái có nút **❌ Hủy** và sửa chính tin đó (tối đa ~1 lần/4 giây, tránh giới hạn của Telegram): giai đoạn (chờ → tải → upload → xong/lỗi), thanh tiến độ và %, link thứ mấy, số file đã tải, tên file đang tải, số file đã lên Drive.
- % lấy từ đầu ra của tdl nếu đọc được; nếu không thì dựa vào số link/số file. Tổng số file của một album tdl không báo trước, nên tiến độ tổng được tính theo link (tải ≈ 60%) và theo số file khi upload (≈ 40%). **Định dạng đầu ra thật của tdl chưa kiểm được khi chưa đăng nhập: lần chạy thật đầu tiên có thể cần chỉnh cách đọc %.**
- Bấm ❌ Hủy: Worker kiểm tra người bấm có trong `OWNER_ID`, đặt cờ hủy trong KV, hủy luôn lượt chạy GitHub (PAT có Actions Read/write); workflow cũng tự hỏi Worker mỗi ~8 giây và giữa các file. Đang chờ trong hàng thì bị xóa khỏi hàng. File đã tải bị xóa, **không** upload nửa chừng. Người không có trong `OWNER_ID` bấm nút: bị bỏ qua im lặng.
- Tin cuối: đường dẫn thư mục + link Drive (nếu lấy được), số file/dung lượng (ảnh/video), danh sách lỗi (tối đa 8 dòng). Có thêm 1 tin mới để điện thoại báo chuông.

## An toàn
- tdl build từ source đúng commit đã audit, Go 1.25.14, `CGO_ENABLED=0 -trimpath`, `go mod verify`, `GOTOOLCHAIN=local`.
- tdl chạy bằng user Linux riêng `tdlrun`, `env -i` (không thấy secret nào khác), iptables chỉ cho user đó ra dải IP Telegram (core.telegram.org/resources/cidr.txt); chặn cả DNS/loopback. Bước selftest kiểm tra việc chặn trước mỗi lượt.
  (step-security/harden-runner bản miễn phí không hỗ trợ repo private và không nhận dải CIDR, nên dùng iptables.)
  Giới hạn còn lại: tiến trình tdl vẫn truy cập được unix socket cục bộ (vd. systemd-resolved); mức rủi ro thấp.
- Session ghi ra file chmod 600 của `tdlrun`, xóa bằng `shred` ở bước `always()`. File tải về cũng bị shred sau khi upload.
- Mọi action ghim theo SHA; `permissions: {}` mặc định, job chỉ có `contents: read`; không persist credentials.
- Đầu vào kiểm tra 2 lớp (Worker + `scripts/prepare.sh`): chỉ link `t.me`, khoảng ≤ 50, ≤ 60 link/lượt, chặn `..`, `:`, `\`, ký tự điều khiển.
- Worker: kiểm tra secret-token webhook (sinh từ HMAC của bot token), chỉ các ID trong `OWNER_ID` (danh sách cách nhau bởi dấu phẩy) trong chat riêng, người khác bị im lặng; trả lời đúng cuộc chat đã gửi lệnh; chống trùng update; nhớ link đã tải ở đâu (xem mục *Link đã tải*); link đang xếp hàng/đang tải không nhận lại; giới hạn mềm 100 lượt/ngày (còn dưới 100 thì cho hết đợt đang gửi, sau đó khóa); hàng chờ + khóa tuần tự (chỉ 1 job tải tại một thời điểm, cron mỗi phút đẩy job kế tiếp).
- Timeout: job 180 phút, mỗi link 45 phút, upload có retry/timeout. Lỗi/hủy đều báo về Telegram.

## Lệnh bot
Gửi link (hoặc nhiều link trong 1 tin, hoặc khoảng `/1521-1530`) · `/search <link>` (xem đã lưu ở album nào, không tải) · `/main <link>` · `/sub <link>` · `/force <link>` (tải luôn, không hỏi) · `/one <link>` (chỉ đúng 1 tin) · `/cd <path>` (một lần) · `/auto` · `/folder` · `/mkdir <tên>` · `/ls [path]` (tính từ `Tlg`) · `/status` · `/cancel` · `/help`

## Việc còn lại (theo thứ tự)

### 1. Tạo bot
BotFather → `/newbot` → đặt tên → nhận token. Lấy user ID của từng tài khoản (chính và/hoặc phụ) qua @userinfobot, rồi ghép vào `OWNER_ID` dạng `111,222`. Chỉ cần một bot; cả hai tài khoản đều nhắn được.

### 2. Secrets cho Worker (Cloudflare → Workers → tg-dl → Settings → Variables and Secrets → Add → loại *Secret*)
| Tên | Giá trị |
|---|---|
| `TG_BOT_TOKEN` | token bot vừa tạo |
| `OWNER_ID` | user ID Telegram, một hoặc nhiều số cách nhau bởi dấu phẩy (vd. `111,222` cho tài khoản chính và phụ). Mọi ID trong danh sách đều dùng được cùng một bot. |
| `GH_PAT` | PAT ở bước 3 |

### 3. Tạo GitHub fine-grained PAT 
GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token
- Token name: `tg-dl-worker`; Expiration: 1 năm (hoặc ngắn hơn)
- Resource owner: 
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

Variables (tùy chọn): `DRIVE_ROOT` (mặc định `Tlg`; đặt `.` nếu rclone dùng `root_folder_id` trỏ thẳng vào thư mục Tlg), `DL_DELAY` (`3s`), `WORKER_URL` (mặc định `https://tg-dl.huyvugc.workers.dev`, dùng để workflow hỏi cờ Hủy).

### 5. Đặt webhook
Sau khi có `TG_BOT_TOKEN` và `OWNER_ID` trong Worker (webhook nhận cả `message` và `callback_query` cho nút Hủy), mở một lần: `https://tg-dl.huyvugc.workers.dev/setup` → thấy "Webhook đã đặt xong ✅". Từ mỗi tài khoản trong danh sách, nhắn `/start` hoặc `/help` cho bot (cùng một bot, không cần bản sao).

### 6. (Sau cùng) Đăng nhập tdl cho tài khoản phụ
Trên máy tin cậy, dùng đúng bản tdl v0.20.4 (build từ SHA trên):
```
tdl login -T code --storage type=file,path=sess_sub.json
base64 -w0 sess_sub.json   # dán kết quả vào secret TDL_SESSION_SUB
shred -u sess_sub.json
```
Thu hồi bất cứ lúc nào: Telegram → Cài đặt → Thiết bị.

### 7. (Sau cùng) rclone cho Google Drive
`rclone config` → tạo remote tên **`gdrive`**, loại `drive`. **Lưu ý scope:** bot phải *thấy* các album đã có (vd. `album/17`) để tính số mới, nên **không dùng `drive.file`** (scope này chỉ thấy file do chính rclone tạo, sẽ khiến số album bị đếm lại từ 1). Dùng scope **`drive`** (toàn quyền Drive) và nên thu hẹp bằng `root_folder_id` = ID thư mục `Tlg` (khi đó đặt biến repo `DRIVE_ROOT` = `.`), hoặc dùng client_id riêng. Dán toàn bộ nội dung `rclone.conf` vào secret `RCLONE_CONF`.

### Thử nghiệm
Actions → tg-dl → Run workflow → mode `selftest` (không cần secret): build tdl, kiểm tra sandbox mạng, rồi chạy **E2E giả lập** (`test/e2e.sh`): tdl giả + Drive cục bộ, kiểm tra chia đơn lẻ/album, đánh số `N`, tên Unicode, NFD, đụng tên `_2`, dự phòng sub→main, thư mục tuỳ chọn, tin không có media, lỗi lạ. Worker có `worker/test.mjs` (`node worker/test.mjs`): kiểm tra chủ bot, nút Hủy, `/cd` một lần, nhóm link, chữ ký `/job-state` và `/job-report`, hỏi/nút ✅ Có ❌ Không (một lần, hết hạn, bấm đúp, nhiều link, khoảng link).
E2E cũng chạy một Worker giả (`test/mock_worker.py`) để kiểm tra workflow báo đúng thư mục và ký HMAC đúng.

## Album từ 1 link và chuyển tiếp nhiều ảnh/video (12/2026)

### Link 1 ảnh trong album → cả album
- Mỗi ảnh trong album Telegram là 1 tin riêng (ID liên tiếp, chung `grouped_id`). Workflow gọi `tdl dl --group`: tdl đọc lịch sử quanh tin đó (từ ID+10 về ID−9, tối đa 20 tin — album Telegram tối đa 10 mục) và lấy mọi tin cùng `grouped_id`. Giới hạn cứng trong tdl, không quét rộng hơn.
- Trong cùng 1 job, link nào đã nằm trong album vừa tải của link trước thì **bỏ qua, không tải trùng** (vd gửi `…/100-119` cho 2 album 10 ảnh → chỉ tải mỗi album 1 lần). Với link `t.me/<tên>/…` bot học ID kênh từ tên file tdl để so.
- Tắt: `/one <link…>` chỉ tải đúng tin trong link (`expand=false`). `abNN` vẫn áp dụng như cũ.
- Hạn mức: **1 link = 1 lượt** dù album có 10 ảnh (như trước). Link bị bỏ vì trùng album vẫn đã tính lượt lúc xếp hàng.
- Nhóm đăng 20 ảnh = 2 album (mỗi album tối đa 10): gửi link 1 ảnh của mỗi album trong **cùng 1 tin** (→ 1 thư mục album), hoặc khoảng `…/<đầu>-<cuối>`, hoặc chuyển tiếp (bên dưới).

### Chuyển tiếp
- Chọn nhiều ảnh/video (hoặc "Chọn tất cả") → Chuyển tiếp → bot. Mỗi tin đến là 1 update riêng; Worker gửi từng tin vào **Durable Object `FwdBatch`** (1 đối tượng cho mỗi chat, binding `FWD`). DO chạy tuần tự nên không đua ghi như KV; mỗi tin đặt lại alarm = `min(tin cuối + 4 giây, tin đầu + 25 giây)`. Khi alarm chạy, DO **xóa đợt trước rồi mới xử lý** → không bao giờ xử lý 2 lần (kể cả khi alarm chạy lại), Telegram gửi lặp cùng `message_id` chỉ lưu 1 lần.
- Sau khi gom xong: nếu có `abNN` thì vào `album/NN` không hỏi. Nếu không có `abNN` và chưa từng tải, bot hỏi **"Lưu N ảnh/video này vào đâu?"** với nút inline 📁 Album có sẵn / 🆕 Album mới / ❌ Hủy (thêm 📄 Đơn lẻ khi chỉ 1 mục). Bấm Album có sẵn → tin ForceReply "Nhập số album (vd 47)"; trả lời `47`, `ab47` hoặc `album 47` (1–99999, chưa có thì tạo) rồi mới xếp hàng. Nhập sai thì hỏi lại. Hết hạn 15 phút, mỗi nút dùng 1 lần. Lệnh (`/status`…) và link t.me gửi khi đang hỏi không bị nuốt. Đã tải trước đây → câu hỏi trùng như link, có thêm nút 📁 Album có sẵn. Mục đang trong hàng chờ → báo, không xếp lại. Chỉ tính lượt khi thật sự xếp hàng.
- `abNN` cho đợt chuyển tiếp: gửi tin chỉ có `abNN` ngay trước/sau khi chuyển tiếp (trong khoảng 4 giây), hoặc ghi vào ô **bình luận** khi chuyển tiếp (Telegram gửi bình luận thành 1 tin riêng). Chú thích của tin gốc **bị bỏ qua** (là nội dung của nhóm, có thể chứa link/chữ lạ). Ảnh Đại Ca gửi thẳng (không chuyển tiếp) thì nhận `abNN` trong chú thích.
- Cách lấy file:
  1. Tin từ **kênh** (`forward_origin.type = channel`): dựng link gốc `t.me/<tên>/<id>` hoặc `t.me/c/<id>/<msg>` → tdl tải bản gốc (không giới hạn 20 MB, **không** `--group` vì Đại Ca đã tự chọn). Lỗi (tài khoản phụ không vào được kênh) → dự phòng Bot API nếu file ≤ 20 MB.
  2. Tin từ **nhóm** / người / ẩn danh: Bot API không cho biết nhóm gốc và số tin, nên không dựng được link. Workflow tải bằng **Bot API `getFile`** (chạy ngoài sandbox, chỉ tới `api.telegram.org`, token chỉ qua stdin của curl). Giới hạn Telegram: **20 MB/file** — ảnh luôn đủ; video lớn hơn bị Worker loại ngay và báo "gửi link tin gốc".
  - Phương án khác cho video > 20 MB từ nhóm (chưa làm, cần Đại Ca duyệt): bot gửi bản sao file sang chat của tài khoản phụ với bot rồi tdl tải từ đó; hoặc tự chạy Bot API server riêng (giới hạn 2 GB) — đều là thay đổi kết nối Telegram.
- Tách nguồn: mỗi kênh 1 lượt riêng; mọi tin từ nhóm (không phân biệt được nhóm nào) là 1 nguồn; ảnh gửi thẳng là 1 nguồn. Tối đa `MAX_PER_MSG` (60) mục/đợt, phần dư báo bỏ. Tin không phải ảnh/video (chữ, PDF, sticker…) bị bỏ qua có ghi chú.
- Hạn mức: **10 ảnh/video chuyển tiếp = 1 lượt** (làm tròn lên; tương đương 1 link album). 12 ảnh = 2 lượt.
- Tên file: `fwd_<thứ tự>_<file_unique_id>.<đuôi>` (ASCII, Worker và `prepare.sh` đều kiểm tra). Workflow nhận thêm 2 input: `files` (JSON `[{f,u,s,n,l}]`) và `expand`.
- Không đổi webhook: tin chuyển tiếp là update `message`, đã nằm trong `allowed_updates`. Menu lệnh cạnh ô nhập (setMyCommands, không phải hàng nút cố định) gồm search, one, status, ls, mkdir, cd, auto, folder, main, sub, force, cancel, help; chỉ gắn cho chat của chủ bot. `/setup` công khai không đặt lại menu nếu webhook đã đúng, để không đụng webhook.

## Link đã tải
- Sau khi upload xong, workflow gọi `POST /job-report` của Worker (ký HMAC-SHA256 bằng `TG_BOT_TOKEN`, cùng cách với `/job-state`, không cần secret mới; mỗi job chỉ nhận 1 lần). Worker ghi vào KV `done:<c/id/msg | u/tên/msg>` = thư mục, loại, ngày — không hết hạn. Với link `t.me/c/...`, các tin cùng album (suy từ tên file tdl) cũng được ghi.
- **Chỉ định album ngay trong tin:** thêm token `abNN` (NN = 1…99999, không phân biệt hoa thường, đứng riêng, cách link bằng dấu cách / xuống dòng / dấu phẩy), vd `https://t.me/c/123/15 ab42` → tải TẤT CẢ link trong tin vào `album/42` (chưa có thì tạo), không hỏi gì dù link đã tải trước đây (trùng tên file tự thêm `_2`). Hai `abNN` khác nhau trong 1 tin hoặc số ngoài 1…99999 → bot báo lỗi. `abNN` thắng `/cd`; dùng được với `/main`, `/sub`, `/force`; giới hạn ngày, 1 job/lần, chặn link đang xử lý vẫn áp dụng.
- **Gửi link đã tải (không có abNN)** → bot báo nơi đã lưu và hiện lựa chọn, mỗi lựa chọn 1 dòng:
  - mọi link trùng cùng nằm trong 1 album N: "Link A đã nằm trong album N, chọn:" → *Tải tiếp link chưa tải vào album N* · *Tải tất cả vào album N* (tải lại cả link trùng, file trùng tên thêm `_2`) · *Tải tất cả vào album mới* · ❌ Hủy;
  - trùng ở nhiều album khác nhau: liệt kê từng link + album; mỗi album một nút *Tải link chưa tải vào album N* (tối đa 4) + *Tải tất cả vào album mới* + Hủy. Bot không tự đoán;
  - 1 link đã tải: *Tải lại vào album N* (hoặc *đơn lẻ* nếu vốn ở đơn lẻ) · *Tải lại vào album mới* · Hủy; bản ghi đơn lẻ / không rõ thư mục chỉ có lựa chọn album mới.
  "Album mới" = số lớn nhất trên Drive + 1, tính lúc job chạy (Worker không đọc được Drive nên nút ghi "số lớn nhất + 1", tin trạng thái cho biết số thật).
- Nút chỉ chủ bot bấm được, dùng 1 lần, hết hạn sau 24 giờ ("hết hạn"), bấm đúp không tạo job thứ hai (job id cố định theo yêu cầu). `/force` bỏ qua câu hỏi và tự chia như thường. Link tách được bằng dấu cách, xuống dòng hoặc dấu phẩy.
- Link đang nằm trong hàng chờ hoặc đang tải: bot báo đang xử lý, không hỏi.

## Bảo mật (tóm tắt)
- Worker chỉ nghe OWNER_ID trong chat riêng; webhook có secret; /job-state, /job-report ký HMAC; /setup không làm gì khi webhook đang ổn.
- Mọi tin gửi ra Telegram đều được che token (redact). Token Google trong RCLONE_CONF được `::add-mask::` trong log.
- rclone chỉ được gọi qua `rclone_safe` (chặn delete/purge/move/sync/…; `--max-delete 0`), upload dùng `--immutable` nên không ghi đè file đã có.
- Tên file tải về được làm sạch (ký tự điều khiển, ký tự đảo chiều RTL, symlink, tên quá dài). Job có secret chỉ chạy trên nhánh main.
- Giới hạn: 100 lượt/ngày (mốc mềm: nếu lúc gửi đợt còn dưới 100 thì cho trọn đợt, có thể hơi vượt, rồi khóa đến hết ngày). 1 link = 1 lượt; 10 ảnh/video chuyển tiếp = 1 lượt (làm tròn lên). 40 lệnh /ls,/mkdir mỗi ngày.
