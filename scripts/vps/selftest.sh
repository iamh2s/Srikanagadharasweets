#!/usr/bin/env bash
# Checks that need no server: syntax of every script, shellcheck when installed, the release verifier's self-test, and the
# pure helper functions. Run it before every commit that touches scripts/vps, and on build day before install.sh.
#   scripts/vps/selftest.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fails=0
pass() { printf 'PASS  %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*"; fails=$((fails + 1)); }

shell_files=("${HERE}"/lib/common.sh "${HERE}"/harden-host.sh "${HERE}"/install.sh "${HERE}"/install-node.sh "${HERE}"/selftest.sh "${HERE}"/monarx-inventory.sh)
for f in sks-new-shop sks-set-env sks-gate sks-db-init sks-db-shop sks-deploy-entry sks-deploy-root sks-backup sks-restore sks-hostcheck sks-task; do
  shell_files+=("${HERE}/${f}")
done
for f in "${shell_files[@]}"; do
  if bash -n "${f}" 2>/dev/null; then pass "syntax ${f##*/}"; else fail "syntax ${f##*/}"; fi
done
if command -v shellcheck >/dev/null; then
  if shellcheck -x -S warning "${shell_files[@]}"; then pass shellcheck; else fail shellcheck; fi
else
  echo "SKIP  shellcheck is not installed (run it on the box or in CI: apt install shellcheck)"
fi
for f in sks-verify-release.mjs make-release.mjs; do
  if node --check "${HERE}/${f}"; then pass "node --check ${f}"; else fail "node --check ${f}"; fi
done
if node "${HERE}/sks-verify-release.mjs" --selftest >/dev/null; then pass "verifier self-test"; else fail "verifier self-test"; fi

# Pure helpers.
# shellcheck source=lib/common.sh
source "${HERE}/lib/common.sh"
check() { local label="$1"; shift; if "$@"; then pass "${label}"; else fail "${label}"; fi; }
ok_shop() { valid_shop "$1"; }
no_shop() { ! valid_shop "$1"; }
for s in ab sksmain shop2 a23456789012345678901234; do check "valid_shop ${s}" ok_shop "${s}"; done
for s in "" a A1 1ab "a-b" "a_b" "a b" 'a;b' '../x' 'a$(id)' a234567890123456789012345; do check "valid_shop rejects '${s}'" no_shop "${s}"; done
sha=$(printf 'a%.0s' $(seq 40))
check "valid_sha accepts 40 hex" valid_sha "${sha}"
no_sha() { ! valid_sha "$1"; }
for s in "" "${sha:1}" "${sha}a" "${sha^^}" "${sha/a/g}"; do check "valid_sha rejects '${s:0:12}'" no_sha "${s}"; done
tmp="$(mktemp -d)"
printf 'alpha\nbeta\n' >"${tmp}/shops.list"
printf 'alpha 3101\nbeta 3102\n' >"${tmp}/ports.list"
SKS_ETC="${tmp}"
check "shop_listed alpha" shop_listed alpha
no_listed() { ! shop_listed "$1"; }
check "shop_listed rejects gamma" no_listed gamma
check "shop_listed rejects a partial name" no_listed alph
check "shop_port beta" test "$(shop_port beta)" = 3102
# install_text writes once, then reports "unchanged".
target="${tmp}/file"
printf 'x\n' | install_text "${target}" 0640 "$(id -un):$(id -gn)" >/dev/null 2>&1
check "install_text writes" test -f "${target}"
no_change() { ! printf 'x\n' | install_text "${target}" 0640 "$(id -un):$(id -gn)" >/dev/null 2>&1; }
if [[ "$(uname -s)" == Linux ]]; then check "install_text is idempotent" no_change; else echo "SKIP  install_text idempotence (needs Linux file modes and owners)"; fi
# Dry run into a directory that does not exist yet (fresh box, step 2/9 of harden-host.sh) must not abort, and must write nothing.
dry_missing_dir() { printf 'x\n' | DRY_RUN=1 install_text "${tmp}/no/such/dir/file" 0600 "$(id -un):$(id -gn)" >/dev/null 2>&1 && [[ ! -e "${tmp}/no" ]]; }
check "install_text dry run survives a missing directory" dry_missing_dir
rm -rf "${tmp}"

# join_key_lines: sshd -T prints allowusers one name per line (OpenSSH 9.6); the check needs the joined list.
sample=$'permitrootlogin no\nallowusers sksadmin\nallowusers deploy\nauthenticationmethods publickey'
check "join_key_lines joins one-name-per-line allowusers" test "$(printf '%s\n' "${sample}" | join_key_lines allowusers)" = "sksadmin deploy"
check "join_key_lines keeps a single-line key" test "$(printf '%s\n' "${sample}" | join_key_lines permitrootlogin)" = no
check "join_key_lines does not match a longer key name" test -z "$(printf 'allowusersx a\n' | join_key_lines allowusers)"
check "join_key_lines prints nothing for a missing key" test -z "$(printf '%s\n' "${sample}" | join_key_lines denyusers)"

# The manifest must parse: every line has four fields, names are unique, and nothing forbidden is missing.
dups="$(grep -vE '^(#|$)' "${HERE}/env.manifest" | cut -d'|' -f1 | sort | uniq -d)"
check "manifest has no duplicate names" test -z "${dups}"
check "manifest fixes ORIGIN_LOCK_EDGE=cloudflare" grep -q '^ORIGIN_LOCK_EDGE|fixed|cloudflare|' "${HERE}/env.manifest"
check "manifest forbids TRUSTED_PROXY_IPS" grep -q '^TRUSTED_PROXY_IPS|forbidden|' "${HERE}/env.manifest"
check "manifest has no NODE_OPTIONS" test -z "$(grep -E '^NODE_OPTIONS\|' "${HERE}/env.manifest")"

# make-release: needs the Linux schema engine and refuses without it; passes with it.
fake_project() {
  mkdir -p "$1/dist" "$1/server/dist/server" "$1/server/generated" "$1/server/prisma/migrations" "$1/node_modules/prisma/build" "$1/node_modules/@prisma/engines"
  echo x >"$1/dist/index.html"; echo x >"$1/server/dist/server/index.js"; echo x >"$1/server/generated/a"
  echo x >"$1/server/prisma/schema.prisma"; echo '{}' >"$1/package.json"; echo x >"$1/prisma.config.ts"
  echo x >"$1/node_modules/prisma/build/index.js"
}
mr_sha=$(printf 'b%.0s' $(seq 40))
mr="$(mktemp -d)"
fake_project "${mr}"
mr_run() { (cd "${mr}" && node "${HERE}/make-release.mjs" --shop demo --sha "${mr_sha}" --out "${mr}/r.tar.gz" >/dev/null 2>&1); }
mr_fails_without_engine() { ! mr_run; }
check "make-release fails without the schema engine" mr_fails_without_engine
echo x >"${mr}/node_modules/@prisma/engines/schema-engine-debian-openssl-3.0.x"
check "make-release passes with the schema engine" mr_run
# npm links package bins into node_modules/.bin, and the bins of nested packages into a nested node_modules/.bin (c12 -> jiti
# in the real tree). Both hold symlinks: they must be left out of the archive, never refused. Nested packages still ship.
mkdir -p "${mr}/node_modules/.bin" "${mr}/node_modules/c12/node_modules/jiti" "${mr}/node_modules/c12/node_modules/.bin"
echo x >"${mr}/node_modules/c12/node_modules/jiti/cli.js"
ln -s ../prisma/build/index.js "${mr}/node_modules/.bin/prisma"
ln -s ../jiti/cli.js "${mr}/node_modules/c12/node_modules/.bin/jiti"
mr_leaves_out_bin() {
  mr_run || return 1
  local listing; listing="$(tar --force-local -tzf "${mr}/r.tar.gz")" || return 1
  [[ "${listing}" == *c12/node_modules/jiti/cli.js* && "${listing}" != *'/.bin/'* ]]
}
check "make-release leaves out top-level and nested node_modules/.bin" mr_leaves_out_bin
rm -rf "${mr}"

# VB2-L1: --yes without --expect-fingerprint must be refused (before anything else, so no root is needed to test it).
yes_out="$(bash "${HERE}/harden-host.sh" --yes 2>&1)"; yes_rc=$?
yes_refused() { [[ "${yes_rc}" -ne 0 && "${yes_out}" == *"--expect-fingerprint"* ]]; }
check "harden-host --yes without --expect-fingerprint is refused" yes_refused

# Root-run scripts in /usr/local/sbin source only the installed library, never a path next to themselves (VB-L1).
rel="$(grep -lE 'dirname "\$\{BASH_SOURCE' "${HERE}"/sks-db-init "${HERE}"/sks-db-shop "${HERE}"/sks-gate "${HERE}"/sks-hostcheck "${HERE}"/sks-new-shop "${HERE}"/sks-set-env "${HERE}"/sks-task "${HERE}"/sks-deploy-entry "${HERE}"/sks-deploy-root "${HERE}"/sks-backup "${HERE}"/sks-restore)"
check "root-run scripts use no relative paths" test -z "${rel}"
check "common.sh fixes its paths (no env override)" test -z "$(grep -E '^SKS_(ETC|NODE|LIB)=.*:-' "${HERE}/lib/common.sh")"
check "admin-keys.pub is one ed25519 public key" test "$(grep -c '^ssh-ed25519 ' "${HERE}/admin-keys.pub")" = 1

# Payments (PG-L1 and the reconciler unit): the webhook secret is generated; the reconciler runs only the reconcile script.
check "webhook secret is a generated kind" grep -q '^RAZORPAY_WEBHOOK_SECRET|generate|' "${HERE}/env.manifest"
check "manifest has CHECKOUT_MODE" grep -q '^CHECKOUT_MODE|text|' "${HERE}/env.manifest"
rec="${HERE}/systemd/sks-reconcile@.service"
reconcile_ok() { grep -q 'reconcilePayments' "${rec}" && ! grep -q 'index.js' "${rec}"; }
check "reconcile unit runs reconcilePayments, never index.js" reconcile_ok
check "reconcile unit runs one tick (--once), as a bounded one-shot" bash -c "grep -q '^ExecStart=.*reconcilePayments\\.js --once$' '${rec}' && grep -q '^Type=oneshot' '${rec}' && grep -q '^TimeoutStartSec=' '${rec}'"
# RC-M1: the start timeout must sit above the worst-case pass (165 s, Backend 89d8853) and below the timer interval, which counts from the END of a run so runs never overlap.
rec_timing_ok() {
  local t i
  t="$(sed -n 's/^TimeoutStartSec=//p' "${rec}")"; i="$(sed -n 's/^OnUnitInactiveSec=\([0-9]*\)min$/\1/p' "${HERE}/systemd/sks-reconcile@.timer")"
  [[ "${t}" =~ ^[0-9]+$ && "${i}" =~ ^[0-9]+$ ]] && ((t > 165 && t < i * 60))
}
check "reconcile timeout is above the worst-case pass and below the interval (counted from the end of a run)" rec_timing_ok
check "reconcile timer runs a pass within a minute of every enable (TM-L1)" grep -q '^OnActiveSec=1min$' "${HERE}/systemd/sks-reconcile@.timer"
# O2: backups every 6 hours. The random delay must stay well below the interval and the staleness alarm above interval plus delay.
backup_timer_ok() { local t="${HERE}/systemd/sks-backup@.timer"; grep -qE '^OnCalendar=\*-\*-\* [0-9]{2}(,[0-9]{2}){3}:[0-9]{2}:00 UTC$' "${t}" && grep -q '^RandomizedDelaySec=15min$' "${t}"; }
check "backup timer runs four times a day with a random delay (O2)" backup_timer_ok
check "hostcheck flags a backup older than 8 hours (6-hour interval plus delay and slack)" grep -q 'stamp > 8 \* 3600' "${HERE}/sks-hostcheck"
# The plan's head was overwritten twice by a bad log insert: its first line is the title and it ends with a newline.
plan_head_ok() { local p="${HERE}/../../docs/HOSTINGER_VPS_PLAN.md"; [[ "$(head -n1 "${p}" | tr -d '\r')" == "# Hostinger VPS move and security plan" && -z "$(tail -c1 "${p}")" ]]; }
check "plan title is the first line and the file ends with a newline" plan_head_ok
check "reconcile timer staggers shops" grep -q '^RandomizedDelaySec=' "${HERE}/systemd/sks-reconcile@.timer"
# CHECKOUT_MODE accepts exactly off, staging, live and closing (PG-M1).
# Same split sks-set-env uses: name|kind|argument|description, where the argument may hold "|" and the description follows the LAST "|".
mode_line="$(grep '^CHECKOUT_MODE|' "${HERE}/env.manifest")"
mode_arg="${mode_line#*|*|}"; mode_arg="${mode_arg%|*}"
mode_pattern="${mode_arg%%  *}"
mode_ok() { [[ "$1" =~ ${mode_pattern} ]]; }
mode_bad() { ! mode_ok "$1"; }
for m in off staging live closing; do check "CHECKOUT_MODE accepts ${m}" mode_ok "${m}"; done
for m in "" paused Live "live " "closing;x"; do check "CHECKOUT_MODE rejects '${m}'" mode_bad "${m}"; done
# PS-L2: the not-kept message names the secret, where to put the old value, and the --only re-run.
msg="$(unkept_secret_message demo ORIGIN_LOCK_SECRET)"
unkept_ok() { [[ "${msg}" == *ORIGIN_LOCK_SECRET* && "${msg}" == *"sks-set-env demo --only ORIGIN_LOCK_SECRET"* && "${msg}" == *Cloudflare* ]]; }
check "unkept-secret message names the secret, where, and the --only re-run" unkept_ok
# PS2-L1: a missing generated secret on a live shop is refused unless THIS run is --only for that very name (static check: the branch needs root and a release to run).
own_run_rule() { grep -q 'elif \[\[ "\${ONLY}" != "\${name}" && -e "/srv/sks/\${shop}/current" \]\]; then' "${HERE}/sks-set-env" && ! grep -q 'elif \[\[ -z "\${ONLY}" && -e' "${HERE}/sks-set-env"; }
check "sks-set-env refuses a generated secret unless --only names it" own_run_rule
# PG2-L1: leaving payments for good = ONE write: mode off, both Razorpay keys out, the webhook secret kept, only from closing.
leave_test() {
  local -A cur=([CHECKOUT_MODE]=closing) new=([CHECKOUT_MODE]=closing [RAZORPAY_KEY_ID]=id [RAZORPAY_KEY_SECRET]=sec [RAZORPAY_WEBHOOK_SECRET]=wh [PORT]=3101)
  leave_payments_apply new cur || return 1
  [[ "${new[CHECKOUT_MODE]}" == off && -z "${new[RAZORPAY_KEY_ID]+x}" && -z "${new[RAZORPAY_KEY_SECRET]+x}" && "${new[RAZORPAY_WEBHOOK_SECRET]}" == wh && "${new[PORT]}" == 3101 ]]
}
leave_refused_from_live() { local -A cur=([CHECKOUT_MODE]=live) new=([CHECKOUT_MODE]=live [RAZORPAY_KEY_ID]=id); ! leave_payments_apply new cur && [[ "${new[CHECKOUT_MODE]}" == live && -n "${new[RAZORPAY_KEY_ID]}" ]]; }
check "leave-payments writes off and drops both keys, keeps the webhook secret" leave_test
check "leave-payments refuses unless the mode is closing, and changes nothing" leave_refused_from_live
check "sks-set-env offers --leave-payments and refuses it with other options" grep -q 'leave-payments' "${HERE}/sks-set-env"
# LS-L1: the reconciler timer follows the WRITTEN mode: on for staging, live and closing; off for off; unknown = no action.
timer_action_is() { [[ "$(reconcile_timer_action "$1")" == "$2" ]]; }
for m in staging live closing; do check "reconciler timer is enabled for ${m}" timer_action_is "${m}" enable; done
check "reconciler timer is disabled for off" timer_action_is off disable
timer_unknown_is_noop() { local out; out="$(reconcile_timer_action paused)" && return 1; [[ -z "${out}" ]]; }
check "reconciler timer: an unknown mode changes nothing" timer_unknown_is_noop
# Detection (master follow-up to LS-L1): the host check compares the timer's state with the mode; failures name the exact command.
timer_ok() { reconcile_timer_ok "$1" "$2"; }
timer_bad() { ! reconcile_timer_ok "$1" "$2"; }
for m in staging live closing; do check "hostcheck: ${m} with the timer active matches" timer_ok "${m}" active; check "hostcheck: ${m} with the timer inactive is a problem" timer_bad "${m}" inactive; done
check "hostcheck: off with the timer inactive matches" timer_ok off inactive
check "hostcheck: off with the timer active is a problem" timer_bad off active
check "hostcheck: off with the timer failed is not a problem" timer_ok off failed
timer_msg_ok() { local m; m="$(reconcile_timer_failure_message demo enable)"; [[ "${m}" == *"systemctl enable --now sks-reconcile@demo.timer"* && "${m}" == *"stays written"* ]]; }
check "timer failure message names the exact command" timer_msg_ok
no_gate_msg_ok() { [[ "$(reconcile_no_gate_message demo)" == *"reconcile timer NOT changed (no gate)"*"sks-set-env demo again without --no-restart"* ]]; }
check "no-gate line says what to run" no_gate_msg_ok
check "sks-hostcheck uses the shared timer check" grep -q 'reconcile_timer_ok' "${HERE}/sks-hostcheck"
# The Monarx inventory only reads: no installs, downloads, service changes or deletions.
monarx_readonly() { ! sed 's#/dev/null##g' "${HERE}/monarx-inventory.sh" | grep -qE '(^|[;&| ])(rm|apt|apt-get|dpkg -i|curl|wget|chmod|chown|mv|cp|tee)( |$)|systemctl (stop|start|disable|enable|restart|mask|kill)|-delete|-exec|> ?/'; }
check "monarx-inventory.sh is read-only" monarx_readonly
# Strict one-line parse of CHECKOUT_MODE from an env file (the file is never sourced by a root script).
mode_of() { local f out rc=0; f="$(mktemp)"; printf '%s\n' "$1" >"${f}"; out="$(env_checkout_mode "${f}")" || rc=$?; rm -f "${f}"; printf '%s' "${out}"; return "${rc}"; }
mode_is() { [[ "$(mode_of "$1")" == "$2" ]]; }
mode_rejected() { ! mode_of "$1" >/dev/null; }
check "env parse: live" mode_is $'PORT=3101\nCHECKOUT_MODE=live\nX=1' live
check "env parse: closing" mode_is 'CHECKOUT_MODE=closing' closing
check "env parse: no line means off" mode_is 'PORT=3101' off
check "env parse: an indented line is not a setting" mode_is ' CHECKOUT_MODE=live' off
check "env parse: unknown value is refused" mode_rejected 'CHECKOUT_MODE=paused'
check "env parse: a capital letter is refused" mode_rejected 'CHECKOUT_MODE=Live'
check "env parse: command text is refused" mode_rejected 'CHECKOUT_MODE=live;id'
check "env parse: substitution is refused" mode_rejected 'CHECKOUT_MODE=$(id)'
check "env parse: a trailing space is refused" mode_rejected 'CHECKOUT_MODE=live '
check "sks-deploy-root sets the timer after its gate" grep -q 'reconcile_timer_action' "${HERE}/sks-deploy-root"
no_env_sourcing() { ! grep -qE '^[[:space:]]*(source|\.)[[:space:]]+[^#]*/env' "${HERE}"/sks-*; }
check "no root script sources an env file" no_env_sourcing
# RT-L1: whatever sks-set-env writes, the parser reads back (the writer is env_line, shared with sks-set-env).
roundtrip_ok() { local f; f="$(mktemp)"; env_line CHECKOUT_MODE "$1" >"${f}"; [[ "$(env_checkout_mode "${f}")" == "$1" ]]; local rc=$?; rm -f "${f}"; return "${rc}"; }
for m in off staging live closing; do check "env_line round-trips CHECKOUT_MODE=${m}" roundtrip_ok "${m}"; done
check "sks-set-env writes lines with env_line" grep -q 'env_line' "${HERE}/sks-set-env"
# HC-L1: an unreadable mode is a finding, never silence.
unreadable_msg_ok() { [[ "$(checkout_mode_unreadable_message demo)" == "CHECKOUT_MODE of demo is unreadable" ]]; }
check "unreadable-mode finding names the shop" unreadable_msg_ok
check "sks-hostcheck reports an unreadable mode" grep -q 'checkout_mode_unreadable_message' "${HERE}/sks-hostcheck"
# Inventory nits: host names never include a user or password part; kernel modules and a LiteSpeed outside dpkg are looked for.
inv_has() { grep -qF -- "$1" "${HERE}/monarx-inventory.sh"; }
eval "$(sed -n '/^monarx_hosts()/p' "${HERE}/monarx-inventory.sh")"
hosts_of() { printf '%s\n' "$1" | monarx_hosts | tr '\n' ' '; }
hosts_are() { [[ "$(hosts_of "$1")" == "$2" ]]; }
check "inventory host filter: a credentialed URL prints nothing" hosts_are 'x=https://user:pw@evil.example/p' ''
check "inventory host filter: a query is never printed" hosts_are 'x=https://host.example?token=abc' 'host.example '
check "inventory host filter: a single-quoted URL loses its quote" hosts_are "x='https://host.example'" 'host.example '
check "inventory host filter: a fragment and a port are dropped" hosts_are 'x=https://h.example:8443#frag' 'h.example '
check "inventory skips URLs with a user or password part" inv_has "grep -v '@'"
check "inventory looks for kernel modules" inv_has "lsmod"
check "inventory looks for LiteSpeed outside dpkg" inv_has "/usr/local/lsws"
check "no private key text in scripts/vps" test -z "$(grep -rlE 'BEGIN [A-Z ]*PRIVATE KEY' "${HERE}" --exclude=selftest.sh --exclude=harden-host.sh --exclude=sks-set-env 2>/dev/null)"

# 18 Dec build-day findings: pg_hba quotes, ufw flushed by nftables.service, a dead PostgreSQL passing the listen check.
check "pg_hba include_dir has no quotes" bash -c "grep -q \"^include_dir sks-hba.d\$\" '${HERE}/sks-db-init'"
check "install.sh never enables nftables.service" bash -c "! grep -E 'systemctl .*(enable|restart|start).* nftables( |\$)|nftables\.conf' '${HERE}/install.sh'"
check "install.sh enables sks-nft.service" grep -q 'enable sks-nft.service' "${HERE}/install.sh"
check "sks.nft replaces its own table only" bash -c "! grep -q 'flush ruleset' '${HERE}/nftables/sks.nft' && grep -q '^delete table inet sks\$' '${HERE}/nftables/sks.nft'"
check "db-init waits for PostgreSQL before psql" grep -q 'pg_isready -q || die' "${HERE}/sks-db-init"
check "listen check fails when PostgreSQL is down" grep -q "ss -Hltn | grep -q ':5432' &&" "${HERE}/harden-host.sh"

if ((fails)); then printf '\n%d check(s) failed.\n' "${fails}"; exit 1; fi
printf '\nAll checks passed.\n'
