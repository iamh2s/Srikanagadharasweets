#!/usr/bin/env bash
# Shared helpers for the VPS scripts. Installed to /usr/local/lib/sks/common.sh and sourced, never run on its own.
# shellcheck shell=bash

SKS_ETC="${SKS_ETC:-/etc/sks}"
SKS_NODE="${SKS_NODE:-/opt/node/bin/node}"
SKS_LIB="${SKS_LIB:-/usr/local/lib/sks}"

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }
need_root() { [[ ${EUID} -eq 0 ]] || die "run as root (use sudo)"; }

# Shop names: a short lowercase word. No dashes, so a name is safe in a unit name, a user name and a database name.
valid_shop() { [[ "${1:-}" =~ ^[a-z][a-z0-9]{1,23}$ ]]; }
valid_sha() { [[ "${1:-}" =~ ^[0-9a-f]{40}$ ]]; }
# A shop is real only if root listed it (sks-new-shop does that). This is the "fixed list" the deploy path checks.
shop_listed() { valid_shop "${1:-}" && [[ -f "${SKS_ETC}/shops.list" ]] && grep -Fxq -- "$1" "${SKS_ETC}/shops.list"; }
shop_port() { awk -v s="$1" '$1 == s { print $2 }' "${SKS_ETC}/ports.list" 2>/dev/null; }

# DRY_RUN=1 prints the command instead of running it.
run() {
  if [[ "${DRY_RUN:-0}" == 1 ]]; then log "dry-run: $*"; else "$@"; fi
}

# install_text <path> <mode> <owner:group>   (content on stdin)
# Writes the file only when the content differs, so a re-run changes nothing. Returns 0 when it changed something.
install_text() {
  local path="$1" mode="$2" owner="$3" tmp
  tmp="$(mktemp "${path}.XXXXXX.tmp")" || die "cannot create a temporary file next to ${path}"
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
