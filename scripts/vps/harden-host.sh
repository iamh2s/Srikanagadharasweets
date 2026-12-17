#!/usr/bin/env bash
# Host hardening for the shop VPS: docs/HOSTINGER_VPS_PLAN.md section 3 plus VP-L3 and VP-L4.
# Safe to run again: every step checks first and changes only what differs.
#
#   sudo ./harden-host.sh                     users, packages, firewall, fail2ban, updates, time, journald, sysctl.
#                                             SSH is NOT locked down yet.
#   (--yes needs --expect-fingerprint SHA256:...; it never skips the key check)
#   sudo ./harden-host.sh --lock-ssh          also write the sshd drop-ins (root and password login off). Do this only
#                                             after you logged in as sksadmin with your key from a SECOND session.
#   sudo ./harden-host.sh --dry-run           print what would change, change nothing
#   sudo ./harden-host.sh --check             test the finished host against the acceptance list (plan 3, item 10)
# Options: --admin-key FILE (default admin-keys.pub next to this script), --expect-fingerprint SHA256:..., --deploy-pubkey FILE, --yes
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
if [[ -f "${HERE}/lib/common.sh" ]]; then source "${HERE}/lib/common.sh"; else source /usr/local/lib/sks/common.sh; fi

MODE=apply LOCK_SSH=0 YES=0 ADMIN_KEY="${HERE}/admin-keys.pub" DEPLOY_KEY="" EXPECT_FP=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) MODE=check ;;
    --dry-run) DRY_RUN=1 ;;
    --lock-ssh) LOCK_SSH=1 ;;
    --yes) YES=1 ;;
    --admin-key) ADMIN_KEY="${2:?--admin-key needs a file}"; shift ;;
    --expect-fingerprint) EXPECT_FP="${2:?--expect-fingerprint needs SHA256:...}"; shift ;;
    --deploy-pubkey) DEPLOY_KEY="${2:?--deploy-pubkey needs a file}"; shift ;;
    *) die "unknown option: $1" ;;
  esac
  shift
done
export DRY_RUN="${DRY_RUN:-0}"
# VB2-L1: an unattended run (--yes) must pin the key: no prompt means the fingerprint has to be given.
if [[ "${MODE}" == apply && "${YES}" == 1 && -z "${EXPECT_FP}" ]]; then die "--yes requires --expect-fingerprint SHA256:... (the admin key is checked without a prompt)"; fi

# ---------------------------------------------------------------------------------------------------- check mode
fails=0
ok() { printf 'PASS  %s\n' "$*"; }
bad() { printf 'FAIL  %s\n' "$*"; fails=$((fails + 1)); }
expect() { local label="$1"; shift; if "$@" >/dev/null 2>&1; then ok "${label}"; else bad "${label}"; fi; }

sshd_value() { sshd -T -C "user=$1,host=localhost,addr=127.0.0.1" 2>/dev/null | awk -v k="$2" '$1 == k { $1 = ""; sub(/^ /, ""); print; exit }'; }

