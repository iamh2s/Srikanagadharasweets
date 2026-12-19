#!/usr/bin/env bash
# Runs the deploy-key check that sits in .github/workflows/release-vps.yml ("Send it to the server") against FAKE keys made here.
# It cuts the block between the "deploy-key-check begin/end" comments out of the workflow, so what is tested is what ships. No real key is used.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
wf="${here}/../../.github/workflows/release-vps.yml"
tmp="$(mktemp -d)"; trap 'rm -rf "${tmp}"' EXIT
tr -d '\r' <"${wf}" | sed -n '/# deploy-key-check begin/,/# deploy-key-check end/p' >"${tmp}/block.sh"
[[ "$(grep -c 'deploy-key-check' "${tmp}/block.sh")" -eq 2 ]] || { echo "FAIL: the begin and end markers are not both in the workflow"; exit 1; }

ssh-keygen -q -t ed25519 -N '' -C fake -f "${tmp}/good"
ssh-keygen -q -t ed25519 -N 'pw' -C fake -f "${tmp}/locked"
want_fp="$(ssh-keygen -lf "${tmp}/good.pub" | cut -d' ' -f1-2)"
good="$(cat "${tmp}/good")"
body2="$(sed -n 2p "${tmp}/good")"          # a line of key material: it must never appear in any output

# run <name> <expected exit> <key text>: the block runs as in the workflow (bash -euo pipefail), with its own RUNNER_TEMP.
fails=0
# A Windows checkout cannot hold file modes: probe first, and skip only the mode check there (the CI runner is Linux).
: >"${tmp}/probe"; chmod 600 "${tmp}/probe"; modes_work=yes; [[ "$(stat -c %a "${tmp}/probe")" == 600 ]] || modes_work=no
run() {
  local name="$1" want="$2" key="$3" rt rc out
  rt="$(mktemp -d "${tmp}/rt.XXXXXX")"; mkdir -p "${rt}/ssh"
  set +e
  out="$(RUNNER_TEMP="${rt}" DEPLOY_KEY="${key}" KNOWN_HOSTS=x bash -euo pipefail -c 'keyfile="${RUNNER_TEMP}/ssh/key"; umask 077; source "$1"' _ "${tmp}/block.sh" 2>&1)"; rc=$?
  set -e
  if [[ "${rc}" -ne "${want}" ]]; then echo "FAIL ${name}: exit ${rc}, wanted ${want}"; echo "${out}" | sed 's/^/    /'; fails=$((fails + 1)); return; fi
  if grep -qF -e "${body2}" <<<"${out}"; then echo "FAIL ${name}: output contains a line of key material"; fails=$((fails + 1)); return; fi
  if [[ "${want}" -eq 0 ]]; then
    grep -qF -e "deploy key fingerprint: ${want_fp}" <<<"${out}" || { echo "FAIL ${name}: fingerprint line missing or wrong"; echo "${out}" | sed 's/^/    /'; fails=$((fails + 1)); return; }
    [[ ! -e "${rt}/ssh/key.pub" ]] || { echo "FAIL ${name}: key.pub was left behind"; fails=$((fails + 1)); return; }
    [[ "${modes_work}" == no || "$(stat -c %a "${rt}/ssh/key")" == 600 ]] || { echo "FAIL ${name}: key file mode is not 600"; fails=$((fails + 1)); return; }
  else
    grep -qF -e 'VPS_DEPLOY_KEY is not a private key: re-paste it.' <<<"${out}" || { echo "FAIL ${name}: message missing"; echo "${out}" | sed 's/^/    /'; fails=$((fails + 1)); return; }
  fi
  echo "ok   ${name}"
}

run "valid key" 0 "${good}"
run "CRLF line endings" 0 "$(sed 's/$/\r/' <<<"${good}")"
run "leading and trailing spaces on every line" 0 "$(sed 's/^/   /; s/$/  /' <<<"${good}")"
run "blank lines around and inside" 0 "$(printf '\n\n%s\n\n' "${good}" | sed 's/^-----END/\n-----END/')"
run "one line (newlines lost)" 1 "$(tr '\n' ' ' <<<"${good}")"
run "a host-key line instead of a private key" 1 "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"
run "the public half" 1 "$(cat "${tmp}/good.pub")"
run "truncated (last three lines cut)" 1 "$(head -n -3 <<<"${good}")"
run "BEGIN line missing" 1 "$(tail -n +2 <<<"${good}")"
run "passphrase-protected key" 1 "$(cat "${tmp}/locked")"
run "empty" 1 ""

# The failure message names the structure only; check one exact case.
rt="$(mktemp -d "${tmp}/rt.XXXXXX")"; mkdir -p "${rt}/ssh"; set +e
msg="$(RUNNER_TEMP="${rt}" DEPLOY_KEY="$(head -n -3 <<<"${good}")" KNOWN_HOSTS=x bash -euo pipefail -c 'keyfile="${RUNNER_TEMP}/ssh/key"; source "$1"' _ "${tmp}/block.sh" 2>&1)"; set -e
grep -qE 'first line is the OpenSSH BEGIN marker: yes, last line is the OpenSSH END marker: no\.$' <<<"${msg}" || { echo "FAIL structure line: ${msg}"; fails=$((fails + 1)); }

if [[ "${fails}" -eq 0 ]]; then echo "deploy-key-check: all checks passed"; else echo "deploy-key-check: ${fails} check(s) failed"; exit 1; fi
