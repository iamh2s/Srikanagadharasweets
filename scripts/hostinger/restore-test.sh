#!/usr/bin/env bash
# End-to-end test of backup-db.sh and restore-db.sh on throwaway, fictional data. Never uses real
# backups. Needs Docker, bash, gpg, gzip and openssl.
# Usage: restore-test.sh   (MARIADB_IMAGE overrides the server image, default mariadb:10.11; set it to
#                           Hostinger's version once known)
set -euo pipefail
export MSYS_NO_PATHCONV=1  # Git Bash on Windows: pass container paths to docker unchanged
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"; box="sks-restore-test-$$"; failures=0
export GNUPGHOME="$work/gnupg"; (umask 077 && mkdir "$GNUPGHOME")
cleanup() { gpgconf --kill gpg-agent 2>/dev/null || true; docker rm -f "$box" > /dev/null 2>&1 || true; rm -rf "$work"; }
trap cleanup EXIT
ok()  { printf 'PASS  %s\n' "$1"; }
bad() { printf 'FAIL  %s\n' "$1"; failures=$((failures + 1)); }

pw="$(openssl rand -hex 16)"
docker run -d --name "$box" -e MARIADB_ROOT_PASSWORD="$pw" --tmpfs /var/lib/mysql \
  --health-cmd 'healthcheck.sh --connect --innodb_initialized' --health-interval 2s "${MARIADB_IMAGE:-mariadb:10.11}" > /dev/null
for _ in $(seq 1 60); do [ "$(docker inspect -f '{{.State.Health.Status}}' "$box")" = healthy ] && break; sleep 2; done
docker exec "$box" sh -c "printf '[client]\nuser=root\npassword=%s\n' '$pw' > /tmp/root.cnf && chmod 600 /tmp/root.cnf"
sql() { docker exec -i "$box" mariadb --defaults-extra-file=/tmp/root.cnf --default-character-set=utf8mb4 "$@"; }

sql <<'SQL'
CREATE DATABASE shop_src CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE shop_src;
CREATE TABLE product (id INT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(120) NOT NULL, price_paise INT NOT NULL,
  sku VARCHAR(40) COLLATE utf8mb4_bin NOT NULL UNIQUE, photo VARBINARY(16));
CREATE TABLE audit (id INT PRIMARY KEY AUTO_INCREMENT, product_id INT NOT NULL, note VARCHAR(60) NOT NULL);
CREATE TRIGGER product_audit AFTER INSERT ON product FOR EACH ROW INSERT INTO audit (product_id, note) VALUES (NEW.id, 'created');
INSERT INTO product (name, price_paise, sku, photo) VALUES
  ('Fixture ladoo கனகதாரா', 18000, 'KS-1-250g', UNHEX('00FF10')),
  ('Fixture mysore pak 🍬', 35000, 'ks-1-250g', NULL);
SQL

gpg --batch --quiet --passphrase '' --quick-gen-key 'SKS restore test <restore-test@example.invalid>' default default never
fingerprint=$(gpg --batch --list-keys --with-colons | awk -F: '/^fpr/ {print $10; exit}')
cat > "$work/backup.env" <<EOF
SHOP=restoretest
DB_NAME=shop_src
DB_CNF=/tmp/root.cnf
GPG_RECIPIENT=$fingerprint
DEST=$work/offsite
WORK_DIR=$work/tmp
DUMP="docker exec -i $box mariadb-dump"
EOF

