# Hostinger VPS build day: step-by-step runbook

Companion to [HOSTINGER_VPS_PLAN.md](HOSTINGER_VPS_PLAN.md) (the "plan"). The plan says what and why; this file says what to type, in order. Files live in `scripts/vps/`. Status: **candidate, not yet reviewed by the Security auditor.** Nothing here has run against a real server. Items marked `[verify]` are facts that could not be checked from this desk; check them live and fix the script, not the check.

Who does what: **O** = the owner clicks or types (never pasted into chat). **D** = DevOps (runs commands on the box through the owner's SSH key, or guides the owner). **A** = the Security auditor. **B** = Backend. **T** = Tester.

Rules that hold all day: no secret in chat, files, commits, shell history or logs; no customer data on the box before step 14; no step skipped because the previous one "looked fine"; if a check fails, stop and read it.

## Before the box exists

| # | Who | What | Done when |
|---|---|---|---|
| P1 | B | Ship **B-1 and B-2** (required `ORIGIN_LOCK_EDGE`, `cloudflare` mode checks, refuse non-empty `TRUSTED_PROXY_IPS`) and **B-8** (ledger export and load commands; the paths the scripts expect are `server/dist/server/erasureLedger.js export` and `... load`, overridable in `/etc/sks/backup.conf`). | On main, tested |
| P2 | B | **B-9: move `prisma` from `devDependencies` to `dependencies`.** The release is built with `npm prune --omit=dev`, and the migrate step runs `node_modules/prisma/build/index.js`. `make-release.mjs` stops with a clear message if the file is missing. `[verify]` what else `prisma migrate deploy` needs at run time (engines, `@prisma/config`). | `make-release` passes on a real build |
| P3 | O | Render: add `ORIGIN_LOCK_EDGE=vercel` (plan 10.0) **before** the B-1 release goes live. | Owner confirms |
| P4 | D | Run `scripts/vps/selftest.sh` on a Linux machine with `shellcheck` installed (or in CI). Fix everything it reports. | All PASS, shellcheck runs |
| P5 | A | Review `scripts/vps/` and `.github/workflows/release-vps.yml`. | Verdict recorded |
| P6 | O | Hostname-first (plan 10.0) is done on today's stack. | Checklist ticked |
| P7 | O | Secure the Hostinger account (plan 11, item 1). | 2FA on, recovery codes on paper |

## Buy and first login (O, with D beside)

1. **O:** buy **VPS KVM 2**, Ubuntu 24.04, nearest data centre. Nothing else in the cart (no mail, no extra backup add-on without asking).
2. **O:** in hPanel, VPS, **SSH keys**: add the public key from `scripts/vps/admin-keys.pub` (the key named `sks-vps-admin`). The private half stays on this PC and is never sent anywhere.
3. **O:** in hPanel, VPS, **Firewall**: create a rule set that allows **TCP 22 only** (IPv4 and IPv6) and drops everything else; attach it to the server. `[verify]` the screens and whether IPv6 is covered; if not, the box firewall (step 5) still blocks it.
4. **O:** take a **snapshot** in hPanel (name it `fresh-ubuntu`). `[verify]` where snapshots live and how many are kept.
5. **D:** first login as root with the key. `[verify]` how hPanel's browser terminal logs in; the SSH key is the preferred path.

   ```powershell
   ssh -i $HOME\.ssh\sks_vps_ed25519 root@<server address from hPanel>
   ```
   Check the host key fingerprint against the one hPanel shows, then write it down (it becomes `VPS_KNOWN_HOSTS`).

## Build the host (D)

6. **Copy the repo folder** `scripts/vps` to the box (`scp -r`), then on the box:
   ```bash
   cd scripts/vps && sudo ./harden-host.sh --dry-run     # read what it will change
   sudo ./harden-host.sh                                  # users, packages, ufw, fail2ban, updates, time, journald, sysctl
   ```
   It creates `sksadmin` (your key), `deploy`, `sks-unpack`, `sks-migrate`, `cloudflared`, and the spool folder. SSH is **not** locked yet.
7. **Second session test (never skip).** Open a **new** terminal and log in as `sksadmin` with the key, run `sudo -n true`. Only when both work:
   ```bash
   sudo ./harden-host.sh --lock-ssh                       # asks you to type yes; root and password logins go off
   ```
   Then open a **third** session as `sksadmin` to prove SSH still lets you in, before closing anything. If it fails, the first session is still open: restore with `sudo rm /etc/ssh/sshd_config.d/10-sks.conf && sudo systemctl reload ssh`.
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
11. **First shop (staging):**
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
    `[verify]` the `cloudflared` binary install (operator downloads, checks its checksum, copies to `/usr/local/bin`) and the exact flag for a token file; adjust `systemd/sks-cloudflared.service` if the flag differs.
14. **O:** in the tunnel, add a **public hostname** `<shop-staging host>` to `http://127.0.0.1:<port>`, and a Cloudflare **Request Header Transform Rule** for that hostname that sets `X-SKS-Origin-Lock` to the lock secret from the next step. Plan 2.3 has the rule wording.
15. **O:** run the guided prompt. It shows the generated lock secret **once**; paste it into the Cloudflare rule, press Enter, the screen clears:
    ```bash
    sudo sks-set-env <shop>
    ```
    It stops on any value that does not match its pattern, refuses names that are not in `env.manifest`, and sets `ORIGIN_LOCK_EDGE=cloudflare` itself. Save every value in the password manager.
16. **O (backups):** create the bucket and a **write-only** key `[verify: the provider supports write-only keys]`, and make **two age key pairs** on two different machines (`age-keygen`); the private halves stay offline. Then `sudo sks-set-env --backup` (public keys only). Also `sudo sks-set-env --heartbeat` with the monitor's URL.

## First deploy and the staging tests

17. **D:** set up the GitHub side (owner approves each click): an environment `staging` and `production`, each limited to **main**, with the owner as required reviewer and self-approval blocked; per environment the secret `VPS_DEPLOY_KEY` (a **new** ed25519 key made for CI; its public half goes on the box below), and the variables `VPS_HOST` and `VPS_KNOWN_HOSTS`. Repository variables `VPS_VITE_ENV_STAGING` and `VPS_VITE_ENV_PRODUCTION` hold the public `VITE_*` lines (no secrets).
    ```bash
    sudo ./harden-host.sh --deploy-pubkey ci-key.pub     # writes the key with "restrict"; the forced command is in sshd
    ```
18. **Run the workflow** "Release to VPS" (shop, environment, optional commit). The owner approves the deploy job. The box then: checks the commit is on main, lists and unpacks the archive in a sandbox, verifies every hash, installs it read-only, takes a dump if migrations are pending, migrates as `sks-migrate`, flips the symlink, restarts, and gates on `/health/ready`. A failed gate flips back by itself.
19. **Gate by hand:** `sudo sks-gate <shop>`; then `sudo journalctl -u sks@<shop> -n 50` and look for `erasure_ledger reapplied=`.
20. **A and T:** the attack test and full run of plan 10.1 step 3 against staging. Critical and High findings are fixed and retested before anything else.
21. **Backup drill (plan 7.5):** `sudo systemctl start sks-backup@<shop>`; fetch the objects with the **read** key from a different machine; decrypt on the operator's machine; restore into a disposable database with
    ```bash
    age --decrypt -i operator.key <shop>-<time>.dump.age | sudo sks-restore <shop> <disposable name>
    ```
    and confirm `reapplied=<n>` with n of at least 1 on a fixture that includes a deletion. Time it.

## After staging

Production follows plan 10.1 steps 4 to 8 (data-copy rehearsal, quiet time, DNS switch, fallback, retire). The scripts for those steps are the ones above: `sks-new-shop`, `sks-set-env`, `sks-restore`, `sks-gate`.

## If something goes wrong

| Symptom | Do this |
|---|---|
| Locked out of SSH after `--lock-ssh` | Use hPanel's **browser terminal** (`[verify]` it still works with root login off), or restore the snapshot. |
| A deploy fails the gate | It rolls back by itself. Read `journalctl -u sks@<shop>` and the workflow log. Nothing else is needed. |
| A migration fails | The API does not start (P3009). Follow the migration recovery runbook; the pre-deploy dump is in `/var/backups/sks-predeploy/` (root-only, removed after 3 days). |
| `sks-set-env` ends with "did not pass the health gate" | It already put the previous env file back. Fix the value and run it again. |
| Hostcheck email from the monitor | `sudo sks-hostcheck` prints the problem list. |

## What the scripts will not do

They never download anything, never print a secret, never touch the private SSH key, and never run without root. `harden-host.sh --lock-ssh` is the only step that can cut your access; it asks first.
