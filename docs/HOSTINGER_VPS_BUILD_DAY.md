# Hostinger VPS build day: step-by-step runbook

Companion to [HOSTINGER_VPS_PLAN.md](HOSTINGER_VPS_PLAN.md) (the "plan"). The plan says what and why; this file says what to type, in order. Files live in `scripts/vps/`. Status: **candidate, not yet reviewed by the Security auditor.** Steps up to hardening and the lock-down ran on a real server on 18 Dec (the notes in those steps come from that run); everything after them has not. Items marked `[verify]` are facts that could not be checked from this desk; check them live and fix the script, not the check.

Who does what: **O** = the owner clicks or types (never pasted into chat). **D** = DevOps (runs commands on the box through the owner's SSH key, or guides the owner). **A** = the Security auditor. **B** = Backend. **T** = Tester.

Rules that hold all day: no secret in chat, files, commits, shell history or logs; no customer data on the box before step 14; no step skipped because the previous one "looked fine"; if a check fails, stop and read it.

## Before the box exists

| # | Who | What | Done when |
|---|---|---|---|
| P1 | B | Ship **B-1 and B-2** (required `ORIGIN_LOCK_EDGE`, `cloudflare` mode checks, refuse non-empty `TRUSTED_PROXY_IPS`) and **B-8** (ledger export and load commands; the paths the scripts expect are `server/dist/server/erasureLedger.js export` and `... load`, overridable in `/etc/sks/backup.conf`). | On main, tested |
| P2 | B | **B-9 (done by Backend, `e0090ed`): `prisma` is now a production dependency**, so `node_modules/prisma/build/index.js` survives `npm prune --omit=dev`. Its Linux **schema engine** is fetched by the install scripts of `prisma` and `@prisma/engines`, so CI must run plain `npm ci` (never `--ignore-scripts`); `make-release.mjs` **fails** if `node_modules/@prisma/engines/schema-engine-debian-openssl-3.0.x` is missing, and `sks-deploy-root` makes exactly that one path executable (never in bulk; the auditor's second option). Prisma 7.10.1 ships both a native schema engine (fetched by `@prisma/engines`' postinstall) and `schema_engine_bg.wasm`: **staging proves which one `migrate deploy` uses** [verify]. Record the archive size (cap 200 MB; `make-release` fails above it). `[verify]` on staging that `prisma migrate deploy` runs from the release (engine name for Ubuntu 24.04 and anything else it needs at run time). | `make-release` passes on the CI runner; staging migrates |
| P3 | O | Render: add `ORIGIN_LOCK_EDGE=vercel` (plan 10.0) **before** the edge release (B-1) ships. A missing value makes that release fail to start; Render keeps the old version serving, so the site stays up. | Owner confirms |
| P4 | D | Run `scripts/vps/selftest.sh` on a Linux machine with `shellcheck` installed (or in CI). Fix everything it reports. | All PASS, shellcheck runs |
| P5 | A | Review `scripts/vps/` and `.github/workflows/release-vps.yml`. | Verdict recorded |
| P6 | O | Hostname-first (plan 10.0) is done on today's stack: `<zone>` is Active in Cloudflare after the **zone onboarding checklist** (plan 10.0: list every record first; keep every existing record DNS-only; check CAA and DNSSEC; test mail both ways; apex site still loads; 2FA and DNS change notifications on, zone-wide HSTS off; **last**, DNSSEC ON with its DS at the registrar (owner permission; any future name-server move removes the DS first); tell whoever runs the zone's other services before the change), and `<host>` serves the shop. Every site host stays one label under its zone. A later zone gets the same checklist and its own Access, WAF, rate and lock-header rules ("repeat for each new zone"). | Checklist ticked; the **zone hygiene checklist** (plan 10.0) is ticked: mail locked down before the hostname switch, apex and `www` under the owner's control before live payments |
| P7 | O | Secure the Hostinger account (plan 11, item 1). | Own password, shop mailbox, email codes and new-device verification on; the authenticator is re-offered before live payments (HM-H4) |

## The admin key (VB-M1)

The key is `~/.ssh/sks_vps_ed25519` on the owner's PC; its public half is `scripts/vps/admin-keys.pub` (fingerprint `SHA256:81Zlt7yCvYEq54b3MB+ZvmCy0u7QCAFV7Hkx8+bjLUY`; the owner can print it with `ssh-keygen -l -f ~/.ssh/sks_vps_ed25519.pub`).
- The private key stays on that PC only, **with a passphrase that only the owner knows** (the owner adds it with `ssh-keygen -p`; the public key and `admin-keys.pub` do not change). It never goes in chat, in files, or in the repo. Nobody reads, copies or prints the private file.
- **Never `ssh-add` it on Windows**: the Windows ssh-agent keeps keys across reboots. Keep that service Disabled.
- Agents use the key only in a Terminal tab where **the owner types the passphrase, with the owner present**.
- `harden-host.sh` prints the fingerprint of the key it is about to install and asks the owner to confirm it matches; `--expect-fingerprint SHA256:...` makes it check by itself.

## Account gate and reinstall (HM-H1, High): the first steps of the day

The Hostinger account (and the mailbox that receives its codes) gates the first login, any secret and any customer data. **Nothing is done on the box, including the Monarx inventory and the first SSH login, until the six looks and step 0 are clear and steps 1 to 5 are done.** A box that existed before the gate cleared is treated as untrusted and is reinstalled.