check_all() {
  need_root
  expect "user sksadmin exists" id sksadmin
  expect "sksadmin has a public key" test -s /home/sksadmin/.ssh/authorized_keys
  expect "root login is off in sshd" test "$(sshd_value sksadmin permitrootlogin)" = no
  expect "password login is off in sshd" test "$(sshd_value sksadmin passwordauthentication)" = no
  expect "sshd allows only sksadmin and deploy" test "$(sshd_value sksadmin allowusers)" = "sksadmin deploy"
  expect "deploy user is forced to the deploy entry" bash -c "[[ \"\$(sshd -T -C user=deploy,host=localhost,addr=127.0.0.1 | awk '\$1==\"forcecommand\"{print \$2}')\" == /usr/local/sbin/sks-deploy-entry ]]"
  expect "deploy user has no forwarding" bash -c "sshd -T -C user=deploy,host=localhost,addr=127.0.0.1 | grep -qx 'disableforwarding yes'"
  expect "sksadmin has no forwarding" bash -c "sshd -T -C user=sksadmin,host=localhost,addr=127.0.0.1 | grep -qx 'disableforwarding yes'"
  expect "ufw is active, default deny incoming" bash -c "ufw status verbose | grep -q 'Status: active' && ufw status verbose | grep -q 'deny (incoming)'"
  expect "ufw limits SSH (22)" bash -c "ufw status | grep -E '^22/tcp +LIMIT'"
  expect "ufw has no other allow rule" bash -c "! ufw status | grep -E 'ALLOW' | grep -vE '^22/tcp'"
  expect "fail2ban sshd jail runs" bash -c "fail2ban-client status sshd"
  expect "unattended upgrades enabled" bash -c "grep -q 'APT::Periodic::Unattended-Upgrade \"1\"' /etc/apt/apt.conf.d/20auto-upgrades"
  expect "update origins have no -updates pocket" bash -c "! apt-config dump | grep -E 'Unattended-Upgrade::Allowed-Origins' | grep -q -- '-updates'"
  expect "reboot window is 22:00 UTC" bash -c "apt-config dump | grep -q 'Unattended-Upgrade::Automatic-Reboot-Time \"22:00\"'"
  expect "clock is synchronised" bash -c "[[ \"\$(timedatectl show -p NTPSynchronized --value)\" == yes ]]"
  expect "time zone is UTC" bash -c "[[ \"\$(timedatectl show -p Timezone --value)\" == UTC ]]"
  expect "journald keeps logs on disk, limited" bash -c "grep -q 'SystemMaxUse=500M' /etc/systemd/journald.conf.d/sks.conf"
  expect "dmesg is restricted" bash -c "[[ \"\$(sysctl -n kernel.dmesg_restrict)\" == 1 ]]"
  expect "no global hidepid on /proc" bash -c "! grep -E ' /proc .*hidepid=' /proc/mounts"
  # Only SSH may listen on a public address; everything else must be loopback.
  expect "only SSH listens publicly" bash -c "! ss -Hltn | awk '{print \$4}' | grep -vE '^(127\\.|\\[::1\\]|::1)' | grep -vE ':22\$'"
  expect "no docker, no mail server, no compiler" bash -c "! dpkg -l docker.io postfix exim4 gcc 2>/dev/null | grep -q '^ii'"
  expect "postgresql listens on localhost only" bash -c "! ss -Hltn | grep ':5432' | awk '{print \$4}' | grep -vE '^(127\\.|\\[::1\\])'"
  if ((fails)); then printf '\n%d check(s) failed.\n' "${fails}"; return 1; fi
  printf '\nAll checks passed.\n'
}

if [[ "${MODE}" == check ]]; then check_all; exit $?; fi

# ---------------------------------------------------------------------------------------------------- apply mode
need_root
# shellcheck disable=SC1091
. /etc/os-release
[[ "${ID:-}" == ubuntu && "${VERSION_ID:-}" == "24.04" ]] || die "this script is written for Ubuntu 24.04 (found ${PRETTY_NAME:-unknown})"

[[ -f "${ADMIN_KEY}" ]] || die "admin public key file not found: ${ADMIN_KEY}"
grep -qE '^ssh-(ed25519|rsa) ' "${ADMIN_KEY}" || die "${ADMIN_KEY} does not look like a public key"
if grep -qE 'PRIVATE KEY' "${ADMIN_KEY}"; then die "${ADMIN_KEY} contains a PRIVATE key. Stop."; fi

# VB-M1: show which key is about to get root-equivalent access, and make a person confirm it is theirs.
fp="$(ssh-keygen -l -f "${ADMIN_KEY}" 2>/dev/null | awk '{ print $2 }')"
[[ "${fp}" =~ ^SHA256:[A-Za-z0-9+/]{43}$ ]] || die "could not read a fingerprint from ${ADMIN_KEY}"
log "Admin key to install: ${fp}  ($(awk '{ print $NF }' "${ADMIN_KEY}"))"
if [[ -n "${EXPECT_FP}" ]]; then
  [[ "${fp}" == "${EXPECT_FP}" ]] || die "fingerprint mismatch: expected ${EXPECT_FP}"
