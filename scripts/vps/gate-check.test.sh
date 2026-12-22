#!/usr/bin/env bash
# Runs the "Choose what to deploy" script of .github/workflows/release-vps.yml (the block between "gate-check begin/end") with a FAKE gh and made-up
# event values, so what is tested is what ships. It proves the automatic path opens only for a green push-run on main from this repository, only for
# staging, only for the newest commit of main; and that a manual run keeps its old rules. Nothing is contacted.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
wf="${here}/../../.github/workflows/release-vps.yml"
tmp="$(mktemp -d)"; trap 'rm -rf "${tmp}"' EXIT
tr -d '\r' <"${wf}" | sed -n '/# gate-check begin/,/# gate-check end/p' | sed 's/^ \{10\}//' >"${tmp}/block.sh"
[[ "$(grep -c 'gate-check' "${tmp}/block.sh")" -eq 2 ]] || { echo "FAIL: the begin and end markers are not both in the workflow"; exit 1; }
{ echo 'set -euo pipefail'; cat "${tmp}/block.sh"; } >"${tmp}/pick.sh"
mkdir "${tmp}/bin"; printf '#!/usr/bin/env bash\necho "${FAKE_TIP}"\n' >"${tmp}/bin/gh"; chmod +x "${tmp}/bin/gh"