**The sitting starts with six look-only screenshots (hPanel; nothing is clicked, changed or deleted in this part).** The owner sends each one (nothing secret shows in them):
- **L0.** Account settings and the 2-step page: the account email is the **shop mailbox**, **email codes are ON**, **new-device verification is ON**.
- **L1.** Account sharing, "Give access": **nobody**.
- **L2.** Account-level **SSH keys**: only `sks-vps-admin`, or empty.
- **L3.** **Post-install scripts**: none.
- **L4.** **API tokens**: none.
- **L5.** **Snapshots and backups** and the **firewall**: just noted (what exists, with dates); an old one is **never restored**.

For L1 to L4, anything unexpected: write down its **name and date**, tell the master, then revoke. **An unknown key, script or token created on 17 or 18 Dec is CRITICAL:** stop and tell the master before touching anything, so it is recorded. Then steps 0 to 7.

0. **O, account gate (HM-H1):** Hostinger signs in with **its own password and no social (Google) login linked** (the account once had no password of its own, only a linked Google login); the password is new, all other sessions are signed out, and the account email is the shop mailbox with email codes and new-device verification on. **HM-H4 (Medium, owner-accepted, auditor 3c022c7): there is no authenticator on the account for now.** Re-offer the authenticator **before live payments on the VPS and before a second shop**.
   - **Every other account that signs in or recovers with the old mailbox gets the same check (HM-H3; it does NOT block the reinstall, auditor).** Timing: **GitHub** today, separately, not a gate; **Cloudflare** (it runs the zone) before the hostname flip and the first app deploy; **Render and Vercel** before live payments; **Razorpay** before the new test keys (HIGH now, auditor b963ed0) and as a hard gate before live payments (plan 10.0a); the domain company is Hostinger itself, done once the account email is the shop mailbox. Backup codes belong with the later authenticator re-offer.
   - **Before live payments** (moved there by the auditor, e15e819): the owner searches the old mailbox's **All Mail, Spam and Trash** for Hostinger codes and for reset or new-login mails they did not trigger.
   - D waits for the master's word.
1. **O, before reinstalling:** act on what L2 and L3 showed: delete any unknown account-level SSH key or post-install script (both carry into a reinstall), after telling the master. **ANY sign of use by someone else (an unknown key, script or token, a code or reset mail nobody asked for, an unknown session or login) is an incident: stop and tell the master before deleting anything, so it is recorded.**
2. **O, reinstall:** the plain **Ubuntu 24.04** template, **only the owner's key** (`SHA256:81Zlt7y...`, see the admin key section), and a **NEW root password** from the owner's password manager, never typed in chat. **Monarx is the owner's choice again on the form.** Fresh image, not a restore.
   - **The wizard's Next after the final tick starts the install, so that tick is the last click:** have the password ready and saved first.
   - **Hostinger emails a root password after a reinstall (18 Dec).** Treat that mail as a stale credential and delete it after the sitting.
   - **hPanel's "Change Root Password" can silently not reach the box (18 Dec, LOW, provider).** Never trust it. Set the password on the box with `passwd` over the first SSH session, then prove it: `stat -c '%n c=%z' /etc/shadow` must show a change time after the first login, and `journalctl -t passwd` shows "password changed for root". The password is typed only at that prompt and saved in the owner's password manager.
