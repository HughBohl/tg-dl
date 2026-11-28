#!/usr/bin/env bash
# Xóa sạch session, cấu hình rclone và file tải về. Luôn chạy.
set -uo pipefail
shred_dir() { [[ -d "$1" ]] && sudo find "$1" -type f -exec shred -fuz -n 1 {} + 2>/dev/null; sudo rm -rf "$1"; }
sudo pkill -KILL -u tdlrun 2>/dev/null || true
for d in /home/tdlrun/work /home/tdlrun/.tdl "${RUNNER_TEMP:-/tmp}/tgdl"; do shred_dir "$d" || true; done
rm -rf "${GITHUB_WORKSPACE:?}/bin" "${GITHUB_WORKSPACE:?}/out" 2>/dev/null || true
echo "cleanup xong"
