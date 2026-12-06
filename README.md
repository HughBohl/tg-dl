# tg-dl

My Telegram bot: send a `t.me/c/...` message link (or forward photos/videos), and it has GitHub Actions download the media with [tdl](https://github.com/iyear/tdl) v0.20.4, then upload to Google Drive with rclone. Media only — no captions or text.

Bot replies are in Vietnamese.

Flow: Telegram → Cloudflare Worker (only answers IDs in `OWNER_ID`) → `workflow_dispatch` on this repo → download job in the sandbox → Drive. The PAT only needs Actions permission on this repo.

## Drive folders

Default root: `MyDrive/Tlg` (change with the `DRIVE_ROOT` variable). Two subfolders: `đơn lẻ` and `album`.

- A link to a message with a single photo/video → `Tlg/đơn lẻ/`
- A link to a multi-file album → `Tlg/album/<N>` (N = current max number + 1)
- Several links in one message, or a range like `.../1521-1530` → also go into one `album/<N>`
- A message with no media → the bot reports it and stops; no folder is created

If a file name already exists, it gets a `_2`, `_3` suffix — nothing is overwritten. To pin a folder for the next download: `/cd album/17`. `/auto` switches back to automatic routing. `/folder` shows the current mode.

## Commands

Send links (separate multiple ones with spaces, newlines, or commas). You can put `ab42` in the message to force everything into `album/42`.

`/search <link>` · `/one <link>` (that message only, don't pull the whole album) · `/force <link>` · `/cd <path>` · `/auto` · `/folder` · `/mkdir <name>` · `/ls [path]` · `/status` · `/cancel` · `/help` · `/main` / `/sub` (pick which tdl session to use)

While a download is running, the bot edits one status message (with a Hủy button). Press Hủy to cancel the GitHub job, delete already-downloaded files, and skip a partial upload. Presses from anyone outside `OWNER_ID` are ignored.

Quota: 100 uses/day (UTC+7). If a batch would go over 100, the bot still finishes that batch, then locks. 1 link = 1 use; 10 forwarded photos/videos = 1 use (rounded up). `/ls` and `/mkdir` are capped at 40 uses/day.

## Forwarding photos/videos

Select photos/videos in Telegram and forward them to the bot. The Worker batches messages that arrive within a few seconds, then asks whether to save into an existing album, a new album, or `đơn lẻ` (when there is only one file). Videos from groups or users go through the Bot API, so they hit the 20 MB limit — for anything larger, send the original message link. Files from channels are downloaded by tdl at full size and are not subject to that 20 MB cap.

## Setup

### 1. Bot

BotFather → `/newbot` → copy the token. Get your Telegram user ID and put it in `OWNER_ID`. Multiple accounts: `111,222`.

### 2. Cloudflare Worker secrets (`tg-dl` → Settings → Variables and Secrets)

- `TG_BOT_TOKEN` — bot token
- `OWNER_ID` — user IDs, comma-separated
- `GH_PAT` — fine-grained PAT, this repo only, Actions: Read and write

### 3. GitHub repo secrets (Settings → Secrets and variables → Actions)

Same `OWNER_ID` and `TG_BOT_TOKEN`. After logging in tdl and rclone, also set:

- `TDL_SESSION_SUB` (required) and `TDL_SESSION_MAIN` (optional)
- `RCLONE_CONF` — the full rclone.conf file

Optional variables: `DRIVE_ROOT` (default `Tlg`; set to `.` if rclone already points `root_folder_id` at that folder), `DL_DELAY` (`3s`), `WORKER_URL` (your Worker origin; the workflow uses it for callbacks).

### 4. Webhook

Open `https://<your-worker>/setup` once. Then, from an account in `OWNER_ID`, send `/start` or `/help`.

### 5. tdl session

On a machine you trust, use tdl v0.20.4 exactly (build from the SHA in the workflow):

```sh
tdl login -T code --storage type=file,path=sess_sub.json
base64 -w0 sess_sub.json   # paste into the TDL_SESSION_SUB secret
shred -u sess_sub.json
```

Revoke sessions at Telegram → Settings → Devices.

### 6. rclone / Google Drive

`rclone config` → remote name `gdrive`, type `drive`. Do not use scope `drive.file` (the bot won't see existing albums, and numbering will restart at 1). Use scope `drive`, and ideally narrow it with the `root_folder_id` of the `Tlg` folder. Paste the whole `rclone.conf` into the `RCLONE_CONF` secret.

## Test without secrets

Actions → Run workflow → mode `selftest`: builds tdl, checks the sandbox, runs `test/e2e.sh` (fake tdl + a local Drive). Worker: `node worker/test.mjs`.

## Security (short)

Secrets are not in the repo; jobs that need secrets only run on `main`. The Worker only listens to private chats from `OWNER_ID`. GitHub logs `::add-mask::` rclone tokens, chat ids, Telegram links, and file names; the scripts also redact `TG_BOT_TOKEN` before printing. rclone is blocked from delete/move/sync; uploads use `--immutable`. tdl runs as its own Linux user, and outbound network is limited to Telegram IPs.

tdl is AGPL-3.0. This repo only invokes it as a tool and does not vendor tdl's source.

---

Bot trả lời bằng tiếng Việt. Thư mục Drive (`đơn lẻ`, `album`) và các lệnh giữ nguyên. README được viết lại bằng tiếng Anh cho dễ đọc; cách dùng không đổi.
