#!/bin/bash
# systemd loads /etc/taikun-books.env through EnvironmentFile before this runs.
# Do nothing until the mailbox and the poll token are configured, so the audit
# log does not fill with disabled polls.
set -euo pipefail
if test -z "${BOOKS_INBOX_TOKEN:-}" || test -z "${BOOKS_IMAP_USER:-}" || test -z "${BOOKS_IMAP_PASSWORD:-}"; then
  exit 0
fi
key=$(cat /proc/sys/kernel/random/uuid)
curl -fsS -X POST \
  -H 'Host: books.taikunai.com' \
  -H "Authorization: Bearer ${BOOKS_INBOX_TOKEN}" \
  -H 'Content-Type: application/json' \
  -d "{\"idempotencyKey\":\"inbox-${key}\"}" \
  "http://127.0.0.1:${BOOKS_PORT:-8140}/api/v1/operations/mail.poll"
