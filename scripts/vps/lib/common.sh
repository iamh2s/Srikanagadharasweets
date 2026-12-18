#!/usr/bin/env bash
# Shared helpers for the VPS scripts. Installed to /usr/local/lib/sks/common.sh and sourced, never run on its own.
# shellcheck shell=bash

# VB-L1: fixed paths. Root-run scripts must not take a path from the environment. (The self-test assigns SKS_ETC after sourcing.)
SKS_ETC=/etc/sks
SKS_NODE=/opt/node/bin/node
SKS_LIB=/usr/local/lib/sks

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }
need_root() { [[ ${EUID} -eq 0 ]] || die "run as root (use sudo)"; }

# Shop names: a short lowercase word. No dashes, so a name is safe in a unit name, a user name and a database name.
valid_shop() { [[ "${1:-}" =~ ^[a-z][a-z0-9]{1,23}$ ]]; }
valid_sha() { [[ "${1:-}" =~ ^[0-9a-f]{40}$ ]]; }
# A shop is real only if root listed it (sks-new-shop does that). This is the "fixed list" the deploy path checks.
shop_listed() { valid_shop "${1:-}" && [[ -f "${SKS_ETC}/shops.list" ]] && grep -Fxq -- "$1" "${SKS_ETC}/shops.list"; }
shop_port() { awk -v s="$1" '$1 == s { print $2 }' "${SKS_ETC}/ports.list" 2>/dev/null; }

# join_key_lines <key>  (sshd -T output on stdin)
# Prints the value of <key> with every matching line joined by a space. sshd -T prints list keys such as allowusers one name per
# line, so reading only the first line (the old behaviour) saw one name and could never match the full list.
join_key_lines() {
  awk -v k="$1" '$1 == k { $1 = ""; sub(/^ /, ""); v = (v == "" ? $0 : v " " $0) } END { if (v != "") print v }'
}

# DRY_RUN=1 prints the command instead of running it.
run() {
  if [[ "${DRY_RUN:-0}" == 1 ]]; then log "dry-run: $*"; else "$@"; fi
}

# install_text <path> <mode> <owner:group>   (content on stdin)
# Writes the file only when the content differs, so a re-run changes nothing. Returns 0 when it changed something.
install_text() {
  local path="$1" mode="$2" owner="$3" tmp tmpl="$1.XXXXXX.tmp"
  # A dry run creates nothing, so the target's directory may not exist yet (a fresh box): compare from /tmp instead.
  if [[ "${DRY_RUN:-0}" == 1 ]]; then tmpl="${TMPDIR:-/tmp}/sks-dry.XXXXXX"; fi
  tmp="$(mktemp "${tmpl}")" || die "cannot create a temporary file for ${path}"
  cat >"${tmp}"
  if [[ -f "${path}" ]] && cmp -s "${tmp}" "${path}" \
     && [[ "$(stat -c '%a %U:%G' "${path}")" == "${mode#0} ${owner}" ]]; then
    rm -f "${tmp}"
    return 1
  fi
  if [[ "${DRY_RUN:-0}" == 1 ]]; then
    log "dry-run: would write ${path}"
    rm -f "${tmp}"
    return 0
  fi
  chown "${owner}" "${tmp}"
  chmod "${mode}" "${tmp}"
  mv -f "${tmp}" "${path}"
  log "wrote ${path}"
  return 0
}

# ensure_system_user <name> <home> [uid]  (no login shell, no password)
ensure_system_user() {
  local name="$1" home="$2" uid="${3:-}"
  if id -u "${name}" >/dev/null 2>&1; then return 0; fi
  local args=(--system --user-group --home-dir "${home}" --no-create-home --shell /usr/sbin/nologin)
  [[ -n "${uid}" ]] && args+=(--uid "${uid}")
  run useradd "${args[@]}" "${name}"
}

# Reads one hidden line from the terminal into the named variable. Never echoes, never logs.
read_hidden() {
  local __var="$1" __prompt="$2" __value
  [[ -t 0 ]] || die "a terminal is needed to type a hidden value"
  IFS= read -r -s -p "${__prompt}" __value
  printf '\n' >&2
  printf -v "${__var}" '%s' "${__value}"
}