3. **Never restore a snapshot or backup taken before the reinstall.**
4. **O:** attach the **firewall** (TCP 22 only, IPv4 and IPv6), then take the **`fresh-ubuntu` snapshot**. If the Monarx install makes screens busy, wait (it can take up to 60 minutes). **What a snapshot is here (owner's decision, 18 Dec):** a short undo point, not a backup. hPanel keeps **one** snapshot at a time (a new one replaces it) and it **expires the next day**. Take one right before each big change. OS recovery is a reinstall plus the scripts in this repo; data recovery is the B2 backups once they run. No paid hPanel backup add-on.
5. **O, "VPS ready":** read the host key fingerprint in hPanel's **browser terminal** (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`) and send it with the overview screenshot. A host key fingerprint is not secret.
6. **D with the owner, first SSH in the Terminal tab:** pin the key type so a different key type cannot be explained away: `ssh -o HostKeyAlgorithms=ssh-ed25519 -i $HOME\.ssh\sks_vps_ed25519 root@<server address from hPanel>`. Compare the fingerprint it shows with the one from step 5; **never accept it blind**. The accepted line becomes `VPS_KNOWN_HOSTS`.
   - **The login-time rule (18 Dec).** sshd waits **120 seconds** for a login to finish before the lock-down and only **20 seconds** after it (`LoginGraceTime`). A passphrase prompt left waiting that long ends with `Connection closed by <host> port 22`, which is harmless (no failed password) but wastes a try. So **copy the key passphrase from the password manager BEFORE the command starts**, have the Terminal tab in front, start the command, paste, press Enter. One try at a time.
   - **Count tries.** The box applies `ufw limit 22/tcp` (6 new connections in 30 seconds from one address) and fail2ban (4 failures in 10 minutes bans the address for an hour, and the ban also cuts open sessions). Do not repeat a failing login in a hurry; wait 10 minutes.
   - **Pasting into an SSH tab:** paste blocks flush-left (an indented `EOF` never ends a heredoc), and a long block is one paste.
   - **hPanel's browser terminal** logs in as root with a temporary key added by the hPanel guest agent. It works before the lock-down and stops working after it (`AllowUsers` excludes root). That is expected.
7. **D, before the inventory (auditor c009efe):** prove which keys can log in, in two read-only parts (fingerprints and sshd settings only, no secrets). (a) the loop in the block below, over EVERY home in `getent passwd` (`/root` included; no shell filter, because a key for a `nologin` user still allows `ssh -N` port forwarding, auditor 7df9a2b) and both file names. When pasting, send the lines flush-left: an indented `EOF` never ends the heredoc. (b) `sudo sshd -T -C user=root,host=localhost,addr=127.0.0.1 | grep -Ei '^(authorizedkeysfile|authorizedkeyscommand|authorizedprincipalsfile|trustedusercakeys|hostbasedauthentication) '` (`-C` makes sshd apply any `Match` block for root, which plain `-T` hides; the extra words catch certificate and host-based logins that never touch `authorized_keys`). Expected: only `/root/.ssh/authorized_keys` exists, with only `SHA256:81Zlt7yCvYEq54b3MB+ZvmCy0u7QCAFV7Hkx8+bjLUY`; `authorizedkeysfile .ssh/authorized_keys .ssh/authorized_keys2` (Ubuntu's default, which is why the `authorized_keys2` names are in the loop); `authorizedkeyscommand none`; `authorizedprincipalsfile none`; `trustedusercakeys none`; `hostbasedauthentication no`. Anything else (another file or key, a changed file list, a command): stop and tell the master.

   ```bash
   sudo bash <<'EOF'
   getent passwd | awk -F: '{print $6}' | sort -u | while read -r h; do
     for n in authorized_keys authorized_keys2; do
       f="$h/.ssh/$n"; [ -f "$f" ] && { echo "-- $f"; ssh-keygen -lf "$f"; }
     done
   done
   EOF
   ```
   (c) **Prove nobody else logged in since the reinstall (auditor 6866f07).** Root password SSH may have been open to the internet from the reinstall until now. In the same session, after (a) and (b): `sudo journalctl --list-boots --no-pager`, `sudo journalctl -t sshd -t sshd-session --no-pager | grep 'Accepted '` and `sudo grep 'Accepted ' /var/log/auth.log` (skip the last if the file does not exist). Expected: only `Accepted publickey for root from <owner IP> ... ED25519 SHA256:81Zlt7yCvYEq54b3MB+ZvmCy0u7QCAFV7Hkx8+bjLUY`, one per SSH connection the owner made this sitting, in both sources. Any `Accepted password`, any other key or any other address: stop, CRITICAL, tell the master. Lines from `169.254.0.1` (the hPanel side) are also a stop: send only the time, method and key fingerprint. In notes write `<owner IP>`, never the address.
8. **D:** `scripts/vps/monarx-inventory.sh` from the cleared commit, then hardening.

**One sitting (HM-H1):** from the reinstall until hardening finishes, the template's sshd may still accept root password logins. So steps 6 to 8 (first SSH, key proof, inventory, hardening) happen in **one sitting, never overnight between the inventory and the hardening**. Plan for about **90 minutes** with the owner at the Terminal tab: first connection and fingerprint check about 10 minutes, inventory about 5 minutes (it samples for 60 seconds) plus reading the output, and the hardening run about 30 to 45 minutes including the package installs and the owner confirming the key fingerprint. If the inventory shows a failing Monarx condition (plan section 3.1), the decision on it is taken inside the same sitting or the hardening is finished first and the shop secrets wait. `[verify]` the real duration on the day.

## Buy and first login (O, with D beside)

If the box already exists, the account gate section above comes first; the steps below then happen in the same order as in it.

1. **O:** buy **VPS KVM 2**, Ubuntu 24.04, nearest data centre. Nothing else in the cart (no mail, no extra backup add-on without asking).
2. **O:** in hPanel, VPS, **SSH keys**: add the public key from `scripts/vps/admin-keys.pub` (the key named `sks-vps-admin`). The private half stays on this PC and is never sent anywhere.
   **Wait, nothing is wrong:** Monarx's install can take up to 60 minutes and blocks VPS management meanwhile. If the Firewall or Snapshot screen is busy, wait and try again.
3. **O:** in hPanel, VPS, **Firewall**: create a rule set that allows **TCP 22 only** (IPv4 and IPv6) and drops everything else; attach it to the server. `[verify]` the screens and whether IPv6 is covered; if not, the box firewall (step 5) still blocks it.
4. **O:** take a **snapshot** in hPanel (name it `fresh-ubuntu`). `[verify]` where snapshots live and how many are kept.
5. **D:** first login as root with the key. `[verify]` how hPanel's browser terminal logs in; the SSH key is the preferred path.

   ```powershell
   ssh -o HostKeyAlgorithms=ssh-ed25519 -i $HOME\.ssh\sks_vps_ed25519 root@<server address from hPanel>
   ```
   Check the host key fingerprint against the fingerprint the owner read in the browser terminal (gate step 5), then write it down (it becomes `VPS_KNOWN_HOSTS`).

**Superseded by the gate above (HM-H1):** the reinstall is no longer conditional; it is the first step of the day.

**Monarx (owner's choice, 18 Dec: kept on).** Run `sudo scripts/vps/monarx-inventory.sh` at first login, read-only, with the owner present, and check each condition in plan section 3.1. If condition 1 or 3 cannot be met, Monarx comes off before ANY shop secret goes on the box (removing it needs the owner's yes). **What the 18 Dec inventory showed (LOW, provider; detail in plan section 3.1):** hPanel's own provisioning installs Monarx on the fresh box, it runs as root without a systemd sandbox, and a root cron (`/etc/cron.d/monarx-update`, Wednesdays) runs `apt-get install` from `repository.monarx.com` every week. Its configuration states no scan scope, so condition 3 stays open until shops exist.

**SC-M1 look (auditor; at the START of the next owner sitting, before the first shop secret is written).** Two pastes through the `sksadmin` session, flush-left, one at a time. Part A only reads and prints names, paths and public key fingerprints (secret-looking lines are filtered out by name). Part B writes four harmless canary files and is the only part that changes anything; run it only with the auditor's go.

Part A, read-only (the Monarx apt key fingerprint and what the agent touches):

```bash
sudo bash <<'EOF'
echo "== 1 apt sources that mention monarx =="
grep -rn -i monarx /etc/apt/sources.list /etc/apt/sources.list.d/ 2>/dev/null | cut -c1-240
echo "== 2 key files (public data): fingerprints of every key apt trusts here =="
named="$(grep -rhi 'signed-by' /etc/apt/sources.list /etc/apt/sources.list.d/ 2>/dev/null | sed -nE 's/.*[Ss]igned-[Bb]y[=: ]+([^] ]+).*/\1/p' | sort -u)"
export GNUPGHOME="$(mktemp -d)"
for f in ${named} /etc/apt/trusted.gpg.d/* /etc/apt/keyrings/* /usr/share/keyrings/*monarx*; do
  [ -f "$f" ] || continue
  echo "-- $f"; gpg --show-keys --with-fingerprint --keyid-format long "$f" 2>&1 | grep -E '^(pub|uid|[[:space:]]+[0-9A-F ]{20,})'
done
rm -rf "$GNUPGHOME"
echo "== 3 its active (uncommented) config lines; secret-looking names left out =="
grep -nE '^[^;#[:space:]]' /etc/monarx-agent.conf | grep -viE 'key|token|secret|pass|license|auth' | cut -c1-200
echo "== 4 files it owns (names only) =="; ls -la /etc/monarx* /var/lib/monarx-agent 2>/dev/null
echo "== 5 its recent log lines (secret-looking lines left out) =="
{ journalctl -u monarx-agent --no-pager -n 40 -o short-iso 2>/dev/null; tail -n 40 /var/log/monarx-agent.log 2>/dev/null; } | grep -viE 'key|token|secret|pass|license|auth' | cut -c1-220
echo "== 6 files the agent has open, 4 looks 15 s apart (paths only, counted) =="
for i in 1 2 3 4; do
  ls -l /proc/$(pgrep -x monarx-agent | head -n1)/fd 2>/dev/null | awk '/->/ {print $NF}' | grep -vE '^(socket|anon_inode|pipe):'
  sleep 15
done | sort | uniq -c | sort -rn | head -30
echo "== done =="
EOF
```

Part B, canary files (only with the auditor's go, **one-way evidence only**; the files hold the words "not a secret"): the agent's scope is not stated in its configuration, so this tests it by reading. Each canary gets an access time in 2020; if Monarx (or anything) reads the file later, the access time moves. Run it **once the shop folders exist and before the first shop secret is written**. Absent folders are skipped. It works only while the root filesystem is not mounted `noatime` (the first command prints the options; Ubuntu's default `relatime` does move a 2020 access time on the first read). Two **positive controls** sit where any scanner would look (`/tmp` and `/root`), so a quiet result can be told from "no scan happened".

```bash
sudo bash <<'EOF'
findmnt -no OPTIONS / | tr ',' '\n' | grep -E '^(noatime|relatime|strictatime)$'
for d in /etc/sks /var/lib/sks /var/backups/sks-predeploy /home/sksadmin /tmp /root; do
  [ -d "$d" ] || { echo "skip $d (absent)"; continue; }
  case "$d" in /tmp|/root) f="$d/.sks-scope-control" ;; *) f="$d/.sks-scope-canary" ;; esac
  printf 'not a secret: scope canary\n' > "$f"; chmod 600 "$f"; touch -a -d '2020-01-01 00:00:00' "$f"
  stat -c '%n  atime=%x' "$f"
done
EOF
```

Read the result at least a day later (a scan may run only now and then): `sudo stat -c '%n  atime=%x' /etc/sks/.sks-scope-canary /var/lib/sks/.sks-scope-canary /var/backups/sks-predeploy/.sks-scope-canary /home/sksadmin/.sks-scope-canary /tmp/.sks-scope-control /root/.sks-scope-control` (`stat` does not change the access time; `sks-predeploy-clean` uses `-mtime`, so the canary survives and its `find` does not touch the access time). Reading it:
1. **Controls moved, protected canaries still 2020:** "scanned, protected paths not read so far". Still **not** proof of scope (the agent may read as root without updating access times, or scan only on a file change).
2. **Nothing moved:** "no scan observed". It says nothing about scope.
3. **A protected canary moved:** attribute it to Monarx **only if none of our own jobs or people read that path in the window** (no `sks-deploy`, hostcheck, backup or `monarx-inventory` content read, no `grep -r` by an operator). If none did, Monarx comes off before any shop secret, with the owner's yes.
4. Afterwards remove every canary and control by its full path with `sudo rm -f`.

**Decision rule (plan 3.1, condition 3 is "verified on the box"):** with no stated scope, condition 3 stays **unproven even if the canaries are quiet**. So before the first shop secret Monarx comes off **unless the scope is stated** (Monarx or Hostinger documents or support, or an explicit scope plus exclusions in its configuration) **and verified**. The owner chooses. The Monarx weekly cron stays as it is until the owner and the auditor decide it together with this look.

## Build the host (D)

6. **Copy the repo folder** `scripts/vps` to the box (`scp -r`), then on the box:
   ```bash
   cd scripts/vps && sudo ./harden-host.sh --dry-run     # read what it will change (no longer aborts at step 2 on a fresh box, d8f174a; steps 3 to 9 of the preview are [verify])
   sudo ./harden-host.sh                                  # prints the admin key's fingerprint and asks you to confirm it; then users, packages, ufw, fail2ban, updates, time, journald, sysctl
   ```
   Unattended form used on 18 Dec, pinned to the fingerprint the owner's own login showed: `sudo ./harden-host.sh --yes --expect-fingerprint SHA256:81Zlt7yCvYEq54b3MB+ZvmCy0u7QCAFV7Hkx8+bjLUY > /root/harden-apply.log 2>&1 < /dev/null`. It ended in well under a minute (apt had little to do), not the 30 to 45 minutes planned. Read the log: no `ERROR`, nine step lines.
   It creates `sksadmin` (your key), `deploy`, `sks-unpack`, `sks-migrate`, `cloudflared`, and the spool folder. SSH is **not** locked yet.
7. **Second session test (never skip).** Open a **new** terminal and log in as `sksadmin` with the key, run `sudo -n true`. Only when both work:
   ```bash
   sudo ./harden-host.sh --lock-ssh                       # asks you to type yes; root and password logins go off
   ```
   Then open a **third** session as `sksadmin` to prove SSH still lets you in, before closing anything; run `sudo /root/vps/harden-host.sh --check` through it (or `sudo ./harden-host.sh --check` from the script folder). If it fails, the first session is still open: restore with `sudo rm /etc/ssh/sshd_config.d/10-sks.conf && sudo systemctl reload ssh`.
   **Then prove the refusals from the owner's PC, one try each, at least 60 seconds apart** (a repeat only after 10 minutes): (1) `ssh -o BatchMode=yes -o PubkeyAuthentication=no -o PreferredAuthentications=password,keyboard-interactive sksadmin@<host> true` must end exactly `Permission denied (publickey).` (`BatchMode` already suppresses any prompt, so the evidence is the list of methods in the parentheses: `password` or `keyboard-interactive` inside them is a FAIL); (2) `ssh -v -o BatchMode=yes -o IdentitiesOnly=yes -o PreferredAuthentications=publickey -i <admin key> root@<host> true` must offer the key and then end `Permission denied (publickey).` (root is refused even with the right key; the `-v` lines "Offering public key" and "Authentications that can continue: publickey" are the evidence).
   **Break-glass if every session is gone:** hPanel **recovery mode** (`[verify]` on the day: the disk is mounted so `/etc/ssh/sshd_config.d/10-sks.conf` can be removed; not tried on 18 Dec), or reinstall and run the scripts again. **After any break-glass (`10-sks.conf` removed), run `harden-host.sh --lock-ssh`, `--check` and the two refusal proofs before leaving the box:** removing that file brings back the cloud image's `PasswordAuthentication yes` and root login, i.e. root password SSH open to the internet. **Not** "reset root password" (it can silently not reach the box, and root login is off anyway). The browser terminal is not a way back in after the lock-down.
   **Before the lock, a root session that stays open for the whole proof** is the safety net; close it with `exit` only after the refusals have passed and before the final snapshot.
8. **Install Node (operator downloads, script verifies).** On this PC, download `node-v24.22.1-linux-x64.tar.xz`, `SHASUMS256.txt`, `SHASUMS256.txt.sig` and the Node project's release keyring, from the Node project's own site, and compare the signing key fingerprints with the project's published list `[verify]`. Copy them to the box, then:
   ```bash
   sudo ./install-node.sh node-v24.22.1-linux-x64.tar.xz SHASUMS256.txt SHASUMS256.txt.sig release-keyring.gpg
   ```
9. **Install the scripts, units and firewall rules:**
   ```bash
   sudo ./install.sh --dry-run && sudo ./install.sh
   sudo sed -i 's#^GITHUB_REPO=.*#GITHUB_REPO=<owner>/<repository>#' /etc/sks/deploy.conf
   ```
   `install.sh` validates the nftables rules before loading them (`nft -c`).
10. **PostgreSQL:** `sudo sks-db-init`. It sets localhost-only, SCRAM, and a `pg_hba` that rejects anything not named.
11. **First shop (staging).** Staging must run with `NODE_ENV=production` (the manifest sets it; do not override it), or the `cloudflare` start-up checks prove nothing (OE-I1):
    ```bash
    sudo sks-new-shop sksstaging 3101         # a shop name is lowercase letters and digits only (no dashes)
    ```
    It creates the Linux user (uid = port), folders, the database and its two roles, and prints the owner's Cloudflare clicks.
12. **Acceptance:** `sudo sks-harden-host --check` must print **All checks passed**. Then record `systemd-analyze security sks@<shop>` (target: score under 2.5 `[verify]`) and the output of `ss -ltnp` (only 22 public).

## Cloudflare and keys (O types, D guides)

13. **O:** Cloudflare, Zero Trust, **Tunnels**: create a tunnel, copy the token. On the box, as the owner at a terminal:
    ```bash
    sudo sks-set-env --tunnel          # hidden prompt
    sudo systemctl enable --now sks-cloudflared
    ```
    `[verify]` the `cloudflared` binary install (operator downloads, checks its checksum, copies to `/usr/local/bin`) and that the installed version **accepts `--token-file`** (the unit passes `--token-file %d/token`, the unit's credentials folder). If it does not, change the unit; never put the token on the command line.
14. **O:** in the tunnel, add a **public hostname** `<shop-label>-staging.<zone>` to `http://127.0.0.1:<port>`, and a Cloudflare **Request Header Transform Rule** for that hostname that sets `X-SKS-Origin-Lock` to the lock secret from the next step. Plan 2.3 has the rule wording.
15. **O:** run the guided prompt. It shows the generated lock secret **once**; paste it into the Cloudflare rule, press Enter, the screen clears:
    ```bash
    sudo sks-set-env <shop>
    ```
    It stops on any value that does not match its pattern, refuses names that are not in `env.manifest`, and sets `ORIGIN_LOCK_EDGE=cloudflare` itself. Save every value in the password manager.
16. **O (backups):** create the bucket and a **write-only** key `[verify: the provider supports write-only keys]`, and make **two age key pairs** on two different machines (`age-keygen`); the private halves stay offline. Then `sudo sks-set-env --backup` (public keys only). Also `sudo sks-set-env --heartbeat` with the monitor's URL.

## First deploy and the staging tests

17. **D:** set up the GitHub side (owner approves each click) `[verify]` that each environment really enforces this: environments `staging` and `production`, each **allowing main only**, **requiring a reviewer** (the owner), and **preventing self-review**. **The reviewer checks the commit SHA in the run before approving**, because any older commit on main can be deployed; each environment holds the secret `VPS_DEPLOY_KEY` (a **new** ed25519 key made for CI; its public half goes on the box below), and the variables `VPS_HOST` and `VPS_KNOWN_HOSTS`. Repository variables `VPS_VITE_ENV_STAGING` and `VPS_VITE_ENV_PRODUCTION` hold the public `VITE_*` lines (no secrets).
    ```bash
    sudo ./harden-host.sh --deploy-pubkey ci-key.pub     # writes the key with "restrict"; the forced command is in sshd
    ```
18. **Run the workflow** "Release to VPS" (shop, environment, optional commit). The owner approves the deploy job. The box then: checks the commit is on main, lists and unpacks the archive in a sandbox, verifies every hash, installs it read-only, takes a dump if migrations are pending, migrates as `sks-migrate`, flips the symlink, restarts, and gates on `/health/ready`. A failed gate flips back by itself.
19. **Gate by hand:** `sudo sks-gate <shop>`; then `sudo journalctl -u sks@<shop> -n 50` and look for `erasure_ledger reapplied=`.
20. **A and T:** the attack test and full run of plan 10.1 step 3 against staging. Critical and High findings are fixed and retested before anything else.
20a. **Payments on staging (after the payments go-live release):** run `sudo sks-set-env <shop> --only RAZORPAY_WEBHOOK_SECRET` at a terminal. The secret is shown **once**; **the owner copies it straight from the terminal into the webhook settings of Razorpay's Test Mode dashboard, never into chat**, then presses Enter and the screen clears. Staging has its **own** lock secret (never copy an env file between staging and production). Cloudflare: the rate-limit rule and the Access app skip exactly `POST /api/v1/webhooks/razorpay`; check whether the managed WAF needs a narrow skip for that exact path and method too `[verify]`. `[verify]` Razorpay's webhook delivery log shows **2xx** for the staging events through Cloudflare. **Generated secrets get their own run:** after the first full run, make or rotate the lock or webhook secret only with `sudo sks-set-env <shop> --only NAME`, never mixed with other edits; if the gate fails, the previous file comes back and the script names each secret whose new value was not kept (put the old value back where it was pasted, or run `--only NAME` again). The reconciler timer needs no manual step: after a clean gate `sks-set-env` enables it for `staging`, `live` and `closing` and disables it for `off`. `[verify]` the script path `server/dist/server/reconcilePayments.js` that `--once` runs one tick and exits 0, and that it exits 0 at once when checkout is off.
20b. **Reconciler timer proof (TM-L1; our only real systemd test, since nothing here runs systemd).** Straight after the first `enable --now` (the first switch to staging): `systemctl list-timers 'sks-reconcile@*'` shows a **NEXT** time for the shop, and within about **4 minutes** `systemctl status sks-reconcile@<shop>` shows one **finished pass** (the 1-minute start also gets the timer's random delay of up to 60 s, so the first pass can land about 2.5 minutes after the enable, plus the pass time itself) (exit 0; with the checkout off, `payment_reconcile skipped mode=off` also counts, but then the timer should not be enabled at all). Anything else: stop and tell the master.
21. **Backup drill (plan 7.5).** First the **Backblaze B2 checklist** (section below) must be done and checked. `[verify]` first that a **second upload with the same object name makes a NEW version** (B2 always versions; it does not fail and does not overwrite), and that **the first, locked version is still retrievable with the read key** (try it by hand with a throwaway file and the write-only key); if the first version is gone, the bucket's Object Lock is not working and no real backup is trusted. `sudo systemctl start sks-backup@<shop>`; fetch the objects with the **read** key from a different machine; decrypt on the operator's machine; restore into a disposable database with
    ```bash
    age --decrypt -i operator.key <shop>-<time>.dump.age | sudo sks-restore <shop> <disposable name>
    ```
    and confirm `reapplied=<n>` with n of at least 1 on a fixture that includes a deletion. Time it.

## Backblaze B2 backup bucket checklist (O2; owner makes, DevOps and the auditor check, all before the first backup)

Provider: **Backblaze B2** through its S3-compatible endpoint (`https://s3.<region>.backblazeb2.com`). Prices and limits `[verify]` on the day. Every step marked `[verify]` is proved with the real key on the staging box, not assumed. What B2's documents say, which shapes this list: a key with `writeFiles` **can hide files** (`b2_hide_file`, and an S3 `DeleteObject` without a version id makes a hide marker) `[verify with the key]`; hiding leaves the old versions in place; **lifecycle rules do not delete a version that is under Object Lock**, and the protection counts from **upload**, not from hiding.

**1. Account**
- The B2 login uses the **shop mailbox with 2-step and an authenticator app, and no social (Google) login** (the HM-H1 lesson).
- The **master application key is never on the server** and never in chat or a file.
- **Caps & Alerts** (storage and transactions) go to the shop mailbox. An add-only key can still upload junk, and Object Lock keeps it for the whole retention, so the cap is the brake.
- Record the **bucket region** here once chosen: `<region>`.

**2. Bucket**
- **Private**, with **Object Lock in COMPLIANCE mode** from creation (governance mode can be bypassed by any key with `bypassGovernance`). `[verify]` whether Object Lock can be added to an existing bucket (assume it cannot).
- A **modest default retention of about 30 days**, because compliance mode cannot be shortened. Every dump is kept 30 days and every kept dump is locked (lock = keep, no unlocked window; plan 7.3).
- **Lifecycle:** upload to hide at the retention age, hide to delete after **1 day**.

**3. One application key per shop**, owner-made, **restricted to this one bucket and to that shop's name prefix `<shop>/`**, capability **`writeFiles` only** (no `deleteFiles`, `listFiles`, `readFiles`, `listBuckets`). The web screen may offer only bucket restriction and "Write Only"; if it cannot set the name prefix, the owner creates the key with Backblaze's command-line tool or API on their own machine `[verify]`. The key id and secret are typed **only into the server's hidden prompt** (`sudo sks-set-env --backup`). **Today the scripts hold ONE key and ONE `[sksbackup]` remote for all shops**; with a single shop that key restricted to its prefix works as is (the upload path is `<remote>/<shop>/...`). A per-shop remote and key is code work before a second shop is added (plan 12, O10).

**4. Prove it with the REAL shop key** (a throwaway file name, never a real backup name). All `[verify]`:
- (a) A **single** upload and a **multipart** upload at real backup size, inside `<shop>/`, succeed (`sks-backup` uses `rclone copyto --immutable --no-check-dest --s3-no-head`, and the config has `no_check_bucket = true`).
- (b) An upload **outside** the prefix fails.
- (c) **List, get/head, delete by version id, put-retention, legal hold, and bucket settings or lifecycle changes** all fail.
- (d) An upload that sends a **shorter retention, or none**, still stores the default retention. Check it with the read key.
- (e) The key listing (Backblaze's command-line tool, owner's machine) shows **exactly `writeFiles` plus the bucket plus the prefix**.
- (f) **Hiding:** a `DeleteObject` without a version id either succeeds (a hide marker) or is refused. If it succeeds, show that the hidden version can still be **restored (un-hidden) with the owner's key after the lifecycle's delete day** and that the monitor in step 6 notices a hidden newest backup. Fix the flags or the capability set if rclone needs a call the key cannot make.

**5. Restore (monthly drill, plan 7.4)**
- The **read key** (`listFiles` plus `readFiles`, this bucket only) is **never on the server**; it is used on the operator's machine and revoked or kept offline afterwards.
- The **age identity (private key) is offline, in two copies**; the server holds public keys only.
- The drill decrypts a backup and restores it into a **disposable** database (step 21).

**6. Detection**
- **At least weekly, from OFF the server** (owner's or operator's machine, read key): the newest backup is **under 6 hours old plus slack** (use 8) and is **not hidden**.
- `sks-hostcheck` flags a stale backup (8 hours) and a failed backup unit.

**7. Poisoning.** The age recipient is public, so whoever holds the add-only key can upload valid-looking encrypted junk. The restore therefore **picks by upload time and proves the dump restores** (the drill), and **after an incident, use a backup from before it**. Between backups, payment state can also be recovered from Razorpay.

**8. Privacy page (O8, plan 13):** name **Backblaze (B2)** wherever the privacy page lists processors, with the retention in this list.

Then run `sudo systemctl start sks-backup@<shop>` once by hand and check the object exists, its size, and that `hostcheck` stays quiet. The timer runs every 6 hours.

## Operator commands on a shop (OE-L2)

Some Backend commands are run by hand, not by the app. Never run them with values copied out of the env file.
- `provisionAdmin.ts` and `reconcilePayments.ts` read the **whole** environment. In production they need `ORIGIN_LOCK_EDGE` and, on `cloudflare`, the lock secret. Run them with the shop's full service settings: `sudo sks-task <shop> server/dist/server/provisionAdmin.js <args>` (the paths follow the build; check `server/dist/server/`). On Render, use Render's own settings.
- `db:import-catalog` (`importCatalog.ts`) runs `ALTER SEQUENCE "Product_id_seq" RESTART`, which needs the sequence's owner. **Run it with the owner role, never the app role:** `sudo sks-task <shop> --owner server/dist/server/importCatalog.js`. This uses `migrate.env` as a credential for that one command. The running app never sends DDL, so the DML-only role design holds.

## Pausing checkout (PG-M1)

One line, on the box: `sudo sks-set-env <shop> --only CHECKOUT_MODE`, answering **`closing`**. No new orders are taken, but the webhook, the quote sweep, the reconciler and refunds keep running, so the reconciler timer stays **enabled** in `closing`. **Never delete the Razorpay keys to pause**; they come out only after `closing` has drained (production refuses `off` while `RAZORPAY_KEY_ID` or `RAZORPAY_KEY_SECRET` is set).

**Leaving payments for good (PG2-L1):** only after `closing` has drained, run `sudo sks-set-env <shop> --leave-payments` at a terminal and type `DRAINED` when asked. It writes `CHECKOUT_MODE=off` and removes both Razorpay keys in one write, runs the gate, and (like every run) switches the reconciler timer to match the mode: disabled for `off`. It refuses to run from any mode but `closing`, and cannot be combined with other options. Never hand-edit the env file. `[verify]` on staging: closing, then `--leave-payments`, then the shop starts in `off`.

**Turning payments back on after leaving:** run a full `sudo sks-set-env <shop>` with `CHECKOUT_MODE` and both Razorpay keys in the same run (not `--only`); the timer follows the mode.

## After staging

**Gates before the hostname flip, new Razorpay test keys and live payments are listed in plan section 10.0a; none of them is skipped because staging passed.**

### The switch quiet time (VP-M7)

The old API must **stop running**, not only refuse requests: its WhatsApp sender, quote sweep and erasure sweep keep working while it answers 403, and keep-warm keeps waking it. Rows queued at the final dump would be sent twice, and both stacks could act on the same Razorpay payment link. So, **before the final dump**, in this order:
1. **O:** switch checkout off on the old stack (Backend confirms the exact flag).
2. **O:** GitHub, Actions, keep-warm, **Disable workflow** (or tell the master you are ready; it runs `gh workflow disable` for that workflow with your go).
3. **O:** Render, the service, **Suspend**. The shop's API is down from here until the DNS switch; that is why this is the quiet hour.
4. **D:** confirm Render shows Suspended and keep-warm shows disabled, then take the final dump.
Rotating Render's lock secret at the DNS switch stays as a second layer. Render is resumed only to run the reverse copy in a fallback.


Production follows plan 10.1 steps 4 to 8 (data-copy rehearsal, quiet time, DNS switch, fallback, retire). The scripts for those steps are the ones above: `sks-new-shop`, `sks-set-env`, `sks-restore`, `sks-gate`.

## If something goes wrong

| Symptom | Do this |
|---|---|
| Locked out of SSH after `--lock-ssh` | hPanel's **recovery mode** (remove `/etc/ssh/sshd_config.d/10-sks.conf`), or reinstall and re-run the scripts. The browser terminal does **not** work after the lock-down (root is not in `AllowUsers`), and "reset root password" is not a way in. **After any break-glass, run `harden-host.sh --lock-ssh`, `--check` and the two refusal proofs before leaving the box** (removing `10-sks.conf` re-opens root password SSH). |
| `Connection closed by <host> port 22` right after a passphrase prompt | The prompt waited longer than `LoginGraceTime` (120 s before the lock-down, 20 s after). Not a wrong passphrase. Copy the passphrase first, wait 5 minutes, try once. |
| The address is banned (every login refused, open sessions dropped) | fail2ban's one-hour ban. Wait it out, or use hPanel's recovery mode. Avoid it: the login-time rule and one try at a time (build step 7). |
| A deploy fails the gate | It rolls back by itself. Read `journalctl -u sks@<shop>` and the workflow log. Nothing else is needed. |
| A migration fails | The API does not start (P3009). Follow the migration recovery runbook; the pre-deploy dump is in `/var/backups/sks-predeploy/` (root-only, removed after 3 days). |
| `sks-set-env` ends with "did not pass the health gate" | It already put the previous env file back. Fix the value and run it again. |
| Hostcheck email from the monitor | `sudo sks-hostcheck` prints the problem list. |

## What the scripts will not do

They never download anything, never print a secret, never touch the private SSH key, and never run without root. `harden-host.sh --lock-ssh` is the only step that can cut your access; it asks first.
