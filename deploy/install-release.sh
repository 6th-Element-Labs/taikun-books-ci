#!/bin/bash
set -euo pipefail
release_sha=${1:?source SHA is required}
archive=${2:?release archive is required}
archive_sha=${3:?archive SHA256 is required}
[[ $release_sha =~ ^[a-f0-9]{40}$ ]]
[[ $archive_sha =~ ^[a-f0-9]{64}$ ]]
exec 9>/run/lock/taikun-books-cutover
flock -n 9
books_host=books.taikunai.com
proxy_request() {
  local resource=$1
  shift
  curl -q --silent --show-error --max-time 55 --noproxy '*' \
    --resolve "$books_host:443:127.0.0.1" "$@" "https://$books_host/$resource"
}
verify_proxy_drain() {
  curl -q --fail --silent --show-error --max-time 3 --noproxy '*' http://127.0.0.1:2019/config/ |
    /usr/local/bin/node -e '
      const config = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      const servers = Object.values(config.apps?.http?.servers ?? {});
      const routes = servers.flatMap(server => server.routes ?? []).filter(route =>
        route.match?.some(matcher => matcher.host?.includes("books.taikunai.com")));
      function proxies(value) {
        if (!value || typeof value !== "object") return [];
        if (value.handler === "reverse_proxy") return [value];
        return Object.values(value).flatMap(proxies);
      }
      const [proxy, otherProxy] = proxies(routes);
      if (otherProxy || proxy?.upstreams?.length !== 1 || proxy.upstreams[0].dial !== "127.0.0.1:8141" ||
          proxy.transport?.keep_alive?.enabled !== false) process.exit(1);
    '
}
printf '%s  %s\n' "$archive_sha" "$archive" | sha256sum -c -
# A fresh host can complete TLS before the Books application is installed.
preflight_status=0
handshake=$(proxy_request readyz --max-time 3 --output /dev/null --write-out '%{time_appconnect}') || preflight_status=$?
if ! systemctl is-active --quiet caddy.service ||
   [[ $preflight_status != 0 && $preflight_status != 28 ]] ||
   ! awk -v elapsed="$handshake" 'BEGIN { exit !(elapsed + 0 > 0) }'; then
  echo 'Books HTTPS is unavailable. Restore the listener before activating a release.' >&2
  exit 1
fi
if ! systemctl is-active --quiet taikun-books-upstream-gate.service || ! verify_proxy_drain; then
  echo 'Start the Books upstream connection gate and load its Caddy route before activating a release.' >&2
  exit 1
fi
proxy_invocation=$(systemctl show --property=InvocationID --value caddy.service)
test -n "$proxy_invocation"
proxy_config=$(sha256sum /etc/caddy/Caddyfile)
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
# Take a fresh TLS connection for each sample, including during app restart or rollback.
watch_dir=$(mktemp -d /run/taikun-books-https.XXXXXX)
samples="$watch_dir/samples"
previous_env="$watch_dir/previous-env"
if test -f /etc/taikun-books.env; then
  cp -p /etc/taikun-books.env "$previous_env"
fi
record_https() {
  local phase=$1 status=0 metrics started
  started=$(date -u +%FT%T.%NZ)
  metrics=$(proxy_request readyz --output /dev/null --write-out '%{http_code} %{time_appconnect} %{time_total}' 2>/dev/null) || status=$?
  printf 'books_https_sample %s %s %s %s %s\n' \
    "$phase" "$started" "$(date -u +%FT%T.%NZ)" "$status" "${metrics:-000 0 0}" >> "$samples"
}
watch_https() {
  while [[ ! -e "$watch_dir/stop" ]] && kill -0 "$$" 2>/dev/null; do
    record_https cutover
    sleep 0.25
  done
}
finish_https_watch() {
  local installer_status=$? current_invocation current_config
  trap - EXIT
  : > "$watch_dir/stop"
  if ! wait "$watch_pid"; then
    echo 'The Books HTTPS watch stopped unexpectedly.' >&2
    installer_status=1
  fi
  record_https after
  cat "$samples"
  if ! awk '
    $2 == "cutover" { cutover++ }
    NF != 8 || $7 + 0 <= 0 { tls_failures++ }
    $5 != 0 || $6 == "000" { response_failures++ }
    $6 >= 500 { upstream_5xx++ }
    END {
      printf "books_https_summary samples=%d cutover_samples=%d tls_failures=%d response_failures=%d upstream_5xx=%d\n", NR, cutover, tls_failures, response_failures, upstream_5xx
      exit (!cutover || tls_failures > 0 || response_failures > 0 || upstream_5xx > 0)
    }
  ' "$samples"; then
    echo 'Books HTTPS continuity verification failed during cutover.' >&2
    installer_status=1
  fi
  current_invocation=$(systemctl show --property=InvocationID --value caddy.service)
  current_config=$(sha256sum /etc/caddy/Caddyfile)
  printf 'books_https_caddy invocation_before=%s invocation_after=%s caddyfile_before=%s caddyfile_after=%s\n' \
    "$proxy_invocation" "$current_invocation" "${proxy_config%% *}" "${current_config%% *}"
  if [[ $current_invocation != "$proxy_invocation" || $current_config != "$proxy_config" ]]; then
    echo 'Caddy invocation or configuration changed during Books cutover.' >&2
    installer_status=1
  fi
  unlink "$watch_dir/stop"
  unlink "$samples"
  if test -f "$previous_env"; then
    unlink "$previous_env"
  fi
  rmdir "$watch_dir"
  exit "$installer_status"
}
if test -L /opt/taikun-books/current; then
  record_https before
fi
watch_https 9>&- &
watch_pid=$!
trap finish_https_watch EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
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
  keep_env BOOKS_SHARED_INBOX_CONFIG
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
systemctl daemon-reload
systemctl enable taikun-books.service taikun-books-backup.timer taikun-books-inbox.timer
rollback() {
  if test -s /opt/taikun-books/previous-release; then
    ln -s "$(cat /opt/taikun-books/previous-release)" /opt/taikun-books/current.rollback
    mv -Tf /opt/taikun-books/current.rollback /opt/taikun-books/current
    if test -f "$previous_env"; then
      cp -p "$previous_env" /etc/taikun-books.env.next
      mv -Tf /etc/taikun-books.env.next /etc/taikun-books.env
    fi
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
if ! proxy_request readyz --fail --output /dev/null ||
   ! proxy_request healthz --fail |
     /usr/local/bin/node -e '
       const health = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
       if (health.status !== "ok" || health.revision !== process.argv[1]) process.exit(1);
     ' "$release_sha"; then
  rollback
fi
systemctl start taikun-books-backup.timer
