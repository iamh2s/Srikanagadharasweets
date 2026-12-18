#!/usr/bin/env bash
# READ-ONLY inventory of the Monarx malware scanner on the box (docs/HOSTINGER_VPS_PLAN.md, Monarx subsection).
# Changes nothing, installs nothing, downloads nothing. Prints names, versions, states and numbers; configuration lines are
# printed only for keys about quarantine, deletion, exclusions or mode, with any line that looks like a key, token or password
# left out. Run it once as sksadmin with sudo, with the owner present, and send the output to the master agent.
#   sudo ./monarx-inventory.sh
set -uo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
hide='key|token|secret|pass|auth'
section() { printf '\n== %s ==\n' "$1"; }

section "packages"
dpkg -l 2>/dev/null | awk 'tolower($2) ~ /monarx/ { print $1, $2, $3 }'
section "units (name, state)"
systemctl list-units --all --no-legend 2>/dev/null | awk 'tolower($1) ~ /monarx/ { print $1, $3, $4 }'
section "run-as user, memory (KiB), CPU percent, started"
ps -eo user:20,pid,rss,pcpu,lstart,comm 2>/dev/null | awk 'NR == 1 || tolower($0) ~ /monarx/' | grep -v 'awk'
section "memory twice, 20 seconds apart (steady use)"
for pass in 1 2; do ps -eo rss,comm 2>/dev/null | awk 'tolower($2) ~ /monarx/ { s += $1 } END { print "total RSS KiB:", s + 0 }'; ((pass == 1)) && sleep 20; done
section "outbound connections (remote address and port only)"
ss -tnp 2>/dev/null | awk 'tolower($0) ~ /monarx/ { print $1, $5 }'
section "update source (apt entries that mention it; no keys)"
grep -rih monarx /etc/apt/sources.list /etc/apt/sources.list.d 2>/dev/null | sed -E "s/(signed-by=)[^] ]+/\1[path]/"
section "files and directories it owns (names only)"
ls -ld /etc/monarx* /opt/monarx* /var/lib/monarx* /var/log/monarx* 2>/dev/null
section "settings about quarantine, deletion, exclusions or mode (values of other keys are not shown)"
for f in /etc/monarx*/* /etc/monarx*; do
  [[ -f "${f}" ]] || continue
  printf -- '-- %s\n' "${f}"
  grep -iE 'quarant|delete|remov|exclu|ignore|mode|scan|watch|path' "${f}" 2>/dev/null | grep -viE "${hide}" | cut -c1-200
done
section "systemd sandbox of its main unit"
for u in $(systemctl list-units --all --no-legend 2>/dev/null | awk 'tolower($1) ~ /monarx/ && $1 ~ /\.service$/ { print $1 }'); do
  printf -- '-- %s\n' "${u}"
  systemctl show "${u}" -p User -p MemoryMax -p CPUQuota -p NoNewPrivileges -p ProtectSystem -p ReadWritePaths 2>/dev/null
done
section "done"
