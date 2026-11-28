#!/usr/bin/env bash
# Sandbox cho tdl: chạy bằng user riêng "tdlrun", mạng của user này chỉ được ra dải IP Telegram.
# (harden-runner bản free không hỗ trợ repo private và không nhận dải CIDR, nên dùng iptables owner-match.)
set -euo pipefail
U=tdlrun
V4=(91.108.56.0/22 91.108.4.0/22 91.108.8.0/22 91.108.16.0/22 91.108.12.0/22 149.154.160.0/20 91.105.192.0/23 91.108.20.0/22 185.76.151.0/24)
V6=(2001:b28:f23d::/48 2001:b28:f23f::/48 2001:67c:4e8::/48 2001:b28:f23c::/48 2a0a:f280::/32)

as_u() { sudo -u "$U" env -i HOME=/home/$U PATH=/usr/bin:/bin LANG=C.UTF-8 "$@"; }

case "${1:-}" in
setup)
  bin="${2:?đường dẫn tdl}"
  id "$U" >/dev/null 2>&1 || sudo useradd -m -s /usr/sbin/nologin "$U"
  sudo chmod 700 /home/$U
  sudo install -d -o root -g root -m 755 /opt/tdl
  sudo install -o root -g root -m 755 "$bin" /opt/tdl/tdl
  sudo install -d -o "$U" -g "$U" -m 700 /home/$U/work
  for t in iptables ip6tables; do
    sudo $t -N TDL_EGRESS 2>/dev/null || sudo $t -F TDL_EGRESS
    sudo $t -D OUTPUT -m owner --uid-owner "$U" -j TDL_EGRESS 2>/dev/null || true
  done
  for c in "${V4[@]}"; do sudo iptables -A TDL_EGRESS -d "$c" -p tcp -j ACCEPT; done
  for c in "${V6[@]}"; do sudo ip6tables -A TDL_EGRESS -d "$c" -p tcp -j ACCEPT; done
  # Không cho ra loopback (chặn cả DNS stub 127.0.0.53) và mọi nơi khác.
  sudo iptables -A TDL_EGRESS -j REJECT --reject-with icmp-port-unreachable
  sudo ip6tables -A TDL_EGRESS -j REJECT
  sudo iptables -I OUTPUT 1 -m owner --uid-owner "$U" -j TDL_EGRESS
  sudo ip6tables -I OUTPUT 1 -m owner --uid-owner "$U" -j TDL_EGRESS
  echo "sandbox ok"
  ;;
selftest)
  fail=0
  as_u /opt/tdl/tdl version >/dev/null || { echo "::error::tdl không chạy được"; fail=1; }
  if as_u timeout 8 bash -c 'exec 3<>/dev/tcp/149.154.167.50/443' 2>/dev/null; then echo "OK  Telegram DC2 kết nối được"; else echo "::error::không kết nối được Telegram"; fail=1; fi
  for dst in 1.1.1.1/443 8.8.8.8/53 140.82.112.3/443 142.250.4.100/443 127.0.0.53/53; do
    if as_u timeout 6 bash -c "exec 3<>/dev/tcp/${dst}" 2>/dev/null; then echo "::error::KHÔNG bị chặn: $dst"; fail=1; else echo "OK  bị chặn: $dst"; fi
  done
  # Chủ (runner) vẫn phải ra mạng bình thường
  curl -fsS -o /dev/null --max-time 10 https://www.googleapis.com/discovery/v1/apis && echo "OK  runner vẫn ra mạng" || { echo "::error::runner mất mạng"; fail=1; }
  sudo iptables -L TDL_EGRESS -n -v | tail -3
  exit $fail
  ;;
teardown)
  sudo pkill -KILL -u "$U" 2>/dev/null || true
  for t in iptables ip6tables; do
    sudo $t -D OUTPUT -m owner --uid-owner "$U" -j TDL_EGRESS 2>/dev/null || true
    sudo $t -F TDL_EGRESS 2>/dev/null || true
    sudo $t -X TDL_EGRESS 2>/dev/null || true
  done
  echo "sandbox teardown"
  ;;
*) echo "usage: $0 setup <tdl>|selftest|teardown"; exit 2 ;;
esac
