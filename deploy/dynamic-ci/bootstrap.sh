#!/bin/bash
# From-zero recipe of the on-demand CI server (card 1559e9fe), run once by cloud-init as root on a fresh Ubuntu.
# It gives the server what the permanent node has: swap, node (+ libatomic1), gh, journald cap, memory ceiling per
# job, ssh-only firewall with no IPv6, and then the SAME runner recipe (deploy/permanent-node/ci-runners.sh) with
# CI_ONLY=1 and a prefix of its own, so it never takes over a registration of another server.
#
# Environment (from /root/ci-env, written by cloud-init): REG_TOKEN, URL, RUNNER_PREFIX, RAW_BASE, N, N_LIGHT.
set -euo pipefail
: "${REG_TOKEN:?}" "${URL:?}" "${RUNNER_PREFIX:?}" "${RAW_BASE:?}"
export DEBIAN_FRONTEND=noninteractive
APT=(-o DPkg::Lock::Timeout=600)

# Swap cushion, same as the permanent node.
if [ ! -f /swapfile ]; then fallocate -l 8G /swapfile; chmod 600 /swapfile; mkswap -q /swapfile; fi
swapon --show | grep -q /swapfile || swapon /swapfile
grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
printf 'vm.swappiness=10\nvm.oom_dump_tasks=0\nnet.ipv6.conf.all.disable_ipv6=1\nnet.ipv6.conf.default.disable_ipv6=1\n' > /etc/sysctl.d/90-ci.conf
sysctl -q --system
install -d /etc/systemd/journald.conf.d
printf '[Journal]\nSystemMaxUse=2G\nSystemKeepFree=10G\n' > /etc/systemd/journald.conf.d/tetto.conf
systemctl restart systemd-journald

# Firewall: ssh only (IPv6 is off, the Hetzner firewall repeats the rule from outside).
iptables -P INPUT ACCEPT; iptables -F INPUT
iptables -A INPUT -i lo -j ACCEPT
iptables -A INPUT -m state --state ESTABLISHED,RELATED -j ACCEPT
iptables -A INPUT -p tcp --dport 22 -j ACCEPT
iptables -P INPUT DROP

# node needs libatomic1 and a fresh image has neither it nor npx (ci-runners.sh stops without npx).
apt-get "${APT[@]}" update -qq
apt-get "${APT[@]}" install -y -qq libatomic1 curl xz-utils ca-certificates >/dev/null
NV=${NODE_VERSION:-v22.12.0}
[ "$(node -v 2>/dev/null)" = "$NV" ] || curl -fsSL "https://nodejs.org/dist/$NV/node-$NV-linux-x64.tar.xz" | tar xJ -C /usr/local --strip-components=1 --exclude='*/share/doc' --exclude='*/CHANGELOG.md' --exclude='*/README.md' --exclude='*/LICENSE'
if ! command -v gh >/dev/null; then
  install -d -m 755 /etc/apt/keyrings
  curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg
  echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list
  apt-get "${APT[@]}" update -qq && apt-get "${APT[@]}" install -y -qq gh >/dev/null
fi

# Per-job memory ceiling and the governor's settings, as on the permanent node.
install -d /etc/systemd/system/ci-runner@.service.d /etc/systemd/system/ci-governor.service.d
printf '[Service]\nMemoryMax=12G\nMemorySwapMax=0\nOOMPolicy=continue\n' > /etc/systemd/system/ci-runner@.service.d/95-memoria-job.conf
printf '[Service]\nEnvironment=CI_MAX_JOBS=14\nEnvironment=CI_LOAD_CAP=40\nEnvironment=CI_SWAP_MAX_GB=7.8\nEnvironment=CI_QUEUE_META_S=60\n' > /etc/systemd/system/ci-governor.service.d/cap.conf

# The recipe and the governor come from the repo, the same files the permanent node runs.
for f in ci-runners.sh ci-governor.py ci-governor.service; do curl -fsSL "$RAW_BASE/$f" -o "/root/$f"; done
set -a; CI_ONLY=1; set +a
export CI_ONLY REG_TOKEN URL RUNNER_PREFIX N="${N:-4}" N_LIGHT="${N_LIGHT:-2}"
bash /root/ci-runners.sh
rm -f /root/ci-env
echo bootstrap-ok