# run_ledger <shop> <relative js file> [args...]
# Runs one of the shop's erasure-ledger commands (export or load) in its own sandboxed transient unit as the shop's user
# (VP-L10). The env file is root-only, so REDIS_URL is handed over as a systemd credential: it is written to a 0600 file under
# /run just before and removed right after, never put on a command line. Standard input and output pass straight through.
run_ledger() {
  local shop="$1" script="$2"; shift 2
  [[ "${script}" =~ ^server/dist/server/[A-Za-z0-9_./-]+\.js$ && "${script}" != *..* ]] || die "bad ledger command path: ${script}"
  [[ -e "/srv/sks/${shop}/current/${script}" ]] || die "${script} is not in the current release of ${shop} (Backend item B-8)"
  local url dir cred
  url="$(sed -n 's/^REDIS_URL=//p' "${SKS_ETC}/${shop}/env" | head -n1)"
  [[ -n "${url}" ]] || die "REDIS_URL is not set for ${shop}"
  dir="$(mktemp -d /run/sks-ledger.XXXXXX)"
  cred="${dir}/redis_url"
  (umask 077; printf '%s' "${url}" >"${cred}")
  local status=0
  # shellcheck disable=SC2016  # the $ is for the inner shell, which runs inside the unit
  systemd-run --quiet --wait --pipe --collect -p "User=sks-${shop}" -p "LoadCredential=redis_url:${cred}" \
    -p "WorkingDirectory=/srv/sks/${shop}/current" -p NoNewPrivileges=yes -p CapabilityBoundingSet= -p ProtectSystem=strict \
    -p ProtectHome=yes -p PrivateTmp=yes -p PrivateDevices=yes -p ProtectProc=invisible -p ProcSubset=pid -p RestrictSUIDSGID=yes \
    -p RestrictAddressFamilies="AF_INET AF_INET6 AF_UNIX" -p RestrictNamespaces=yes -p LockPersonality=yes \
    -p SystemCallFilter=@system-service -p MemoryMax=512M -p TasksMax=128 -p Environment=NODE_ENV=production \
    sh -c 'REDIS_URL="$(cat "$CREDENTIALS_DIRECTORY/redis_url")" exec "$0" "$@"' "${SKS_NODE}" "${script}" "$@" || status=$?
  rm -rf -- "${dir}"
  return "${status}"
}

# Where a generated secret has to be pasted (shown to the owner, and named again if the new value is not kept).
secret_where() {
  case "$1" in
    ORIGIN_LOCK_SECRET) printf '%s' "the Cloudflare Transform Rule for this shop's host" ;;
    RAZORPAY_WEBHOOK_SECRET) printf '%s' "Razorpay's webhook settings for this shop (test or live mode to match)" ;;
    *) printf '%s' "where the runbook says" ;;
  esac
}

# unkept_secret_message <shop> <NAME>: said for each generated secret that was shown but NOT kept (the previous file came back).
unkept_secret_message() {
  printf '%s was generated and shown, but the new value was NOT kept (the previous env file was put back). Put the previous value back in %s, or run: sks-set-env %s --only %s again.\n' \
    "$2" "$(secret_where "$2")" "$1" "$2"
}

# leave_payments_apply <new-array> <current-array>: the one-write "leave payments for good" change (PG2-L1).
# Only from closing: the mode becomes off and both Razorpay keys come out; the webhook secret and every other name stay.
leave_payments_apply() {
  local -n _lp_new="$1" _lp_cur="$2"
  [[ "${_lp_cur[CHECKOUT_MODE]:-}" == closing ]] || return 1
  _lp_new[CHECKOUT_MODE]=off
  unset '_lp_new[RAZORPAY_KEY_ID]' '_lp_new[RAZORPAY_KEY_SECRET]'
}

# reconcile_timer_action <mode>: what the payment reconciler timer should do for the mode that was just written (LS-L1).
# Prints enable or disable; an unknown mode prints nothing and fails, so nothing is changed. Not validation: the server has
# already accepted the value at start-up.
reconcile_timer_action() {
  case "$1" in
    staging|live|closing) printf 'enable' ;;
    off) printf 'disable' ;;
    *) return 1 ;;
  esac
}

# reconcile_timer_ok <mode> <timer-state>: does the timer's state match the mode? state is what `systemctl is-active` printed.
# Enabled modes need "active"; off needs anything but "active". An unknown mode is not judged here.
reconcile_timer_ok() {
  local action; action="$(reconcile_timer_action "$1")" || return 0
  if [[ "${action}" == enable ]]; then [[ "$2" == active ]]; else [[ "$2" != active ]]; fi
}

# The exact lines sks-set-env prints when the reconciler timer could not be set, or no gate ran to set it.
reconcile_timer_failure_message() {   # <shop> <action>
  printf 'ERROR: could not run systemctl %s --now sks-reconcile@%s.timer. The env file stays written (it passed the gate). Run exactly: systemctl %s --now sks-reconcile@%s.timer' "$2" "$1" "$2" "$1"
}
reconcile_no_gate_message() {   # <shop>
  printf 'reconcile timer NOT changed (no gate). After the release is installed, run sks-set-env %s again without --no-restart.' "$1"
}

# env_checkout_mode <env-file>: the CHECKOUT_MODE a shop's env file sets, by a strict one-line parse. The file is never sourced
# by a root script. No line means off (the manifest default); a first line with any value but the four modes fails and prints nothing.
env_checkout_mode() {
  local line
  [[ -r "$1" ]] || return 1
  line="$(grep -m1 '^CHECKOUT_MODE=' "$1")" || { printf 'off'; return 0; }
  line="${line#CHECKOUT_MODE=}"
  case "${line}" in off|staging|live|closing) printf '%s' "${line}" ;; *) return 1 ;; esac
}

# env_line <name> <value>: the one way an env file line is written (sks-set-env uses it), so the strict readers above always
# read back what was written. Unquoted on purpose: systemd's EnvironmentFile and env_checkout_mode agree on this form.
env_line() { printf '%s=%s\n' "$1" "$2"; }

# The finding sks-hostcheck reports when a shop's CHECKOUT_MODE cannot be read strictly (for example a hand-edited trailing
# space: systemd strips it and the API runs in that mode, but no root script would set or judge the reconciler timer).
checkout_mode_unreadable_message() { printf 'CHECKOUT_MODE of %s is unreadable' "$1"; }