elif [[ "${YES}" != 1 && "${DRY_RUN}" != 1 ]]; then
  read -r -p "Compare this with the fingerprint printed on the owner's own computer. Same? Type yes: " answer
  [[ "${answer}" == yes ]] || die "not confirmed; nothing was changed"
fi

log "1/9 packages"
export DEBIAN_FRONTEND=noninteractive
run apt-get update -q
run apt-get install -y -q --no-install-recommends ufw fail2ban unattended-upgrades ca-certificates curl age rclone \
  nftables openssl postgresql jq

log "2/9 users and keys"
if ! id sksadmin >/dev/null 2>&1; then
  run adduser --disabled-password --gecos "SKS operator" sksadmin
fi
run usermod -aG sudo sksadmin
# The account has no password, so sudo cannot ask for one. Access is the key; the key file is the only door.
printf 'sksadmin ALL=(ALL) NOPASSWD:ALL\n' | install_text /etc/sudoers.d/90-sksadmin 0440 root:root && {
  [[ "${DRY_RUN}" == 1 ]] || visudo -cf /etc/sudoers.d/90-sksadmin >/dev/null || { rm -f /etc/sudoers.d/90-sksadmin; die "sudoers file did not validate and was removed"; }
}
run install -d -m 0700 -o sksadmin -g sksadmin /home/sksadmin/.ssh
install_text /home/sksadmin/.ssh/authorized_keys 0600 sksadmin:sksadmin <"${ADMIN_KEY}" || true

# deploy: a login with one job (the forced command in 90-sks-deploy.conf). No sudo group; one exact sudoers line (VP-H1).
ensure_system_user deploy /var/lib/sks-deploy
run usermod --shell /bin/bash deploy
run install -d -m 0750 -o deploy -g deploy /var/lib/sks-deploy
run install -d -m 0700 -o deploy -g deploy /var/lib/sks-deploy/.ssh
run install -d -m 0700 -o deploy -g deploy /var/spool/sks-deploy
printf 'deploy ALL=(root) NOPASSWD: /usr/local/sbin/sks-deploy-root\nDefaults!/usr/local/sbin/sks-deploy-root !setenv, env_reset\n' \
  | install_text /etc/sudoers.d/91-sks-deploy 0440 root:root && {
  [[ "${DRY_RUN}" == 1 ]] || visudo -cf /etc/sudoers.d/91-sks-deploy >/dev/null || { rm -f /etc/sudoers.d/91-sks-deploy; die "deploy sudoers file did not validate and was removed"; }
}
if [[ -n "${DEPLOY_KEY}" ]]; then
  [[ -f "${DEPLOY_KEY}" ]] || die "deploy public key file not found: ${DEPLOY_KEY}"
  grep -qE '^ssh-ed25519 ' "${DEPLOY_KEY}" || die "the deploy key must be an ssh-ed25519 public key"
  if grep -qE 'PRIVATE KEY' "${DEPLOY_KEY}"; then die "${DEPLOY_KEY} contains a PRIVATE key. Stop."; fi
  # "restrict" turns off forwarding, agent, X11 and terminals for this key. The forced command comes from sshd.
  { printf 'restrict '; head -n1 "${DEPLOY_KEY}"; } | install_text /var/lib/sks-deploy/.ssh/authorized_keys 0600 deploy:deploy || true
fi
# Unprivileged workers used by the deploy path (no login, no password).
ensure_system_user sks-unpack /var/lib/sks-unpack
ensure_system_user sks-migrate /var/lib/sks-migrate
ensure_system_user cloudflared /var/lib/cloudflared
run install -d -m 0700 -o sks-unpack -g sks-unpack /var/lib/sks-unpack
run install -d -m 0700 -o sks-migrate -g sks-migrate /var/lib/sks-migrate
run install -d -m 0755 -o root -g root "${SKS_ETC}"
run install -d -m 0755 -o root -g root /srv/sks /var/lib/sks
run install -d -m 0700 -o root -g root /var/backups/sks /var/backups/sks-predeploy

log "3/9 firewall (ufw): deny in, allow out, SSH rate-limited"
run ufw default deny incoming
run ufw default allow outgoing
run ufw limit 22/tcp
run ufw --force enable

