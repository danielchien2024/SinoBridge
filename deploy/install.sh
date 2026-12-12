#!/usr/bin/env bash
# Run as the OS Login administrator inside an extracted git archive. Never start the bot here.
set -euo pipefail
cd "$(dirname "$0")/.."
release=${1:?Supply the full git commit SHA}
[[ $release =~ ^[0-9a-f]{40}$ && $(uname -m) == x86_64 && $EUID != 0 ]] || exit 2
target="/opt/sinobridge/releases/$release"
[[ ! -e $target && ! -e node ]] || { echo 'Use a new release directory.' >&2; exit 1; }

# Give transient peaks (including npm ci) room on the existing disk of the e2-micro.
if [[ ! -e /sinobridge.swap && $(wc -l < /proc/swaps) == 1 ]]; then
  sudo mkswap --size 1GiB --file /sinobridge.swap
  sudo chmod 0600 /sinobridge.swap
  sudo swapon /sinobridge.swap
  echo '/sinobridge.swap none swap sw,nofail 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

curl -fsSL --retry 3 -o node.tar.xz https://nodejs.org/dist/v26.14.0/node-v26.14.0-linux-x64.tar.xz
echo '9d71dc178e15eb59247e7acfc863b1ad501d0c8feffbec81ff775d43cfb0e8f1  node.tar.xz' | sha256sum -c -
mkdir node
tar -xJf node.tar.xz --strip-components=1 -C node
export PATH="$PWD/node/bin:$PATH"
export NODE_OPTIONS=--dns-result-order=ipv6first
node src/ops/network.ts
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
node --test --test-concurrency=1 'test/**/*.test.ts'

if ! id sinobridge >/dev/null 2>&1; then
  sudo useradd --system --user-group --home-dir /var/lib/sinobridge --no-create-home --shell /usr/sbin/nologin sinobridge
fi
sudo install -d -m 0755 "$target"
sudo cp -R node node_modules src deploy package.json package-lock.json "$target/"
sudo chmod -R go+rX,go-w "$target"
sudo install -d -m 0750 -o root -g sinobridge /etc/sinobridge
sudo install -d -m 0700 -o sinobridge -g sinobridge /var/lib/sinobridge
echo "Release $release prepared. No service started."
