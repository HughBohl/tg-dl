#!/usr/bin/env bash
# Cài rclone ghim phiên bản, kiểm tra SHA256 trước khi dùng.
set -euo pipefail
: "${PIN_RCLONE_VERSION:?}" "${PIN_RCLONE_SHA256:?}"
tmp="$(mktemp -d)"
f="rclone-${PIN_RCLONE_VERSION}-linux-amd64.zip"
curl -fsSL --retry 3 --max-time 120 -o "$tmp/$f" "https://downloads.rclone.org/${PIN_RCLONE_VERSION}/$f"
echo "${PIN_RCLONE_SHA256}  $tmp/$f" | sha256sum -c -
unzip -q "$tmp/$f" -d "$tmp"
sudo install -m 755 "$tmp/rclone-${PIN_RCLONE_VERSION}-linux-amd64/rclone" /usr/local/bin/rclone
rm -rf "$tmp"
rclone version | awk 'NR==1'