A=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; B=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
fails=0
# run <name> <expected exit> <expected outputs, or empty> <VAR=value>...
run() {
  local name="$1" want="$2" outs="$3" rc got; shift 3
  : >"${tmp}/out"
  set +e
  env -i PATH="${tmp}/bin:/usr/bin:/bin" GITHUB_OUTPUT="${tmp}/out" THIS_REPO=o/r GH_REF=refs/heads/main GH_SHA="${A}" FAKE_TIP="${A}" "$@" bash "${tmp}/pick.sh" >"${tmp}/log" 2>&1
  rc=$?
  set -e
  got="$(tr '\n' ' ' <"${tmp}/out")"
  if [[ "${rc}" -ne "${want}" ]]; then echo "FAIL ${name}: exit ${rc}, wanted ${want}"; sed 's/^/    /' "${tmp}/log"; fails=$((fails + 1)); return; fi
  if [[ -n "${outs}" && "${got}" != "${outs} " ]]; then echo "FAIL ${name}: outputs '${got}', wanted '${outs}'"; fails=$((fails + 1)); return; fi
  echo "ok   ${name}"
}
WR=(EVENT_NAME=workflow_run RUN_EVENT=push RUN_BRANCH=main RUN_CONCLUSION=success RUN_REPO=o/r RUN_SHA="${A}")
run "automatic: green push run on main, newest commit" 0 "go=true shop=sksstaging environment=staging sha=${A}" "${WR[@]}"
run "automatic: an older commit is skipped, not failed" 0 "go=false shop=sksstaging environment=staging sha=${A}" "${WR[@]}" FAKE_TIP="${B}"
run "automatic: tip of main unreadable" 1 "" "${WR[@]}" FAKE_TIP=oops
run "automatic: pull_request run" 1 "" "${WR[@]}" RUN_EVENT=pull_request
run "automatic: branch other than main" 1 "" "${WR[@]}" RUN_BRANCH=feature
run "automatic: checks failed" 1 "" "${WR[@]}" RUN_CONCLUSION=failure
run "automatic: checks cancelled" 1 "" "${WR[@]}" RUN_CONCLUSION=cancelled
run "automatic: run from another repository" 1 "" "${WR[@]}" RUN_REPO=evil/r
run "automatic: commit is not 40 hex" 1 "" "${WR[@]}" RUN_SHA=abc FAKE_TIP=abc
run "automatic: workflow not running from main" 1 "" "${WR[@]}" GH_REF=refs/heads/other
run "manual: production, empty commit = tip" 0 "go=true shop=sksprod environment=production sha=${A}" EVENT_NAME=workflow_dispatch INPUT_SHOP=sksprod INPUT_ENV=production INPUT_SHA=
run "manual: staging, older commit given" 0 "go=true shop=sksstaging environment=staging sha=${B}" EVENT_NAME=workflow_dispatch INPUT_SHOP=sksstaging INPUT_ENV=staging INPUT_SHA="${B}" FAKE_TIP="${A}"
run "manual: staging with the production shop" 1 "" EVENT_NAME=workflow_dispatch INPUT_SHOP=sksprod INPUT_ENV=staging INPUT_SHA=
run "manual: production with the staging shop" 1 "" EVENT_NAME=workflow_dispatch INPUT_SHOP=sksstaging INPUT_ENV=production INPUT_SHA=
run "manual: bad shop name" 1 "" EVENT_NAME=workflow_dispatch INPUT_SHOP=Bad INPUT_ENV=staging INPUT_SHA=
run "any other event" 1 "" EVENT_NAME=push
# Second block: the deploy job looks at the tip of main again right before sending (AS-L1). Fake git ls-remote, same style.
tr -d '\r' <"${wf}" | sed -n '/# tip-check begin/,/# tip-check end/p' | sed 's/^ \{10\}//' >"${tmp}/tip.block"
[[ "$(grep -c 'tip-check' "${tmp}/tip.block")" -eq 2 ]] || { echo "FAIL: the tip-check markers are not both in the workflow"; exit 1; }
{ echo 'set -euo pipefail'; cat "${tmp}/tip.block"; } >"${tmp}/tip.sh"
printf '#!/usr/bin/env bash\n[[ "${FAKE_TIP}" != fail ]] || exit 1\nprintf "%%s\\trefs/heads/main\\n" "${FAKE_TIP}"\n' >"${tmp}/bin/git"; chmod +x "${tmp}/bin/git"
run() {
  local name="$1" want="$2" outs="$3" rc got; shift 3
  : >"${tmp}/out"
  set +e
  env -i PATH="${tmp}/bin:/usr/bin:/bin" GITHUB_OUTPUT="${tmp}/out" REPO=o/r SHA="${A}" FAKE_TIP="${A}" "$@" bash "${tmp}/tip.sh" >"${tmp}/log" 2>&1
  rc=$?
  set -e
  got="$(tr '\n' ' ' <"${tmp}/out")"
  if [[ "${rc}" -ne "${want}" ]]; then echo "FAIL ${name}: exit ${rc}, wanted ${want}"; sed 's/^/    /' "${tmp}/log"; fails=$((fails + 1)); return; fi
  if [[ -n "${outs}" && "${got}" != "${outs} " ]]; then echo "FAIL ${name}: outputs '${got}', wanted '${outs}'"; fails=$((fails + 1)); return; fi
  echo "ok   ${name}"
}
run "deploy: automatic, still the newest commit" 0 "go=true" EVENT_NAME=workflow_run
run "deploy: automatic, a newer commit arrived while waiting" 0 "go=false" EVENT_NAME=workflow_run FAKE_TIP="${B}"
run "deploy: automatic, tip unreadable (git fails)" 1 "" EVENT_NAME=workflow_run FAKE_TIP=fail
run "deploy: automatic, answer is not a commit" 1 "" EVENT_NAME=workflow_run FAKE_TIP=oops
run "deploy: manual runs never look at the tip" 0 "go=true" EVENT_NAME=workflow_dispatch FAKE_TIP="${B}"
# Third block (PD-1): what a finished ssh means for the deploy tries. Canned ssh results, no server.
tr -d '\r' <"${wf}" | sed -n '/# result-check begin/,/# result-check end/p' | sed 's/^ \{10\}//' >"${tmp}/verdict.block"
[[ "$(grep -c 'result-check' "${tmp}/verdict.block")" -eq 2 ]] || { echo "FAIL: the result-check markers are not both in the workflow"; exit 1; }
{ echo 'set -euo pipefail'; cat "${tmp}/verdict.block"; echo 'verdict "$1" "$2"'; } >"${tmp}/verdict.sh"
verdict_is() {
  local name="$1" want="$2" rc="$3" text="$4" got
  printf '%s\n' "${text}" >"${tmp}/ssh.out"
  got="$(SHA="${A}" bash "${tmp}/verdict.sh" "${rc}" "${tmp}/ssh.out")" || got="(script failed)"
  if [[ "${got}" != "${want}" ]]; then echo "FAIL ${name}: got '${got}', wanted '${want}'"; fails=$((fails + 1)); return; fi
  echo "ok   ${name}"
}
verdict_is "result: deployed" done 0 "deployed sksstaging ${A:0:12}"
verdict_is "result: this commit is already live (another try got there first)" done 1 "2026-12-22T10:00:00Z ERROR: ${A:0:12} is already the live release"
verdict_is "result: a DIFFERENT commit is live is not 'done'" fail 1 "2026-12-22T10:00:00Z ERROR: ${B:0:12} is already the live release"
verdict_is "result: another deploy is running" busy 1 "ERROR: another deploy of sksstaging is running"
verdict_is "result: health gate failed" fail 1 "the health gate failed"
verdict_is "result: ssh could not connect" fail 255 "ssh: connect to host port 22: Connection timed out"
verdict_is "result: unknown shop" fail 1 "refused: unknown shop"
# Fourth block (PD-L1): the tip of main is looked at again before a busy try sends again. Fake git ls-remote, same style as the second block.
tr -d '\r' <"${wf}" | sed -n '/# resend-check begin/,/# resend-check end/p' | sed 's/^ \{10\}//' >"${tmp}/resend.block"
[[ "$(grep -c 'resend-check' "${tmp}/resend.block")" -eq 2 ]] || { echo "FAIL: the resend-check markers are not both in the workflow"; exit 1; }
{ echo 'set -euo pipefail'; cat "${tmp}/resend.block"; echo 'tip_state'; } >"${tmp}/resend.sh"
state_is() {
  local name="$1" want="$2" got; shift 2
  got="$(env -i PATH="${tmp}/bin:/usr/bin:/bin" REPO=o/r SHA="${A}" FAKE_TIP="${A}" "$@" bash "${tmp}/resend.sh" 2>/dev/null)" || got="(script failed)"
  if [[ "${got}" != "${want}" ]]; then echo "FAIL ${name}: got '${got}', wanted '${want}'"; fails=$((fails + 1)); return; fi
  echo "ok   ${name}"
}
state_is "resend: automatic, still the tip" newest EVENT_NAME=workflow_run
state_is "resend: automatic, a newer commit arrived" newer EVENT_NAME=workflow_run FAKE_TIP="${B}"
state_is "resend: automatic, git fails" unreadable EVENT_NAME=workflow_run FAKE_TIP=fail
state_is "resend: automatic, answer is not a commit" unreadable EVENT_NAME=workflow_run FAKE_TIP=oops
state_is "resend: manual runs never look at the tip" newest EVENT_NAME=workflow_dispatch FAKE_TIP="${B}"
[[ "${fails}" -eq 0 ]] || { echo "gate-check: ${fails} failed"; exit 1; }
echo "gate-check: all checks passed"