bash "$here/backup-db.sh" "$work/backup.env"
backup=$(ls "$work"/offsite/*.sql.gz.gpg)
if grep -aq 'CREATE TABLE' "$backup"; then bad "backup file contains plain SQL"; else ok "backup file is not plain text"; fi
if gpg --batch --list-packets "$backup" 2>/dev/null | grep -q 'pubkey enc packet'; then ok "backup is encrypted to the public key"; else bad "backup is not public-key encrypted"; fi
if [ -z "$(ls -A "$work/tmp")" ]; then ok "no unencrypted or temporary file left behind"; else bad "work directory not cleaned"; fi

CLIENT="docker exec -i $box mariadb" CLIENT_CNF=/tmp/root.cnf bash "$here/restore-db.sh" "$backup" shop_restored
for table in product audit; do
  a=$(sql -N -e "CHECKSUM TABLE shop_src.$table" | awk '{print $2}')
  b=$(sql -N -e "CHECKSUM TABLE shop_restored.$table" | awk '{print $2}')
  if [ -n "$a" ] && [ "$a" = "$b" ]; then ok "$table identical after restore ($a)"; else bad "$table differs: $a vs $b"; fi
done
triggers=$(sql -N -e "SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = 'shop_restored'")
if [ "$triggers" = 1 ]; then ok "trigger restored"; else bad "trigger missing after restore ($triggers)"; fi
name=$(sql -N -e "SELECT name FROM shop_restored.product WHERE sku = 'KS-1-250g'")
if [ "$name" = 'Fixture ladoo கனகதாரா' ]; then ok "utf8mb4 text and case-sensitive keys survive"; else bad "text or key changed: '$name'"; fi
# Hostinger case: a non-SUPER database user fed over a stream (restore-db.sh <file> - | ssh ... mariadb <db>).
rpw="$(openssl rand -hex 16)"
sql -e "CREATE DATABASE shop_streamed CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
  CREATE USER restorer@'%' IDENTIFIED BY '$rpw'; GRANT ALL ON shop_streamed.* TO restorer@'%'"
bash "$here/restore-db.sh" "$backup" - | docker exec -i -e MYSQL_PWD="$rpw" "$box" mariadb -urestorer --default-character-set=utf8mb4 shop_streamed
a=$(sql -N -e "CHECKSUM TABLE shop_src.product" | awk '{print $2}'); b=$(sql -N -e "CHECKSUM TABLE shop_streamed.product" | awk '{print $2}')
triggers=$(sql -N -e "SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = 'shop_streamed' AND DEFINER LIKE 'restorer@%'")
if [ -n "$a" ] && [ "$a" = "$b" ] && [ "$triggers" = 1 ]; then ok "streamed restore as a non-SUPER user; it owns the trigger"; else bad "streamed restore: checksum $a vs $b, triggers $triggers"; fi
emoji=$(sql -N -e "SELECT name FROM shop_streamed.product WHERE sku = 'ks-1-250g'")
if [ "$emoji" = 'Fixture mysore pak 🍬' ]; then ok "4-byte characters survive"; else bad "4-byte text changed: '$emoji'"; fi

# DK-9: the dump has no DROP TABLE, so a stream sent to a database that already has tables stops and changes nothing.
sql -e "INSERT INTO shop_streamed.product (name, price_paise, sku) VALUES ('Fixture newer row', 1, 'KS-NEWER')"
before=$(sql -N -e "CHECKSUM TABLE shop_streamed.product" | awk '{print $2}')
if bash "$here/restore-db.sh" "$backup" - | docker exec -i -e MYSQL_PWD="$rpw" "$box" mariadb -urestorer --default-character-set=utf8mb4 shop_streamed 2> /dev/null; then
  bad "streamed restore into a database with tables did not stop"
elif [ "$(sql -N -e "CHECKSUM TABLE shop_streamed.product" | awk '{print $2}')" = "$before" ]; then
  ok "streamed restore into a database with tables stops and changes nothing"
else
  bad "streamed restore into a database with tables changed it"
fi

if CLIENT="docker exec -i $box mariadb" CLIENT_CNF=/tmp/root.cnf bash "$here/restore-db.sh" "$backup" shop_restored 2> /dev/null; then
  bad "restore overwrote an existing database"
else
  ok "restore refuses to overwrite an existing database"
fi

echo "$failures check(s) failed"
[ "$failures" -eq 0 ]
