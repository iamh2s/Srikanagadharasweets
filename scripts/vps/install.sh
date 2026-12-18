#!/usr/bin/env bash
# Copies the scripts, units and firewall rules from this folder onto the box. Safe to run again.
#   sudo ./install.sh [--dry-run]
# It does not start shops, does not touch secrets, and does not change SSH (that is harden-host.sh --lock-ssh).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "${HERE}/lib/common.sh"
[[ "${1:-}" == "--dry-run" ]] && export DRY_RUN=1
export DRY_RUN="${DRY_RUN:-0}"
need_root

run install -d -m 0755 -o root -g root "${SKS_LIB}" /usr/local/sbin "${SKS_ETC}"
run install -m 0644 -o root -g root "${HERE}/lib/common.sh" "${SKS_LIB}/common.sh"
run install -m 0644 -o root -g root "${HERE}/sks-verify-release.mjs" "${SKS_LIB}/sks-verify-release.mjs"
run install -m 0644 -o root -g root "${HERE}/env.manifest" "${SKS_ETC}/env.manifest"
for f in sks-new-shop sks-set-env sks-gate sks-db-init sks-db-shop sks-deploy-entry sks-deploy-root sks-backup sks-restore sks-hostcheck sks-task; do
  run install -m 0755 -o root -g root "${HERE}/${f}" "/usr/local/sbin/${f}"
done
run install -m 0755 -o root -g root "${HERE}/harden-host.sh" /usr/local/sbin/sks-harden-host
run install -d -m 0755 /usr/local/share/sks
run install -m 0644 "${HERE}/admin-keys.pub" /usr/local/share/sks/admin-keys.pub
for u in 'sks@.service' sks-cloudflared.service 'sks-backup@.service' 'sks-backup@.timer' sks-hostcheck.service sks-hostcheck.timer \
         sks-predeploy-clean.service sks-predeploy-clean.timer 'sks-reconcile@.service' 'sks-reconcile@.timer'; do
  run install -m 0644 -o root -g root "${HERE}/systemd/${u}" "/etc/systemd/system/${u}"
done
[[ -f "${SKS_ETC}/deploy.conf" ]] || run install -m 0644 -o root -g root "${HERE}/deploy.conf.example" "${SKS_ETC}/deploy.conf"

# Firewall rules: validated before they are loaded, and the include line is added once.
if [[ "${DRY_RUN}" != 1 ]]; then
  install -d -m 0755 /etc/nftables.d
  install -m 0644 "${HERE}/nftables/sks.nft" /etc/nftables.d/sks.nft
  nft -c -f /etc/nftables.d/sks.nft || die "the nftables rules did not validate; nothing was loaded"
  grep -qF 'include "/etc/nftables.d/sks.nft"' /etc/nftables.conf || printf 'include "/etc/nftables.d/sks.nft"\n' >>/etc/nftables.conf
  systemctl enable --now nftables
  # Reload only our own table so the rest of the rule set (if any) stays.
  nft delete table inet sks 2>/dev/null || true
  nft -f /etc/nftables.d/sks.nft
fi
run systemctl daemon-reload
run systemctl enable --now sks-hostcheck.timer sks-predeploy-clean.timer
log "installed. Next: sks-db-init, then sks-new-shop <shop> <port>."
