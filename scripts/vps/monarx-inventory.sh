#!/usr/bin/env bash
# READ-ONLY inventory of the Monarx malware scanner on the box (docs/HOSTINGER_VPS_PLAN.md section 3.1).
# Changes nothing, installs nothing, downloads nothing. Prints names, versions, states and numbers. Configuration lines are
# printed only for keys about quarantine, deletion, exclusions, scope or mode, and any line that looks like a key, token,
# secret, password, licence, credential, certificate, signature, client id, private data, bearer or cookie is left out,
# because the output goes into a chat. Run it once as sksadmin with sudo, with the owner present, and send the output to
# the master agent. It takes about a minute.
#   sudo ./monarx-inventory.sh
set -uo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
hide='key|token|secret|pass|auth|licen|cred|cert|sign|client|private|bearer|cookie'
section() { printf '\n== %s ==\n' "$1"; }
configs=(/etc/monarx* /opt/monarx* /var/lib/monarx*)

section "packages"
dpkg -l 2>/dev/null | awk 'tolower($2) ~ /monarx/ { print $1, $2, $3 }'
section "units (name, state)"
systemctl list-units --all --no-legend 2>/dev/null | awk 'tolower($1) ~ /monarx/ { print $1, $3, $4 }'
section "run-as user, memory (KiB), CPU percent, started"
ps -eo user:20,pid,rss,pcpu,lstart,comm 2>/dev/null | awk 'NR == 1 || tolower($0) ~ /monarx/' | grep -v 'awk'

section "three snapshots over 60 seconds: memory, and outbound remote address:port (periodic polls need more than one look)"
for pass in 1 2 3; do
  printf -- '-- snapshot %s\n' "${pass}"
  ps -eo rss,comm 2>/dev/null | awk 'tolower($2) ~ /monarx/ { s += $1 } END { print "total RSS KiB:", s + 0 }'
  ss -tnp 2>/dev/null | awk 'tolower($0) ~ /monarx/ { print $1, $5 }'
  ((pass < 3)) && sleep 30
done
section "listening sockets owned by it"
ss -tlnp 2>/dev/null | awk 'tolower($0) ~ /monarx/'

section "request-path hooks (any one of these fails condition 3 outright)"
printf -- '-- web-server and PHP packages\n'
dpkg -l 2>/dev/null | awk '$2 ~ /^(apache2|nginx|litespeed|lsws|php)/ { print $1, $2, $3 }'
printf -- '-- enabled module and conf directories, files that mention monarx\n'
grep -rli monarx /etc/apache2/mods-enabled /etc/nginx/modules-enabled /etc/php 2>/dev/null
printf -- '-- kernel modules that mention monarx (a module would be a major finding)\n'
lsmod 2>/dev/null | grep -i monarx
printf -- '-- LiteSpeed installed outside the package manager\n'
ls -d /usr/local/lsws 2>/dev/null
printf -- '-- /etc/ld.so.preload (should be absent or empty)\n'
cat /etc/ld.so.preload 2>/dev/null
printf -- '-- environment variable NAMES set on shop units (LD_PRELOAD must not appear)\n'
systemctl show 'sks@*.service' -p Environment 2>/dev/null | tr ' ' '\n' | sed -E 's/^Environment=//; s/=.*//' | grep -E '^[A-Z_]+$' | sort -u

section "update source (apt entries that mention it; no keys)"
grep -rih monarx /etc/apt/sources.list /etc/apt/sources.list.d 2>/dev/null | sed -E "s/(signed-by=)[^] ]+/\1[path]/"
section "files and directories it owns (names only)"
ls -ld /etc/monarx* /opt/monarx* /var/lib/monarx* /var/log/monarx* 2>/dev/null
section "configured server host NAMES (names only, no paths or values)"
# The authority part only: it stops at a slash, query, fragment, space or quote. Anything with a user or password (an at sign)
# is skipped and a port is dropped.
monarx_hosts() { grep -ohE "https?://[^/?#[:space:]\"']+" | grep -v '@' | sed -E 's#^https?://##; s#:[0-9]*$##'; }
for f in "${configs[@]}"; do
  [[ -d "${f}" ]] && { grep -rh '' "${f}" 2>/dev/null; continue; }
  [[ -f "${f}" ]] && cat "${f}" 2>/dev/null
done | monarx_hosts | sort -u

section "effective scan scope and settings: lines about scope, paths, exclusions, quarantine, deletion or mode"
for f in /etc/monarx*/* /etc/monarx*; do
  [[ -f "${f}" ]] || continue
  printf -- '-- %s\n' "${f}"
  grep -iE 'quarant|delete|remov|exclu|ignore|mode|scan|watch|path|dir|include' "${f}" 2>/dev/null | grep -viE "${hide}" | cut -c1-200
done
section "which sensitive paths does its configuration mention (a mention may be an exclusion or an inclusion: read the lines above)"
for p in /etc/sks /var/lib/sks /var/backups/sks /var/backups/sks-predeploy /run /home /srv/sks; do
  printf '%s: ' "${p}"
  if grep -rqF "${p}" /etc/monarx* 2>/dev/null; then echo "mentioned"; else echo "not mentioned"; fi
done
section "secret-looking file NAMES under /home (names only; inside its scan scope these would be read)"
find /home -maxdepth 4 \( -name 'id_*' -o -name '*.pem' -o -name '*.key' -o -name '.env*' -o -name '*.age' -o -name 'authorized_keys' \) 2>/dev/null
section "plaintext pre-deploy dump directory (customer data; must be outside its scope)"
ls -ld /var/backups/sks-predeploy 2>/dev/null
section "systemd sandbox of its main unit"
for u in $(systemctl list-units --all --no-legend 2>/dev/null | awk 'tolower($1) ~ /monarx/ && $1 ~ /\.service$/ { print $1 }'); do
  printf -- '-- %s\n' "${u}"
  systemctl show "${u}" -p User -p MemoryMax -p CPUQuota -p NoNewPrivileges -p ProtectSystem -p ReadWritePaths 2>/dev/null
done
section "done"
