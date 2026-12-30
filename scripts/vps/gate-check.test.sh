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
run "manual: production, empty commit = tip" 0 "go=true shop=sksprod environment=production sha=${A}" EVENT_NAME=workflow_dispatch INPUT_ENV=production INPUT_SHA=
run "manual: staging, older commit given" 0 "go=true shop=sksstaging environment=staging sha=${B}" EVENT_NAME=workflow_dispatch INPUT_ENV=staging INPUT_SHA="${B}" FAKE_TIP="${A}"
# PR-1: the shop name is not typed any more. A leftover INPUT_SHOP must change nothing, and no environment can reach the other shop (DK-L1).
run "manual: a typed shop name is ignored (staging stays sksstaging)" 0 "go=true shop=sksstaging environment=staging sha=${A}" EVENT_NAME=workflow_dispatch INPUT_SHOP=sksprod INPUT_ENV=staging INPUT_SHA=
run "manual: a typed shop name is ignored (production stays sksprod)" 0 "go=true shop=sksprod environment=production sha=${A}" EVENT_NAME=workflow_dispatch INPUT_SHOP=skprod INPUT_ENV=production INPUT_SHA=
run "manual: unknown environment" 1 "" EVENT_NAME=workflow_dispatch INPUT_ENV=prod INPUT_SHA=
run "manual: empty environment" 1 "" EVENT_NAME=workflow_dispatch INPUT_ENV= INPUT_SHA=
run "manual: bad commit" 1 "" EVENT_NAME=workflow_dispatch INPUT_ENV=production INPUT_SHA=XYZ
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
# Fifth block (PR-1): what the earlier tries of THIS run did decides what a later try may do. Canned job lists (the shape of the Actions jobs answer), no server, no GitHub.
# The same state-check text sits in the deploy job and in the Result job: both copies are cut out and must be identical.
cut_block() { tr -d '\r' <"${wf}" | awk -v b="$1" -v want="$2" '$0 ~ ("# " b " begin") {n++} n==want {print} $0 ~ ("# " b " end") {if (n==want) exit}' | sed 's/^ \{10\}//'; }
cut_block state-check 1 >"${tmp}/state1.block"; cut_block state-check 2 >"${tmp}/state2.block"
[[ "$(grep -c 'state-check' "${tmp}/state1.block")" -eq 2 && "$(grep -c 'state-check' "${tmp}/state2.block")" -eq 2 ]] || { echo "FAIL: the state-check markers are not in both jobs"; exit 1; }
if cmp -s "${tmp}/state1.block" "${tmp}/state2.block"; then echo "ok   state-check: the deploy job and the Result job carry the same text"; else echo "FAIL state-check: the two copies differ"; fails=$((fails + 1)); fi
cut_block earlier-check 1 >"${tmp}/earlier.block"
[[ "$(grep -c 'earlier-check' "${tmp}/earlier.block")" -eq 2 ]] || { echo "FAIL: the earlier-check markers are not both in the workflow"; exit 1; }
{ echo 'set -euo pipefail'; cat "${tmp}/state1.block" "${tmp}/earlier.block"; echo 'earlier_verdict "$1" "$2"'; } >"${tmp}/earlier.sh"
# jobs <file> <state of try 1> <state of try 2> <state of try 3>: writes a jobs answer. A state: done, unreachable, superseded, failed (the send step failed),
# cancelled, running, queued, missing (no job in the list), skipped-done (finished, the done marker step was SKIPPED: it must not count as done).
jobs() {
  node -e '
    const [file, ...st] = process.argv.slice(1);
    const mk = (n, s) => {
      const name = "Deploy to the VPS (try " + n + ")";
      const done = (steps, conclusion = "success") => ({ name, status: "completed", conclusion, steps });
      const step = (nm, c) => ({ name: nm, conclusion: c });
      switch (s) {
        case "done": return done([step("Send it to the server", "success"), step("RESULT: done", "success")]);
        case "unreachable": return done([step("Check the key and wait for port 22", "success"), step("RESULT: unreachable", "success")]);
        case "superseded": return done([step("RESULT: superseded", "success")]);
        case "failed": return done([step("Send it to the server", "failure"), step("RESULT: done", "skipped")], "failure");
        case "cancelled": return done([step("Send it to the server", "cancelled")], "cancelled");
        case "skipped-done": return done([step("Send it to the server", "success"), step("RESULT: done", "skipped")]);
        case "running": return { name, status: "in_progress", conclusion: null, steps: [step("RESULT: done", null)] };
        case "queued": return { name, status: "queued", conclusion: null, steps: [] };
        default: return null;
      }
    };
    const jobs = [{ name: "Build the release archive", status: "completed", conclusion: "success", steps: [] }];
    st.forEach((s, i) => { const j = mk(i + 1, s); if (j) jobs.push(j); });
    require("fs").writeFileSync(file, JSON.stringify({ total_count: jobs.length, jobs }));
  ' "$@"
}
verdict_for() {
  local name="$1" want="$2" me="$3" got; shift 3
  jobs "${tmp}/jobs.json" "$@"
  got="$(bash "${tmp}/earlier.sh" "${tmp}/jobs.json" "${me}" 2>&1)" || got="(script failed: ${got})"
  if [[ "${got}" != "${want}" ]]; then echo "FAIL ${name}: got '${got}', wanted '${want}'"; fails=$((fails + 1)); return; fi
  echo "ok   ${name}"
}
verdict_for "earlier: try 1 has nobody before it, it goes on" proceed 1 missing missing missing
verdict_for "earlier: try 1 is done, try 2 sends nothing" done 2 done running missing
verdict_for "earlier: try 1 could not reach port 22, try 2 goes on" proceed 2 unreachable running missing
verdict_for "earlier: try 1 deploy started and failed, try 2 must not touch production" stop 2 failed running missing
verdict_for "earlier: try 1 was cancelled, try 2 must not touch production" stop 2 cancelled running missing
verdict_for "earlier: try 1 is still running, try 2 waits" wait 2 running running missing
verdict_for "earlier: try 1 has no job in the list yet, try 2 waits" wait 2 missing running missing
verdict_for "earlier: try 1 is queued, try 2 waits" wait 2 queued running missing
verdict_for "earlier: try 1 found a newer commit, try 2 sends nothing" stop 2 superseded running missing
verdict_for "earlier: a SKIPPED done marker does not count as done" stop 2 skipped-done running missing
verdict_for "earlier: try 1 and 2 both unreachable, try 3 goes on" proceed 3 unreachable unreachable running
verdict_for "earlier: try 1 unreachable, try 2 done, try 3 sends nothing" done 3 unreachable done running
verdict_for "earlier: try 1 unreachable, try 2 failed, try 3 must not touch production" stop 3 unreachable failed running
verdict_for "earlier: try 1 failed, try 2 still running, try 3 stops without waiting" stop 3 failed running running
verdict_for "earlier: try 1 done, try 2 still running, try 3 does not wait" done 3 done running running
verdict_for "earlier: try 1 unreachable, try 2 still running, try 3 waits" wait 3 unreachable running running
verdict_for "earlier: try 1 unreachable, try 2 cancelled, try 3 must not touch production" stop 3 unreachable cancelled running
# Sixth block (PR-1): the one last line of the Result job. GREEN only when the version is on the server (or nothing was due); one unreachable machine alone is not red.
cut_block final-check 1 >"${tmp}/final.block"
[[ "$(grep -c 'final-check' "${tmp}/final.block")" -eq 2 ]] || { echo "FAIL: the final-check markers are not both in the workflow"; exit 1; }
{ echo 'set -euo pipefail'; cat "${tmp}/final.block"; echo 'final_line "$@"'; } >"${tmp}/final.sh"
final_is() {
  local name="$1" want_rc="$2" want_text="$3" env="$4" build="$5" got rc=0; shift 5
  got="$(SHA="${A}" ENVIRONMENT="${env}" bash "${tmp}/final.sh" "${build}" "$@" 2>&1)" || rc=$?
  if [[ "${rc}" -ne "${want_rc}" ]]; then echo "FAIL ${name}: exit ${rc}, wanted ${want_rc} ('${got}')"; fails=$((fails + 1)); return; fi
  if [[ "${got}" != "${want_text}"* || "$(wc -l <<<"${got}")" -ne 1 ]]; then echo "FAIL ${name}: line '${got}', wanted one line starting '${want_text}'"; fails=$((fails + 1)); return; fi
  echo "ok   ${name}"
}
final_is "result: first try done, the others found it done" 0 "RESULT: GREEN - ${A:0:12} is on the production server" production success done done done
final_is "result: one machine could not reach port 22, another deployed" 0 "RESULT: GREEN - ${A:0:12} is on the production server" production success unreachable done done
final_is "result: two machines unreachable, the third deployed" 0 "RESULT: GREEN - ${A:0:12} is on the staging server" staging success unreachable unreachable done
final_is "result: nothing due, a newer commit is on main" 0 "RESULT: GREEN - nothing was due" staging success superseded superseded superseded
final_is "result: all three machines unreachable (nothing was sent)" 1 "RESULT: RED - ${A:0:12} is NOT on the production server: port 22 did not answer" production success unreachable unreachable unreachable
final_is "result: the deploy started and failed" 1 "RESULT: RED - ${A:0:12} is NOT confirmed on the production server" production success other other other
final_is "result: first failed, later tries stopped" 1 "RESULT: RED - ${A:0:12} is NOT confirmed on the staging server" staging success other other other
final_is "result: unreachable then failed" 1 "RESULT: RED - ${A:0:12} is NOT confirmed" production success unreachable other other
final_is "result: a job could not be read" 1 "RESULT: RED - ${A:0:12} is NOT confirmed" production success missing missing missing
final_is "result: a try is not finished" 1 "RESULT: RED - ${A:0:12} is NOT confirmed" production success unreachable running running
final_is "result: the build failed" 1 "RESULT: RED - the release was not built (failure)" production failure missing missing missing
# Seventh block: facts about the workflow file itself that the blocks above cannot show.
wfc="$(tr -d '\r' <"${wf}")"
chk() { local name="$1"; shift; if "$@"; then echo "ok   ${name}"; else echo "FAIL ${name}"; fails=$((fails + 1)); fi; }
chk "workflow: no typed shop name is left (input or variable)" bash -c '! grep -qiE "INPUT_SHOP|inputs\.shop|Shop name \(lowercase" <<<"$1"' _ "${wfc}"
chk "workflow: production and staging both get three tries" bash -c 'grep -qF "try: [1, 2, 3]" <<<"$1" && ! grep -qF "[1]'"'"'" <<<"$1"' _ "${wfc}"
chk "workflow: the deploy job holds only actions: read" bash -c 'awk "/^  deploy:/{d=1} /^  result:/{d=0} d" <<<"$1" | grep -A2 "^    permissions:" | grep -qx "      actions: read"' _ "${wfc}"
chk "workflow: the Result job runs after a failure too and only when the gate said go" bash -c 'grep -qF "if: \${{ always() && needs.gate.result == '"'"'success'"'"' && needs.gate.outputs.go == '"'"'true'"'"' }}" <<<"$1"' _ "${wfc}"
chk "workflow: the deploy key and host key secrets sit in one step only" bash -c '[[ "$(grep -c "secrets.VPS_DEPLOY_KEY" <<<"$1")" -eq 1 && "$(grep -c "secrets.VPS_KNOWN_HOSTS" <<<"$1")" -eq 1 ]]' _ "${wfc}"
chk "workflow: the token is given to no step that holds a secret" bash -c '! awk "/^      - name: Check the key and wait for port 22/{s=1;next} /^      - name:/{s=0} s" <<<"$1" | grep -q "github.token"' _ "${wfc}"
chk "workflow: a try that finds port 22 closed ends green (exit 0) after writing reachable=no" bash -c 'grep -A3 "reachable=no" <<<"$1" | grep -q "exit 0" && ! grep -A3 "reachable=no" <<<"$1" | grep -q "exit 1"' _ "${wfc}"
# RR-L1: the "if" of each marker step decides what a later try may do, so each is pinned exactly, and "RESULT: unreachable" must sit before "Send it to the server".
step_if() { awk -v n="$1" '/^      - name:/ {on = (index($0, "name: \"" n "\"") > 0 || index($0, "name: " n) > 0 && substr($0, length($0) - length(n) + 1) == n)} on && /^        if:/ {sub(/^        if: /, ""); print; exit}' <<<"${wfc}"; }
step_line() { grep -n -F -e "- name: \"$1\"" -e "- name: $1" <<<"${wfc}" | head -1 | cut -d: -f1; }
pin() { local name="$1" want="$2" got; got="$(step_if "${name}")"; if [[ "${got}" == "${want}" ]]; then echo "ok   workflow: if of '${name}' is pinned"; else echo "FAIL workflow: if of '${name}' is '${got}', wanted '${want}'"; fails=$((fails + 1)); fi; }
pin "RESULT: unreachable" "steps.port.outputs.reachable == 'no'"
pin "RESULT: done" "steps.send.outputs.result == 'done' || steps.earlier.outputs.verdict == 'done'"
pin "RESULT: superseded" "steps.tip.outputs.go == 'false' || steps.send.outputs.result == 'superseded'"
pin "Send it to the server" "steps.port.outputs.reachable == 'yes'"
pin "Check the key and wait for port 22" "steps.tip.outputs.go == 'true' && steps.earlier.outputs.verdict == 'proceed'"
pin "What did the earlier tries of this run do?" "steps.tip.outputs.go == 'true'"
pin "Stop, an earlier try did not end well (nothing was sent by this try)" "steps.earlier.outputs.verdict == 'stop'"
u="$(step_line "RESULT: unreachable")"; s="$(step_line "Send it to the server")"
chk "workflow: the unreachable marker sits before the Send step" bash -c '[[ -n "$1" && -n "$2" && "$1" -lt "$2" ]]' _ "${u}" "${s}"
# RR-I1: a failed port-22 try says which runner address it came from and when; the step holds no secret and says nothing about our server.
unreach_body() { awk '/^      - name: "RESULT: unreachable"/{on=1;next} on && /^      - name:/{exit} on' <<<"${wfc}"; }
chk "workflow: the unreachable step prints the runner's own address and a UTC time" bash -c 'b="$(cat)"; grep -qF "https://api.ipify.org" <<<"$b" && grep -qF "date -u +%Y-%m-%dT%H:%M:%SZ" <<<"$b" && grep -qF "RR-I1: this runner" <<<"$b"' < <(unreach_body)
chk "workflow: the unreachable step reads no secret, no variable of ours, nothing of the server" bash -c '! grep -qiE "secrets\.|VPS_|known_hosts|DEPLOY_KEY|github\.token|ip4|ssh " <<<"$(cat)"' < <(unreach_body)
chk "workflow: the unreachable step cannot fail the try (the outside look is guarded, one curl only)" bash -c 'b="$(cat)"; [[ "$(grep -c "curl " <<<"$b")" -eq 1 ]] && grep -q "ip=\"\$(curl -4 -fsS --max-time 10 .* || true)\"" <<<"$b"' < <(unreach_body)
chk "workflow: only an IPv4 look-alike is printed (no log injection)" bash -c 'grep -qF "[[ \"\${ip}\" =~ ^[0-9]{1,3}(\\.[0-9]{1,3}){3}\$ ]]" <<<"$(cat)"' < <(unreach_body)
chk "workflow: the outside address service is named once in the whole file" bash -c '[[ "$(grep -c "api.ipify.org" <<<"$1")" -eq 1 ]]' _ "${wfc}"
[[ "${fails}" -eq 0 ]] || { echo "gate-check: ${fails} failed"; exit 1; }
echo "gate-check: all checks passed"