log "4/9 fail2ban"
install_text /etc/fail2ban/jail.d/sks.local 0644 root:root <<'EOF' && run systemctl restart fail2ban || true
[sshd]
enabled = true
backend = systemd
maxretry = 4
findtime = 10m
bantime = 1h
bantime.increment = true
EOF
run systemctl enable --now fail2ban

log "5/9 unattended upgrades: security pocket only, reboot window 22:00 UTC (03:30 IST)"
# Ubuntu's own 50unattended-upgrades already allows only the release, -security and ESM pockets; "-updates" stays off.
install_text /etc/apt/apt.conf.d/20auto-upgrades 0644 root:root <<'EOF' || true
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
install_text /etc/apt/apt.conf.d/52sks-unattended 0644 root:root <<'EOF' || true
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "22:00";
Unattended-Upgrade::Remove-Unused-Dependencies "true";
EOF

log "6/9 time"
run timedatectl set-timezone UTC
run timedatectl set-ntp true

log "7/9 journald and sysctl"
run install -d -m 0755 /etc/systemd/journald.conf.d /var/log/journal
if install_text /etc/systemd/journald.conf.d/sks.conf 0644 root:root <<'EOF'
[Journal]
Storage=persistent
SystemMaxUse=500M
MaxRetentionSec=30day
EOF
then run systemctl restart systemd-journald; fi
if install_text /etc/sysctl.d/60-sks.conf 0644 root:root <<'EOF'
kernel.dmesg_restrict = 1
EOF
then run sysctl -q -p /etc/sysctl.d/60-sks.conf; fi

log "8/9 sshd drop-in for the deploy user (written now; harmless until the deploy key exists)"
run install -d -m 0755 /etc/ssh/sshd_config.d
install_text /etc/ssh/sshd_config.d/90-sks-deploy.conf 0644 root:root <<'EOF' || true
# The Match block sits alone in the last-sorting file so it cannot capture later lines (VP-L3).
Match User deploy
    ForceCommand /usr/local/sbin/sks-deploy-entry
    PermitTTY no
    DisableForwarding yes
EOF

log "9/9 sshd lock-down"
if [[ "${LOCK_SSH}" == 1 ]]; then
  [[ -s /home/sksadmin/.ssh/authorized_keys ]] || die "sksadmin has no key; refusing to lock SSH"
  ssh-keygen -l -f /home/sksadmin/.ssh/authorized_keys >/dev/null || die "sksadmin's key file does not parse; refusing to lock SSH"
  if [[ "${YES}" != 1 ]]; then
    read -r -p 'Did you log in as sksadmin with your key from a SECOND session and run sudo there? Type yes: ' answer
    [[ "${answer}" == yes ]] || die "not confirmed; SSH left as it was"
  fi
  # Named so it sorts before the cloud image's own file: the first value wins in sshd.
  conf=/etc/ssh/sshd_config.d/10-sks.conf
  backup=""
  [[ -f "${conf}" ]] && backup="$(mktemp)" && cp -p "${conf}" "${backup}"
  install_text "${conf}" 0644 root:root <<'EOF' || true
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthenticationMethods publickey
AllowUsers sksadmin deploy
MaxAuthTries 3
LoginGraceTime 20
X11Forwarding no
AllowAgentForwarding no
DisableForwarding yes
ClientAliveInterval 300
ClientAliveCountMax 2
EOF
  if [[ "${DRY_RUN}" != 1 ]]; then
    if sshd -t; then
      systemctl reload ssh
      log "sshd reloaded. Keep this session open and test a NEW login before closing it."
    else
      if [[ -n "${backup}" ]]; then cp -p "${backup}" "${conf}"; else rm -f "${conf}"; fi
      die "sshd -t failed; the old SSH settings were put back"
    fi
    [[ -z "${backup}" ]] || rm -f "${backup}"
  fi
else
  log "SSH lock-down skipped. After a second-session login works, run again with --lock-ssh."
fi

log "done. Run '$0 --check' for the acceptance list."
