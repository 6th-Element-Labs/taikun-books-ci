#!/bin/bash
set -euo pipefail
release_sha=${1:?source SHA is required}
archive=${2:?release archive is required}
archive_sha=${3:?archive SHA256 is required}
[[ $release_sha =~ ^[a-f0-9]{40}$ ]]
[[ $archive_sha =~ ^[a-f0-9]{64}$ ]]
printf '%s  %s\n' "$archive_sha" "$archive" | sha256sum -c -
release_dir="/opt/taikun-books/releases/$release_sha"
test ! -e "$release_dir"
install -d "$release_dir"
tar -xzf "$archive" -C "$release_dir"
cd "$release_dir"
test "$(/usr/local/bin/node -p "require('./release.json').sourceSha")" = "$release_sha"
/usr/local/bin/npm ci --omit=dev --no-audit --no-fund
chown -R root:root "$release_dir"
# The packaging workspace is private; release code must be readable by the service user.
chmod -R a+rX "$release_dir"
/usr/local/bin/node --input-type=module -e "import { inspectReleaseTree } from './scripts/taikun/preflight-release.mjs'; await inspectReleaseTree('.')"
sudo -u taikun-books test -r "$release_dir/dist/server.cjs"
sudo -u taikun-books test -r "$release_dir/scripts/taikun/backup.mjs"
sudo -u taikun-books test -x "$release_dir"
if test -L /opt/taikun-books/current; then
  sudo -u taikun-books env BOOKS_DATA_DIR=/var/lib/taikun-books /usr/local/bin/node /opt/taikun-books/current/scripts/taikun/backup.mjs
  readlink -f /opt/taikun-books/current > /opt/taikun-books/previous-release
fi
ln -s "$release_dir" /opt/taikun-books/current.next
mv -Tf /opt/taikun-books/current.next /opt/taikun-books/current
keep_env() {
  local key=$1
  if test -f /etc/taikun-books.env; then
    grep -E "^${key}=" /etc/taikun-books.env || true
  fi
}
{
  echo "BOOKS_DATA_DIR=/var/lib/taikun-books"
  echo "BOOKS_PORT=8140"
  echo "BOOKS_ORIGIN=https://books.taikunai.com"
  echo "BOOKS_REVISION=$release_sha"
  keep_env BOOKS_IMAP_HOST
  keep_env BOOKS_IMAP_USER
  keep_env BOOKS_IMAP_PASSWORD
  keep_env BOOKS_MAIL_ADDRESS
  keep_env BOOKS_IMAP_FOLDER
  keep_env BOOKS_INBOX_TOKEN
  keep_env BOOKS_SMTP_HOST
  keep_env BOOKS_SMTP_PORT
  keep_env BOOKS_SMTP_USER
  keep_env BOOKS_SMTP_PASSWORD
  keep_env BOOKS_MAIL_FROM
  keep_env BOOKS_LLM_API_KEY
  keep_env BOOKS_LLM_BASE_URL
  keep_env BOOKS_LLM_MODEL
} > /etc/taikun-books.env.next
chmod 0600 /etc/taikun-books.env.next
mv /etc/taikun-books.env.next /etc/taikun-books.env
install -m 0644 deploy/taikun-books.service /etc/systemd/system/
install -m 0644 deploy/taikun-books-backup.service /etc/systemd/system/
install -m 0644 deploy/taikun-books-backup.timer /etc/systemd/system/
install -m 0644 deploy/taikun-books-inbox.service /etc/systemd/system/
install -m 0644 deploy/taikun-books-inbox.timer /etc/systemd/system/
chmod 0755 "$release_dir/deploy/poll-inbox.sh"
install -m 0644 deploy/Caddyfile /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl enable taikun-books.service taikun-books-backup.timer taikun-books-inbox.timer
rollback() {
  if test -s /opt/taikun-books/previous-release; then
    ln -sfn "$(cat /opt/taikun-books/previous-release)" /opt/taikun-books/current
    systemctl restart taikun-books.service || true
  fi
  echo 'Release startup failed. Previous release remains available.' >&2
  exit 1
}
if ! systemctl restart taikun-books.service; then
  rollback
fi
ready=0
for _ in $(seq 1 20); do
  # The service refuses requests whose Host is not BOOKS_ORIGIN, so probe as the public origin.
  if curl -fsS -H 'Host: books.taikunai.com' http://127.0.0.1:8140/readyz >/dev/null; then
    ready=1
    break
  fi
  sleep 1
done
if test "$ready" -ne 1; then
  rollback
fi
systemctl start taikun-books-backup.timer
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
