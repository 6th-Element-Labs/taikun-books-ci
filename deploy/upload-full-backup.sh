#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${BOOKS_REVISION:?Set the deployed Books revision}"
: "${BOOKS_RECOVERY_BUCKET:?Set the private recovery bucket}"
data_dir="${BOOKS_DATA_DIR:-/var/lib/taikun-books}"
instance_id="${BOOKS_INSTANCE_ID:-taikun}"
region="${AWS_REGION:-us-east-1}"
[[ "$instance_id" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]]
work=$(mktemp -d "$data_dir/.offhost-backup.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
chown taikun-books:taikun-books "$work"
creation=$(runuser -u taikun-books -- env BOOKS_DATA_DIR="$data_dir"   BOOKS_INSTANCE_ID="$instance_id" BOOKS_REVISION="$BOOKS_REVISION"   BOOKS_RECOVERY_DIR="$work" /usr/local/bin/node scripts/taikun/backup-full.mjs)
bundle=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["bundle"])' <<< "$creation")
[[ "$bundle" = "$work"/"$instance_id"-* && -d "$bundle" ]]
archive="$work/books-recovery.tar.gz"
tar -czf "$archive" -C "$bundle" .
checksum=$(openssl dgst -sha256 -binary "$archive" | openssl base64 -A)
key="instances/$instance_id/$(basename "$bundle").tar.gz"
result=$(/usr/local/bin/aws --region "$region" --no-cli-pager s3api put-object   --bucket "$BOOKS_RECOVERY_BUCKET" --key "$key" --body "$archive"   --server-side-encryption aws:kms --checksum-sha256 "$checksum" --if-none-match '*')
python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["ChecksumSHA256"]==sys.argv[1]; assert d["ServerSideEncryption"]=="aws:kms"' "$checksum" <<< "$result"
printf 'Verified encrypted recovery object %s SHA256 (base64) %s\n' "$key" "$checksum"
