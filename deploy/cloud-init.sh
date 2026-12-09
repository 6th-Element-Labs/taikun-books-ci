#!/bin/sh
# Lightsail prepends its own /bin/sh wrapper to launch scripts.
set -eu
export DEBIAN_FRONTEND=noninteractive
if ! swapon --show=NAME --noheadings | grep -q /swapfile; then
  fallocate -l 1G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
apt-get update
apt-get install -y --no-install-recommends ca-certificates curl xz-utils caddy
node_version=v22.23.2
node_archive="node-${node_version}-linux-x64.tar.xz"
node_sha256=d60acfe00a2932254bb0ad20e01b0d74397a0875595de719654b214f4b03f307
curl -fsSL "https://nodejs.org/dist/${node_version}/${node_archive}" -o "/tmp/${node_archive}"
printf '%s  %s\n' "$node_sha256" "/tmp/${node_archive}" | sha256sum -c -
tar -xJf "/tmp/${node_archive}" --strip-components=1 -C /usr/local
rm "/tmp/${node_archive}"
id taikun-books >/dev/null 2>&1 || useradd --system --home /var/lib/taikun-books --shell /usr/sbin/nologin taikun-books
install -d -m 0755 /opt/taikun-books/releases
install -d -m 0700 -o taikun-books -g taikun-books /var/lib/taikun-books
cat > /etc/sysctl.d/90-taikun-books.conf <<'SYSCTL'
vm.swappiness=10
SYSCTL
sysctl --system
