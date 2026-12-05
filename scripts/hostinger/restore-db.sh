#!/usr/bin/env bash
# Decrypt a backup made by backup-db.sh and load it into a NEW database. It refuses to overwrite an
# existing one. Run it on the operator machine, which holds the private key. For drills, the target
# must be a throwaway, isolated server.
# Usage: restore-db.sh <backup .sql.gz.gpg> <new database name>
#        restore-db.sh <backup .sql.gz.gpg> -    prints the SQL to stdout, e.g. | ssh <host> mariadb <db>
# DEFINER clauses are removed so the importing user owns triggers and routines: Hostinger database
# users cannot create objects on behalf of another user.
# Env:   CLIENT_CNF  defaults-extra-file with the target server login (required)
#        CLIENT      client command (default: mariadb or mysql on PATH; the test uses "docker exec -i <container> mariadb")
set -euo pipefail
file="${1:?usage: restore-db.sh <backup .sql.gz.gpg> <new database name>}"
target="${2:?new database name}"
sql() { gpg --batch --decrypt "$file" | gzip -dc | sed -E '/^(\/\*!|CREATE)/s/DEFINER=`[^`]*`@`[^`]*`//'; }
if [ "$target" = - ]; then sql; exit; fi
[[ "$target" =~ ^[A-Za-z0-9_]+$ ]] || { echo "database name: letters, digits and _ only" >&2; exit 2; }
: "${CLIENT_CNF:?set CLIENT_CNF to a defaults-extra-file for the target server}"
CLIENT="${CLIENT:-$(command -v mariadb || command -v mysql)}"

$CLIENT --defaults-extra-file="$CLIENT_CNF" -e "CREATE DATABASE \`$target\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
sql | $CLIENT --defaults-extra-file="$CLIENT_CNF" --default-character-set=utf8mb4 "$target"
echo "restored ${file##*/} into $target"
