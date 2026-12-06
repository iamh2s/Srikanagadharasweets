#!/usr/bin/env bash
# Daily backup for one shop: dump the database, compress it, encrypt it to the owner's public key,
# and copy it off Hostinger. The server can encrypt but never decrypt.
# Usage: backup-db.sh <config file>   (template: scripts/hostinger/backup.env.template)
# Keep the config, the database login file and the work directory outside every web root, mode 600/700.
set -euo pipefail
umask 077
config="${1:?usage: backup-db.sh <config file>}"
# shellcheck source=/dev/null
. "$config"
: "${SHOP:?}" "${DB_NAME:?}" "${DB_CNF:?}" "${GPG_RECIPIENT:?}" "${DEST:?}"
if [[ "$DEST" == s3://* && "$(curl --help all 2> /dev/null)" != *--aws-sigv4* ]]; then
  echo "s3:// destinations need a curl with --aws-sigv4 (7.75 or newer); nothing was dumped" >&2; exit 3
fi
# --skip-add-drop-table: a restore streamed into the wrong database stops at CREATE TABLE instead of overwriting (DK-9).
# DUMP may name a wrapper (the restore test uses "docker exec -i <container> mariadb-dump"); left unquoted on purpose.
DUMP="${DUMP:-$(command -v mariadb-dump || command -v mysqldump)}"
work="${WORK_DIR:-$HOME/ops/$SHOP/tmp}"; mkdir -p "$work"
file="$work/$SHOP-$(date -u +%Y%m%dT%H%M%SZ).sql.gz.gpg"
trap 'rm -f "$file"' EXIT

$DUMP --defaults-extra-file="$DB_CNF" --single-transaction --quick --routines --triggers --hex-blob --no-tablespaces --skip-add-drop-table "$DB_NAME" \
  | gzip -9 \
  | gpg --batch --yes --trust-model always --recipient "$GPG_RECIPIENT" --encrypt --output "$file"

case "$DEST" in
  s3://*)  # S3-compatible bucket (Cloudflare R2, Backblaze B2): DEST=s3://<bucket>/<prefix>
    : "${S3_KEY_ID:?}" "${S3_SECRET:?}"
    curl -fsS --max-time 600 --aws-sigv4 "aws:amz:${S3_REGION:?}:s3" --user "${S3_KEY_ID}:${S3_SECRET}" \
      -T "$file" "${S3_ENDPOINT:?}/${DEST#s3://}/${file##*/}" ;;
  /*) mkdir -p "$DEST" && cp "$file" "$DEST/" ;;  # an absolute directory (synced elsewhere, or the restore test)
  *) echo "DEST must be s3://<bucket>/<prefix> or an absolute directory" >&2; exit 2 ;;
esac

if [ -n "${HEARTBEAT_URL:-}" ]; then curl -fsS --max-time 20 "$HEARTBEAT_URL" > /dev/null; fi
echo "backup ok: ${file##*/} -> $DEST"
