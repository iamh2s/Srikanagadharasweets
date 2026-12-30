# Hostinger VPS move and security plan

Status: **revision 3, for the auditor's retest.** The auditor passed revision 2 (`88585af`, record `80c1337`). Revision 3 folds in VP-M7, VP-L8 to VP-L10, the owner's domain choice, and the edge-switch review items OE-L2 and OE-I1 (revision log at the end). Nothing is bought, installed or changed. Base: main `e434b02`.

This replaces the Cloud-plan route for the first shop. The Cloud guide on `codex/hostinger-deploy` (`docs/HOSTINGER_DEPLOYMENT.md`) stays as reference. Its MySQL line is parked, not deleted.

Placeholders used everywhere: `<shop>` (short lowercase name), `<zone>` (the owner's domain, added to Cloudflare), `<host>` (the shop's public hostname, `<shop-label>.<zone>`), `<port>` (the shop's local port). No real hostnames, addresses or secrets belong in this file. The real domain name and the owner's registrar steps live only in the owner's own notes.

## 0. Why a VPS, and the decisions in one table

Hostinger's answers (17 Dec) did not confirm Node 24.2 or newer, a 1-minute cron, database triggers (`log_bin_trust_function_creators`) or a separate system user per site. Cloud "Pro" gives 4 GB shared, 200 processes and no promise that an app runs continuously. Our API runs three loops inside the process (§6) and needs PostgreSQL. A VPS gives all of that and one root-owned place to harden.

Target: **Hostinger VPS KVM 2** (2 vCPU, 8 GB, 100 GB NVMe, Ubuntu 24.04). It later hosts 6 shops and 2 static sites.

| # | Decision | Recommendation | Why, in one line |
|---|---|---|---|
| D1 | Ingress | **Cloudflare Tunnel.** No inbound web ports. | Nothing to scan, no allowlist to keep fresh, no origin address to leak (§2). |
| D2 | Client address | **`CF-Connecting-IP`, trusted only on a request that carries the shop's signed lock header.** | The only address the app believes comes from Cloudflare, and only Cloudflare can attach both (§2.3). |
| D3 | Shop isolation | **One Linux user + one systemd service per shop**, sandboxed. No containers. | Same blast-radius cut with no root daemon, no images to pull, less memory (§4.1). |
| D4 | Same origin | The API serves the built storefront itself (`STOREFRONT_DIST`, already in `server/staticSite.ts`). | One origin, no Vercel (Hobby is non-commercial). |
| D5 | Database | PostgreSQL 16 on the same host, **localhost only**, one database and two roles per shop. | Keeps the tested stack. Roles stop one shop reading another (§4.3). |
| D6 | Secrets | **A guided prompt script on the VPS** with hidden input. No panel. | Smallest safe thing. Coolify-style panels hold every shop's secrets behind a web login (§5). |
| D7 | Background work | Keep the loops in the API process. systemd restarts it. No cron conversion. | One process per shop; two copies would double-send (§6). |
| D8 | Backups | Hostinger snapshots **plus** an encrypted `pg_dump` per shop every 6 hours to a bucket the server can write to but not delete from. | A hacked server cannot erase its own backups (§7). |
| D9 | Deploys | CI builds once; the VPS never runs `npm`. A forced command that only spools a file, one root script that validates everything, sandboxed extraction, a health gate, a symlink rollback. | No build tools or broad tokens on the production host (§9). |
| D10 | Switch | **Hostname first** on today's stack (§10.0), then staging subdomain, auditor attack test, Tester full run, data rehearsal, quiet time, DNS flip, old stack kept N days. | Reversible at every step (§10). |

Owner decisions still open are in §12. Everything the owner must do by hand is in §11.

## 1. Threat model

Method: the `agent-skills:security-and-hardening` process (boundaries, assets, STRIDE, abuse cases).

### 1.1 Assets

| Asset | Where | Worst case if lost or leaked |
|---|---|---|
| Customer personal data (names, phones, addresses, order lines) | PostgreSQL, backups | Privacy breach; erased people reappear after a restore if the ledger is lost |
| Payment path (Razorpay keys, webhook secret, order amounts) | Shop env file, `/api/v1/webhooks/razorpay` | Fake "paid" orders; refunds or payment links abused |
| Admin and Super Admin access | Firebase sign-in, `ORIGIN`/Turnstile, session cookies | Prices, coupons, delivery charges and customer data changed or deleted |
| Shop secrets (one set per shop) | `/etc/sks/<shop>/env` | One leaked file must cost one shop, not six |
| The VPS itself (root, SSH, Hostinger account) | Hostinger, SSH keys | Everything on the box |
| Backups | Off-server bucket | Silent theft, or loss of the only good copy |
| Availability of the shop | Tunnel, API, DB, Redis | Lost festival-season sales |

### 1.2 Trust boundaries

| # | Boundary | Untrusted side | Trusted side |
|---|---|---|---|
| B1 | Internet to Cloudflare | Visitors, bots, attackers | Cloudflare edge (our zone's rules) |
| B2 | Cloudflare to the VPS | Anything that is not our tunnel | `cloudflared` on the box, then the shop API on loopback |
| B3 | One shop to another on the same box | A compromised shop process or user | The other shops' files, ports, database |
| B4 | App to the database and Redis | A bug (injection, over-broad query) | Postgres roles with limited rights; Upstash per shop |
| B5 | CI to the VPS | A stolen CI token or a poisoned build | The deploy entry point |
| B6 | Operators and the owner to the VPS | A stolen laptop, a phished Hostinger login | Root and the env files |
| B7 | Third parties to us (Razorpay webhook, Firebase, WhatsApp) | Forged webhooks, replayed calls | Signature checks in the app |
| B8 | Backups to the outside | The bucket provider, a leaked bucket key | Encrypted blobs only |

### 1.3 STRIDE per boundary

| Boundary | S Spoofing | T Tampering | R Repudiation | I Info disclosure | D Denial of service | E Elevation |
|---|---|---|---|---|---|---|
| B1 | Fake client address headers sent by a visitor | Request smuggling, cache poisoning | n/a | Origin address found | Layer 7 floods | n/a |
| | Cloudflare overwrites `CF-Connecting-IP`; the lock header is set by our rule | Cache rules never cover `/api` | | No inbound ports, so no address to find | Cloudflare absorbs; app has a busy cap and rate limits | |
| B2 | Another Cloudflare customer or a local process calls the origin | Header injection past the edge | Request ID in every log line | Direct loopback call reads responses | Direct flood on loopback | A local user acts as the edge |
| | No inbound path; the app refuses requests without the secret header (403) | `read` deletes every forwarding header first | | Same | Same | Secret is in a 0600 file per shop; uid-only loopback rule (§2.4) |
| B3 | Shop A user connects to shop B's port | Shop A writes shop B's files | | Shop A reads shop B's env or DB | One shop eats all memory | Shared kernel, shared root |
| | Per-shop lock secret | Own user, read-only releases, `ProtectSystem=strict` | | 0600 files, DB `CONNECT` revoked from PUBLIC | `MemoryMax`, `TasksMax` per unit | `NoNewPrivileges`, empty capability set, patching |
| B4 | Stolen DB password used from elsewhere | Runtime role can drop tables | | Dump copied off | Connection exhaustion | Runtime role is DML-only |
| | Postgres on localhost only | Separate owner (DDL) and app (DML) roles | | Roles per database | Small pool per shop | |
| B5 | Attacker pushes a build | Poisoned artifact | Deploy log with the commit SHA | CI secrets leaked | n/a | Deploy key runs only one command |
| B6 | Password guessing, stolen key | Edited sshd config | Audit via journald, `last` | Keys on laptops | Account lockout | Keys only, no root login, 2FA on Hostinger |
| B7 | Forged webhook | Replay | Idempotent order updates | n/a | Webhook flood | Signature check; path exempt only from the lock, never from the signature |
| B8 | Fake backup uploaded | Backup edited or deleted by an intruder | Bucket access log | Plain dump read by provider | Bucket full | Server key is write-only; dumps encrypted to keys the server does not hold |

### 1.4 Abuse cases (each becomes a test, §10.1 step 3)

1. A visitor sends `CF-Connecting-IP: <any>` and `X-Forwarded-For` to dodge rate limits. Expect: ignored, limit applies to the real address.
2. A visitor sends `X-SKS-Origin-Lock: <guess>`. Expect: replaced by Cloudflare's rule; request is signed with the real secret, not the guess.
3. Someone finds the origin and calls it directly. Expect: no listener on any public port; a scan from outside finds only SSH.
4. A process under shop A's user calls `127.0.0.1:<shop B port>`. Expect: 403 `ORIGIN_LOCKED` (in practice a refused connection, because of the §2.4 rule; the 403 is the second layer).
5. A forged Razorpay webhook (valid path, bad signature, or replayed). Expect: rejected; no order changes.
6. A deploy with a broken build or migration. Expect: health gate fails, previous release is back within a minute, CI is red.
7. The server is wiped by an intruder. Expect: the off-server encrypted dumps are intact (write-only key) and the restore drill works from them.
8. A customer is erased, then a backup from before the erasure is restored. Expect: the startup ledger sync re-erases them and logs `erasure_ledger reapplied=<n>` before `/health/ready` turns 200.
9. A stolen admin session cookie. Expect: Cloudflare Access (owner step, §11) blocks the admin path before the cookie is checked; the existing session idle limit still applies.
10. One shop's env file leaks. Expect: only that shop's Postgres role, Redis, Firebase project and Razorpay account are exposed, and each can be rotated alone.
11. A tarball with a `..` path, a symlink, a setuid file or a wrong hash (or a CI key used to push a SHA that is not on `main`). Expect: refused before anything runs; nothing executed as root.
12. After the switch, someone writes to the old stack (admin edit, sign-in, enquiry, deletion). Expect: every `/api` call there is refused and the old storefront only redirects.
13. Redis (with the erasure ledger) is lost, then a dump from before a deletion is restored. Expect: the newest ledger export from the backup bundle is loaded and the person is deleted again before the site opens.

## 2. Ingress: Cloudflare in front

### 2.1 Tunnel against allowlist plus Authenticated Origin Pulls

| | **Cloudflare Tunnel** (recommended) | Firewall allowlist of Cloudflare ranges + Authenticated Origin Pulls |
|---|---|---|
| Inbound web ports | None. `cloudflared` dials out. | 80/443 open to Cloudflare ranges |
| Origin address | Not needed in DNS (a tunnel hostname record) | In DNS history and certificate logs; scanners still find it |
| Something to maintain | One service and one token | Range list that Cloudflare changes, a reverse proxy (nginx or Caddy) with an origin certificate, client-certificate rules |
| What it proves about the caller | That the request came through our tunnel | The default Authenticated Origin Pulls certificate is the same for **every** Cloudflare customer. Only a per-zone custom certificate proves "our zone". Without it, anyone's Cloudflare Worker can call us from an allowed range |
| Extra moving parts on the box | `cloudflared` | nginx or Caddy, certificate renewal, firewall refresh job |
| Failure modes | `cloudflared` stops: site down. Run the service with `Restart=always` and add a second connector later | Allowlist drifts: site down or open |
| Cost | Free | Free, but more work |

**Recommendation: Tunnel.** Both options still need an application-level proof, because other users on the same VPS can reach loopback ports. That proof is the signed lock header already in `server/security/originLock.ts` (§2.3).

How it works on the box:
- One `cloudflared` service runs as its own user `cloudflared` with a remotely managed tunnel. The token is typed once through the guided script (§5) and stored in a root-only file read by the unit. Logs at `warn`; no per-request access log.
- Each shop gets a hostname route in the Cloudflare dashboard: `<host>` goes to `http://127.0.0.1:<port>`. The DNS record is a proxied CNAME to the tunnel. Both are owner clicks (§11) unless the owner later agrees to a narrowly scoped API token.
- **Several zones, one tunnel:** one tunnel can serve public hostnames from several zones in the same Cloudflare account, so the per-shop model holds unchanged. **Design rule: every site host stays ONE label under its zone** (`<shop>.<zone>`, `<shop>-staging.<zone>`): Cloudflare's free Universal SSL certificate covers only the apex and first-level names, and deeper names need a paid certificate.
- Shops listen on `127.0.0.1` only (`HOST` defaults to it in `server/config/environment.ts`). No nginx is needed for the shops. The two static sites use a small nginx on loopback (§4.5).
- Verify on build day [verify]: the exact `cloudflared` service flags and how it reads `TUNNEL_TOKEN`. No downloads were done for this plan.

### 2.2 Cloudflare zone settings (owner clicks, DevOps lists them)

- SSL/TLS full (strict) is irrelevant for the tunnel hop, but set Always Use HTTPS and a minimum of TLS 1.2. HSTS stays in the app (Helmet sets it in production).
- Managed WAF rules on (the free managed set). **Bot Fight Mode OFF by default** (VP-L6): on the Free plan a custom rule cannot skip it [verify on staging], and it can challenge the Razorpay webhook and the uptime monitor. Rely on the managed rules and the rate-limit rule.
- One rate-limit rule (the Free plan allows one) on the sign-in and enquiry paths, as a second layer on top of the app's limits. **The rate-limit rule and the Access application skip exactly `POST /api/v1/webhooks/razorpay`** (PG-L2): Razorpay's servers send bursts from changing addresses and cannot sign in. The webhook's protection is the signature check on the raw body in the app. Check whether the managed WAF needs a narrow skip for that exact path and method too; if it does, add it for that one path only [verify on staging]. **[verify]** Razorpay's webhook delivery log (the dashboard's webhook page) shows 2xx for the staging events sent through Cloudflare.
- Cache Rules: cache `/assets/*` (hashed names, long life). Never cache `/api/*` by default, and on staging a signed-in session's account and order reads must show the cache as **bypassed**. The Vercel setup edge-caches the home product lists (R7); reproduce only what `vercel.json` does today, as explicit Cache Rules that respect the origin's `Cache-Control`. The Frontend/Backend owner confirms the list before switch.
- Request Header Transform Rule per shop: **Set static** `X-SKS-Origin-Lock` = that shop's secret, for `(http.host eq "<host>")`. This is the same rule the Cloud guide describes in §7.4. The Free plan allows 10 rules; past 10 shops use one rule over a host set [verify on the owner's plan].
- **Zone-wide HSTS stays OFF** (or at most without `includeSubDomains` and `preload`): the zone also carries other hosts, and the shop's own app headers (Helmet) cover the shop. After the name-server change the Cloudflare account controls the whole zone, mail records included, so it needs authenticator-app 2FA, the fewest members and API tokens, and DNS change notifications ON (§10.0, zone checklist item 7).
- **One lock secret per host (staging and production are different shops, so different secrets).** A copied env file then fails at the edge, because its secret does not match the other host's Transform Rule. Never copy an env file between hosts; `sks-set-env` generates a fresh secret for each shop.
- Cloudflare Access on the admin paths (owner step, DK-7): see §11.
- **Repeat for each new zone:** the Access application, the WAF and rate-limit rules, the cache rules, and the lock-header Transform Rule are all per zone. Each later zone gets the same set when its first site is ready, and the onboarding checklist in §10.0.

### 2.3 Client address: exactly which header, and why it cannot be forged

Today (`server/index.ts:259`) the lock is created with `edge: 'vercel'`. The code in `originLock.ts` already has `edge: 'cloudflare'`, which reads `CF-Connecting-IP`.

Rule on the VPS:
1. The app trusts **only `CF-Connecting-IP`**, and **only when `X-SKS-Origin-Lock` equals the shop's secret** (constant-time digest compare). If the secret matches but the header is missing or is not one IP address, the request gets 400 `INVALID_CLIENT_ADDRESS`. If the secret is missing or wrong, the request gets 403 `ORIGIN_LOCKED`.
2. `read` deletes `x-sks-origin-lock`, `cf-connecting-ip`, `x-forwarded-for`, `x-real-ip` and the Vercel headers before any other code runs, then sets `req.ip` itself. `TRUSTED_PROXY_IPS` stays **empty**, so Express never believes `X-Forwarded-For` either.
3. Why a visitor cannot forge it:
   - There is no way in except Cloudflare (no inbound ports).
   - Cloudflare writes `CF-Connecting-IP` from the real connection and overwrites any value the visitor sent.
   - Our Transform Rule overwrites any `X-SKS-Origin-Lock` the visitor sent with the real secret.
   - A visitor therefore never controls either header.
4. A local process on the box (another shop, a compromised service) can reach loopback but does not know the secret (0600 file, owner is that shop's user). It gets 403.
5. Exempt paths, by design: `GET /health/live` and `POST /api/v1/webhooks/razorpay` (signature-checked in the app). In `cloudflare` mode `GET /health/ready` is **not** exempt (the code exempts it only for `vercel`). Consequences: the external uptime monitor goes through Cloudflare, so it is signed; the on-box gates (deploy and `sks-set-env`) read the secret as root and send both the lock header and `CF-Connecting-IP: 127.0.0.1`, because a signed request without a client address is refused with 400 (VP-L2, §9.3).

### 2.4 Only the tunnel may connect to shop ports (recommended, VP-L7)

Add an `nftables` rule on loopback that accepts connections to the shop ports **and to the database port (5432)** only from the `cloudflared` uid and root (for 5432: the shop users and root), and drops the rest. The ports are fixed, so upkeep is small. It turns abuse case 4 into a refused connection instead of a 403 and hides other shops' exempt paths (`/health/live`, the webhook path).

### 2.5 Code changes the Backend must make (from reading `originLock.ts`, `app.ts`, `index.ts`)

| ID | Change | Where | Note |
|---|---|---|---|
| B-1 | Add `ORIGIN_LOCK_EDGE` = `vercel` or `cloudflare`, **required when `NODE_ENV=production`, with no default** (the server refuses to start without it); pass it to `originLock(...)` | `server/config/environment.ts`, `server/index.ts:259` | VP-M4. Render must set `vercel` explicitly **before the release that ships this goes live** (owner environment step, §10.0 and §11). Without it, a VPS shop started without the variable could read the client address from a header Cloudflare passes through from the visitor |
| B-2 | In production with `ORIGIN_LOCK_EDGE=cloudflare`, refuse to start without `ORIGIN_LOCK_SECRET`, refuse `ORIGIN_LOCK_REPORT_ONLY=1`, and refuse a **non-empty `TRUSTED_PROXY_IPS`** | same | VP-M4. The VPS fails closed |
| B-3 | Confirm no code path trusts a forwarded header when `TRUSTED_PROXY_IPS` is empty (the current `app.ts:140-153` middleware deletes them) and add one test with both headers forged | `server/*.test.mjs` | Abuse case 1 |
| B-4 | Check every rate-limit key and the sign-in throttle use `req.ip` after the lock. IPv6 is largely handled already: `express-rate-limit` 8.7.0 keys IPv6 per /56 by default and the sign-in throttles use its IP key helper. Move to /64 only if mobile users see false 429s | rate-limit setup in `server/index.ts` | Auditor note |
| B-5 | Run the full API and Postgres suites with the **DML-only runtime role** (§4.3) | tests | Proves the app never needs DDL at runtime |
| B-6 | Keep the single source of security headers in the Express app (`server/staticSite.ts` already copies `vercel.json`). At switch, delete the `vercel.json` copy | `server/staticSite.ts` | The file's own comment says to do this at the switch |
| B-7 | Optional: accept a Unix-socket database URL (`host=/var/run/postgresql`) and test it with `z.url` | `server/config/environment.ts` | Would remove the database password. Baseline is loopback plus password, which needs no change |

| B-8 | A command that exports the erasure ledger (ids only, no personal data, as the ledger itself holds) and one that loads an export (`SADD`, idempotent) | `server/infrastructure/customerErasure.ts` or a script | VP-M6. Used by the nightly bundle (§7.2) and restores (§7.5) |

Not needed: any Render- or Vercel-specific code outside the lock edge. A search of the server code found none.

## 3. Host hardening

Do this in order on the first login. Keep a second SSH session open until the new login is proven.

1. **Console.** Use the hPanel browser terminal for the first login (Hostinger starts the box with root). Take a Hostinger snapshot before and after this section.
2. **Admin user.** Create `sksadmin` (sudo, no password login). Install the operator's **public** key in `~sksadmin/.ssh/authorized_keys` (§11 says how the owner adds it in hPanel). A second account `deploy` has no shell privileges beyond one command (§9.2).
3. **sshd.** One drop-in, named so it sorts first (the first value wins, and the cloud image's own file can set `PasswordAuthentication yes`):
   ```
   # /etc/ssh/sshd_config.d/10-sks.conf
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
   ```
   The deploy user's block goes in its **own last-sorting file**, so the `Match` cannot capture later lines:
   ```
   # /etc/ssh/sshd_config.d/90-sks-deploy.conf
   Match User deploy
       ForceCommand /usr/local/sbin/sks-deploy-entry
       PermitTTY no
       DisableForwarding yes
   ```
   Check with `sshd -t` **and** the effective settings per user (`sshd -T -C user=deploy,host=localhost,addr=127.0.0.1`, and the same for `sksadmin`; the deploy user must show the forced command and no forwarding), reload, open a **new** session as `sksadmin`, and only then close root.
4. **Firewall, two layers.** Hostinger's panel firewall (outside the VM, so root on the VM cannot change it) allows inbound **TCP 22 only**. Inside: `ufw default deny incoming`, `ufw default allow outgoing`, `ufw limit 22/tcp`, `ufw enable`. Tunnel traffic is outbound, so nothing else opens. Confirm the panel firewall also covers IPv6 [verify].
5. **fail2ban** for sshd, reading the journal:
   ```
   # /etc/fail2ban/jail.d/sks.local
   [sshd]
   enabled = true
   backend = systemd
   maxretry = 4
   findtime = 10m
   bantime = 1h
   bantime.increment = true
   ```
6. **Updates.** `unattended-upgrades` for the security pocket only. Reboot window **22:00 UTC (03:30 IST)** if a reboot is needed (`Automatic-Reboot "true"`, `Automatic-Reboot-Time "22:00"`). The box runs in UTC; times in this plan are written in IST for the owner. A host check (§8) alerts if `reboot-required` is older than 3 days.
   - Not covered by apt, so patched by hand each month: Node 24 (pinned to CI's version), `cloudflared`, and any tool installed outside apt. The monthly checklist (§8.3) lists them.
7. **Time.** `timedatectl set-timezone UTC`, `timedatectl set-ntp true` (systemd-timesyncd on 24.04). Tokens, certificates and backup names need a correct clock.
8. **Minimal packages.** Install only: `ufw fail2ban unattended-upgrades postgresql-16 ca-certificates curl age` plus `rclone` for backups and `nginx` for static sites (§4.5). **No** Docker, no mail server, no compilers, no `npm` on the host. After setup: `ss -tlnp` must show only SSH on public addresses and everything else on `127.0.0.1`/`::1`.
9. **sysctl and misc.** Defaults are acceptable. Add `kernel.dmesg_restrict=1`. Do **not** set a global `hidepid` on `/proc` (it can break logind and polkit on Ubuntu). Each shop unit hides other users' processes with `ProtectProc=invisible` and `ProcSubset=pid` (§4.1).
10. **Acceptance for this section:** key login works, root and password login are refused, `ufw status` is as above, an outside port scan finds only 22, `systemctl list-unit-files --state=enabled` is reviewed and short.

### 3.1 Monarx malware scanner (owner's choice, 18 Dec)

**Decision.** Hostinger's free malware scanner, Monarx, is switched on for the VPS. The fork advised off once, because the plan has no third-party agent on the box; the owner chose to keep it on (18 Dec). It is their call, so nothing here removes it without their yes.

**Ranking.** The auditor's finding SC-M1 is **Medium** and recommends **removal**: a root-level agent that reads files and talks to a vendor cloud sits outside the plan's no-third-party-agent rule. Keeping it is an **owner-accepted risk**, and only while the conditions below hold. Wording for the owner: "We keep it because you asked. It can only warn, it must not see our secrets or customer data, and if we cannot prove that on the box it comes off before any shop secret is stored. You decide again before live keys."

**What it does, from the vendor's and Hostinger's public pages, not yet checked on the box [verify on box].** It scans files on the disk, typically under `/home/`, not database contents. It first sends file metadata (name, size, hash). It uploads a file to the vendor's cloud storage only if the file is unseen and suspicious. When a site is attacked it sends attack telemetry (source address, URL, request headers). Installing it gives detection only; automatic cleanup needs a paid licence. Its release notes show frequent agent updates and polling of the vendor's cloud for commands. No public CPU or memory figures. Install can take up to 60 minutes and blocks VPS management meanwhile.

**Checked once, at first login, by `scripts/vps/monarx-inventory.sh`.** Read-only (a selftest guard keeps it so; it prints names, states and numbers, and leaves out any line that looks like a secret). It prints: package, unit and run-as user; memory and outbound addresses in three snapshots over 60 seconds; listening sockets; request-path hooks; its update source; its server host names; its configured scan scope and exclusions; which sensitive paths its configuration mentions; and secret-looking file names under `/home`. It runs only after the auditor has cleared it, with the owner at the Terminal tab.

**What the on-box inventory showed (18 Dec, auditor INFO; SC-M1 items stay OPEN).** hPanel's own provisioning installed three packages (`monarx-agent` 4.3.106, `monarx-protect` and `monarx-protect-autodetect` 5.2.89) at the first boot, not us. The agent runs as **root with no systemd sandbox** (no `User=`, `ProtectSystem=no`, `NoNewPrivileges=no`, no memory cap), listens only on loopback, holds **one persistent outbound connection** to a vendor address on port 443 (three snapshots over 60 seconds, constant memory about 36 MB, 0.1 percent CPU), and its update source is the apt entry `deb [arch=amd64] https://repository.monarx.com/repository/ubuntu-noble/ noble main`. A root cron file, `/etc/cron.d/monarx-update`, runs `apt-get update` and `apt-get install` of those three packages **every Wednesday as root**, outside our update policy. No web-server or PHP package, no kernel module, no `/etc/ld.so.preload` entry (condition 3's request-path hooks: none). Its configuration (root-only) states **no scan scope** (only the template comments and exclusions for `/virtfs` and a quarantine directory), so condition 3's scope test is **not proven**; no quarantine or delete setting exists and hPanel's automatic removal is off (condition 1 holds as configured). **Still open:** the apt repository's signing-key fingerprint (read-only look, names and fingerprints only) and the scope, to be re-checked once shop folders exist and before the first shop secret is written, when which files the agent opens can be seen. The weekly root `apt-get install` is left as it is today; this section decides it.

**Conditions, each [verify on box] until the inventory is in; none is met yet.**
1. **Alert-only.** No auto-remediation or quarantine, or it could change release, env or backup files and break the hash and gate checks.
2. **Exclusions.** If it supports them, `/etc/sks`, `/var/lib/sks`, the backup output (`/var/backups/sks`), the **plaintext pre-deploy dump directory `/var/backups/sks-predeploy`** (customer data), `/run` (the ledger credential files) and any age key or identity file are excluded.
3. **No file content leaves the box. Judged by scope, verified on the box.** Inside its effective scan scope there must be none of: `/etc/sks`, `/var/lib/sks`, `/var/backups/sks-predeploy`, or anything secret under `/home`. A scope of the whole disk with no exclusions **fails**. Encrypted (age) backups being flagged is acceptable. **Any request-path hook fails it outright**: a web-server or PHP module that mentions it, an entry in `/etc/ld.so.preload`, or `LD_PRELOAD` in a shop unit. It must not be able to see customer cookies or request headers of our traffic. If it fails, it comes off **before any shop secret or shop runs**.
4. **Egress endpoints are recorded** (from the inventory). A new endpoint appearing later is a finding.
5. **Update path and run-as user are recorded.**
6. **Memory and CPU fit** beside the shops: its steady memory is added to the 8 GB budget (section 4).
7. **The owner re-decides at checklist item 18**, before live keys.

If 1 or 3 cannot be met, Monarx comes off **before ANY shop secret goes on the box**; removing it needs the owner's yes (hPanel, Security, Malware Scanner, Uninstall). Treating it as an expected service in `harden-host.sh --check` and `sks-hostcheck` (any other new agent is still flagged) waits for the real unit names from the inventory. **This subsection is updated after the on-box inventory, or if the owner removes it.**

## 4. Per-shop isolation (ready for six shops)

### 4.1 Pick: one Linux user and one systemd service per shop

| | systemd + user per shop (recommended) | Containers |
|---|---|---|
| Isolation | Separate uid, read-only code, systemd sandbox, resource limits | Namespaces and cgroups, similar strength |
| What it adds | Nothing to install | Docker daemon running as root; membership of the `docker` group is root; images pulled from outside; more RAM |
| Fit | One Node process per shop, database outside it | Pays off for many mixed services; we have one kind |
| Rollback | Symlink flip | Image tag flip |

Decision: **systemd.** If a shop ever needs a different runtime, revisit.

Layout (per shop):

| Path | Owner and mode | Holds |
|---|---|---|
| `/srv/sks/<shop>/releases/<sha>/` | `root:root`, read-only to the shop | One built release (server build, `dist/`, production `node_modules`) |
| `/srv/sks/<shop>/current` | symlink | The live release |
| `/etc/sks/<shop>/env` | `root:root`, **0600** (systemd reads it as root) | The shop's runtime secrets |
| `/etc/sks/<shop>/firebase.json` | `root:sks-<shop>`, **0440** | The Firebase service-account key (`GOOGLE_APPLICATION_CREDENTIALS`) |
| `/etc/sks/<shop>/migrate.env` | `root:root`, **0600** | The database owner role's URL. Passed to the migrate step as a systemd credential (§9.2 D), never to the app |
| `/etc/sks/<shop>/` | `root:sks-<shop>`, 0750 | Directory |
| `/var/lib/sks/<shop>/` | `sks-<shop>`, 0700 | Scratch only (admin media goes to Cloudinary, so nothing durable is written here) |

A shop's code is read-only to its own user, so a compromised app cannot rewrite itself.

Template unit `sks@.service` (instance name is the shop):
```
[Unit]
Description=SKS shop %i
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
User=sks-%i
Group=sks-%i
WorkingDirectory=/srv/sks/%i/current
EnvironmentFile=/etc/sks/%i/env
ExecStart=/opt/node/bin/node server/dist/server/index.js
Restart=on-failure
RestartSec=5
TimeoutStopSec=30
UMask=0077
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectProc=invisible
ProcSubset=pid
ProtectClock=yes
ProtectHostname=yes
ProtectKernelLogs=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
RemoveIPC=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
RestrictNamespaces=yes
LockPersonality=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
MemoryMax=640M
TasksMax=256
# Do not set MemoryDenyWriteExecute: V8's JIT needs it off.
ReadWritePaths=/var/lib/sks/%i

[Install]
WantedBy=multi-user.target
```
Verify the `ExecStart` path against the CI artifact on build day (the foundation docs start the server at `server/dist/server/index.js`). `TimeoutStopSec=30` should match the app's shutdown deadline in `server/index.ts` (the app force-exits after its own deadline). Run `systemd-analyze security sks@<shop>` and keep the score in the build log.

### 4.2 Node 24 LTS

- Same version as CI (`24.22.1` in `.github/workflows/security.yml`). Install the official Linux x64 tarball into `/opt/node-<version>` (root-owned), verify the **signed** checksum file (not a checksum copied from the same page), and point `/opt/node` at it. No `npm` or build tools run on the box.
- CI builds on `ubuntu-24.04` (not `ubuntu-latest`) so any native module matches the host's libc and architecture. CI strips dev dependencies (`npm prune --omit=dev`) and ships `node_modules` inside the artifact. Dependency install scripts stay disabled.
- The app listens on `127.0.0.1:<port>` only. Ports are allocated once: `<port>` = base + shop number, recorded in the repo's ops table (numbers only).

### 4.3 PostgreSQL (one database, two roles per shop)

- `listen_addresses = 'localhost'`. `password_encryption = scram-sha-256`.
- `pg_hba.conf`: `local all postgres peer`; per shop `host <shop> <shop>_app,<shop>_owner 127.0.0.1/32 scram-sha-256` and the same for `::1/128`; final line `host all all all reject`.
- Per shop (the script `sks-new-shop` runs this; passwords are typed by the script's hidden prompt, never written here):
  ```sql
  CREATE ROLE <shop>_owner LOGIN PASSWORD '...';   -- DDL, used only by deploys
  CREATE ROLE <shop>_app   LOGIN PASSWORD '...';   -- DML only, used by the running app
  CREATE DATABASE <shop> OWNER <shop>_owner;
  REVOKE ALL ON DATABASE <shop> FROM PUBLIC;
  GRANT CONNECT ON DATABASE <shop> TO <shop>_app;
  \c <shop>
  REVOKE ALL ON SCHEMA public FROM PUBLIC;
  GRANT USAGE ON SCHEMA public TO <shop>_app;
  ALTER DEFAULT PRIVILEGES FOR ROLE <shop>_owner IN SCHEMA public
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO <shop>_app;
  ALTER DEFAULT PRIVILEGES FOR ROLE <shop>_owner IN SCHEMA public
    GRANT USAGE, SELECT ON SEQUENCES TO <shop>_app;
  ```
- Once, for the server: `REVOKE CONNECT ON DATABASE postgres, template1 FROM PUBLIC;`.
- `DATABASE_URL` (runtime env) uses `<shop>_app`. `DIRECT_URL` for `prisma migrate deploy` uses `<shop>_owner` and lives only in `migrate.env`, which the service cannot read.
- **Restores and the switch copy (VP-L1):** restore with no owner and no ACLs (`pg_restore --no-owner --no-acl`) as `<shop>_owner`, then `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public` and `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public` to `<shop>_app`, and run the app-role suite (B-5) before opening. Default privileges only cover tables the owner creates later. Never fix a grant by giving the app role ownership.
- **Operator commands that need DDL (OE-L2 addendum):** `db:import-catalog` (`server/importCatalog.ts`) runs `ALTER SEQUENCE "Product_id_seq" RESTART`, which needs the sequence's **owner**. It is an operator command, never something the app runs, so run it with `migrate.env` (the `<shop>_owner` role) through `sks-task --owner`, **never with the app role**. The running app sends Postgres no DDL, so the DML-only design holds.
- **Operator commands that read the whole environment (OE-L2):** `provisionAdmin.ts` and `reconcilePayments.ts` read the full environment. In production they need `ORIGIN_LOCK_EDGE` and, on `cloudflare`, the lock secret too (and soon both edges need the secret, OE-L1). Run them with the shop's full service settings: on Render, Render's own settings; on the VPS, `sks-task <shop> <script>`, which runs the script from the current release as the shop's user in a sandbox with the shop's env file loaded by systemd (as root, through the unit), so no secret is copied or typed. Never export the env file into a shell.
- Sizing for 8 GB: `shared_buffers` about 1 GB, `max_connections` 100, each shop's pool small (about 10). Six shops at roughly 200 MB each plus Postgres fits with headroom. Revisit when the fifth shop goes live.
- Version: use the major version the Tester's Postgres suites run against (confirm; CI is the reference).

### 4.4 Separate external accounts per shop

Each shop has its own: Upstash Redis database (`REDIS_URL`), Firebase project (and its service-account key file), Razorpay account (keys and webhook secret), Cloudinary key, WhatsApp business token, Turnstile widget (hostname = `<host>`), and `ORIGIN_LOCK_SECRET`. Nothing is shared between shops, so one leak is one rotation. The Firebase key is a file whose path is `GOOGLE_APPLICATION_CREDENTIALS` (the code uses application-default credentials); the script writes it to `/etc/sks/<shop>/firebase.json`, 0600, owned by the shop user.

### 4.5 Static sites (two)

Default: a small nginx bound to loopback only, one `server` block and one read-only root per site (`root:root`), no scripting, reached by its own tunnel hostname route. Alternative: Cloudflare Pages for the two static sites, which takes them off the VPS entirely. Decide with the owner when the sites are ready; the choice does not affect the shops.

### 4.6 Adding a shop (`sks-new-shop <shop> <port>`)

Create the Linux user, the three directories, the database and roles, an empty `env` placeholder, enable `sks@<shop>`, then print the two owner clicks (hostname route and DNS record). It never stores or prints a secret.

## 5. Secrets: the owner types live keys, never chat or GitHub

### 5.1 Compare

| | **Guided prompt script on the VPS** (recommended) | Panel such as Coolify |
|---|---|---|
| Attack surface | One script, no network listener | A web app with a login, a database of secrets, a Docker socket, automatic updates |
| Where secrets rest | The shop's own 0600 file | The panel's database, readable by the panel |
| If the panel/login is compromised | n/a | Every shop's secrets and root on the host |
| Owner effort | Run one command, paste into hidden prompts | Click through forms |
| Fits our deploy model (CI artifact, no builds on the host) | Yes | Panels expect to build and run containers |

Recommendation: **the script.** A panel is the larger risk for a small gain.

### 5.2 How the script behaves (`sks-set-env <shop>`, run with `sudo`)

- Reads a **manifest of names only** (it also blocks settings such as `NODE_OPTIONS`) committed in the repo (no values, with a pattern per name that mirrors `server/config/environment.ts`, for example `ORIGIN_LOCK_SECRET` must match `^[A-Za-z0-9]{40,}$`).
- For each name it prompts with hidden input (`read -rs`), validates the pattern, and shows only "set (N characters)". Nothing is echoed, put in a command line, or left in shell history (it runs with history off).
- Multi-line values (the Firebase service-account JSON) are read until end-of-input with echo off, then checked as JSON, and the `project_id` must equal `FIREBASE_PROJECT_ID`.
- It writes to a temporary file in the same directory with mode 0600, makes it `root:root` (systemd reads it as root; the Firebase key file is `root:<shop group>` 0440), then `mv`s it into place so a reader never sees a half-written file. It keeps the previous file as `env.prev` (0600) until the next successful start.
- It generates `ORIGIN_LOCK_SECRET` itself when asked (`openssl rand`), shows it **once** so the owner can paste it into the Cloudflare rule, and does not store it anywhere else.
- It restarts `sks@<shop>` and runs the health gate (§9.3), which sends the lock header and `CF-Connecting-IP: 127.0.0.1` (VP-L2). On failure it restores `env.prev` and restarts again.
- It can set one name only (`sks-set-env <shop> --only NAME`) for rotations, and it logs "name changed" (never the value) to the journal.
- The same script handles the tunnel token (`sks-set-env --tunnel`) and the backup bucket credentials; the tunnel token is stored as a root-only file and handed to the unit with `LoadCredential=`.

### 5.3 Where the owner runs it

**Primary: Windows' built-in OpenSSH client** (`ssh` and `ssh-keygen` ship with Windows 11, nothing to install), run from the terminal in the Claude app. The owner runs **one command**, then types into the hidden prompt. The secret crosses only the owner's computer and the encrypted SSH link. **Fallback:** Hostinger's browser terminal in hPanel, from a **clean browser profile with no extensions**. [verify how hPanel's browser terminal logs in: if it uses SSH as root with a password, §3 turns that off and it stops working; if it is a console, it bypasses `sshd`.] Either way the Hostinger account is root-equivalent, so it needs authenticator-app 2FA (not SMS), a unique password, recovery codes kept offline, login alerts and no shared login (§11 step 1). Every live value is also saved by the owner in their password manager. Razorpay live keys: owner only, after the payments gate (see `docs/project-plan.md`).

### 5.4 Rules

- No secret in the repo, CI logs, chat, tickets or the systemd unit (`systemctl show` lists the env file's path, not its contents).
- `/proc/<pid>/environ` is readable by the shop user and root only.
- Rotation has no overlap for the lock secret (the Cloudflare rule and the file change together at a quiet time); other secrets rotate through the script one at a time.

## 6. Background work

The API starts these loops itself (`server/index.ts`): the WhatsApp sender loop, the delivery-quote sweep (every 5 minutes), the customer-erasure sweep (every 15 minutes), and the origin-lock log flush (every 15 minutes). They start only after the erasure ledger and the database are in sync (`/api` and `/health/ready` answer 503 until then).

Therefore on the VPS:
- Each shop is **one** `sks@<shop>` service with `Restart=on-failure`. systemd is the supervisor. No cron conversion is needed, and nothing needs a 1-minute scheduler.
- Never run two copies of one shop at the same time: the sender and sweeps are not leader-elected, so two copies would double-send WhatsApp messages. Deploys stop the old process and start the new one (a few seconds of 503, see §9.3). Cloudflare shows its own error page to visitors in that gap.
- The keep-warm GitHub workflow (`.github/workflows/keep-warm.yml`) is deleted at retirement; the VPS never sleeps.
- **Payment reconciler (payments go-live spec, item 4):** `reconcilePayments.js` runs as its own sandboxed one-shot unit `sks-reconcile@<shop>.service`, started by `sks-reconcile@<shop>.timer` every 10 minutes. It uses the shop's env file (the full service environment, OE-L2), the same sandbox properties as the shop, and a fixed `ExecStart` that runs only the reconcile script with `--once` (one tick, then exit 0; without it the script is a long-running loop, which under a one-shot unit would never finish, would keep removed or revoked keys in memory after an env change, and would not stop on `disable --now`), **never a second API**. One pass exits 0 on success and non-zero on a failed pass (database unreachable, or every provider check failed), so a failed run shows as failed until the next good one. The worst-case pass is about 165 s (start 10 s, database 4.5 s, 10 payments at 8 s provider call plus 7 s capture; Backend 89d8853), so `TimeoutStartSec=300` sits above it and below the 10-minute interval, which counts from the **end** of a run (`OnUnitInactiveSec`) so runs never overlap; a run killed at the timeout loses nothing (claimed payments were already scheduled for a retry). The timer adds up to 60 seconds of random delay so shops do not tick together (`sks-task` also refuses `index.js`). **The timer follows the written mode (LS-L1):** after a clean gate, `sks-set-env` enables it (`enable --now`) for `staging`, `live` and `closing`, and disables it for `off` (a tick in `off` exits 0 at once, so there is nothing to run). One code path covers entering payments, pausing and leaving, so a missed manual step cannot leave live payments without a reconciler. It stays enabled in `closing`, the pause mode (no new orders, but the webhook, the sweep, the reconciler and refunds keep running until it has drained). **To pause checkout the runbook has one line: `sks-set-env <shop> --only CHECKOUT_MODE`, answering `closing`.** Keys are never deleted to pause; they come out only after `closing` has drained (production refuses `off` while `RAZORPAY_KEY_ID` or `RAZORPAY_KEY_SECRET` is set). **Leaving payments for good (PG2-L1) has one supported step: `sks-set-env <shop> --leave-payments`.** It works only from `closing`, asks the operator to type `DRAINED` (no active link, no payment waiting for confirmation, no refund pending), then writes `CHECKOUT_MODE=off` and removes both keys in **one** write, runs the gate (the previous env file comes back if it fails), and disables the shop's reconciler timer. The webhook secret stays. Nobody hand-edits the env file as root. `CHECKOUT_MODE` (`off`, `staging`, `live` or `closing`) is in the env manifest; the server's own start-up checks tie the key prefix and the host label to it, and `sks-set-env`'s restart and gate catch a mismatch at once. **Build-day rule: never enable `sks-reconcile@<shop>.timer` (by hand or through `sks-set-env`) until Backend's `reconcilePayments.js --once` has shipped in a deployed release;** without `--once` the script is a long-running loop and the one-shot unit would never finish.
- If a loop's dependency (Redis, WhatsApp) is down it logs a `*_unavailable` label and retries on its next tick; the process stays up.

## 7. Backups

### 7.1 Layers

| Layer | What | Frequency | Held where | Restores |
|---|---|---|---|---|
| Hostinger snapshot | Whole VM, crash-consistent | Automatic if the plan offers it [verify], and by hand before every OS upgrade and before the cutover | Hostinger | Fast return to a known box. Not the data backup of record |
| Dump every 6 hours | `pg_dump -Fc` per shop, streamed into `age`, bundled with an erasure-ledger export (VP-M6) | Every 6 hours (02:00, 08:00, 14:00 and 20:00 IST, which is 20:30, 02:30, 08:30 and 14:30 UTC, each with up to 15 minutes of random delay), plus one before every deploy that has a migration | Off-server bucket (§7.3) | Data. RPO about 6 hours (O2) |
| Redis (Upstash) | Rate limits, the erasure ledger | Provider's own persistence | Upstash | The ledger is also refilled from the database's `CustomerErasure` rows at startup, and from the newest ledger export on a restore (VP-M6) |

### 7.2 The backup job (systemd timer every 6 hours, one unit per shop)

1. Take the **ledger export first** (B-8: ids only, no personal data), then stream `pg_dump -Fc <shop>` as the `postgres` OS user (peer auth) **straight into `age`** (a pipe: no plain dump ever touches disk). **VP-L10:** the env file is `root:root` 0600, so `postgres` cannot read `REDIS_URL`. The export therefore runs in **its own sandboxed unit** (a transient `systemd-run` service as the shop's user, no privileges to gain, no files writable), and `REDIS_URL` reaches it **as a systemd credential** that the script writes to a root-only file in `/run` just before and removes right after. The export's output is piped into `age` too. Order stays export first, then dump, so the export is at least as new as the dump. **Take the export while the API is running:** it reads Redis only, and erasures that are in the database but missing from Redis are refilled at each API start, so a running API's Redis covers them all; an export taken while the API is stopped can miss some.
2. Both go into one bundle encrypted to **two recipients**, public keys only on the server: the owner's key (private half offline, in the owner's password manager) and the operator's restore-test key (private half on the operator's machine, never on the server). **A restore loads the NEWEST ledger export**, not only the one in the bundle it restores from.
3. Name: `<shop>-<UTC time>.dump.age` (to the second, so four a day never collide). Keep 3 days locally in `/var/backups/sks/` (0700, `postgres`): about 12 dumps and 12 ledger exports per shop, small next to the disk. The size-drop check compares with the previous dump (half of it), which still means the same at 6-hour steps.
4. Upload with `rclone` using a key that can **create but not delete or overwrite** (write-only). The bucket has versioning or object lock and lifecycle rules do the expiry, so a stolen server key cannot erase history.
5. Sanity: refuse and alert if the dump is smaller than half of yesterday's or the upload fails. The timer's success pings the heartbeat monitor (§8.1).

### 7.3 Retention (bucket Object Lock plus one lifecycle rule)

**Every dump is kept 30 days, and every kept dump is locked.** RPO about 6 hours (§7.1), history 30 days. The old 7 daily / 4 weekly / 6 monthly tiers are **gone**: B2 lifecycle works by file age only, and tiers would need a key that can delete, which we will not have on or near the server.
- **Object Lock in COMPLIANCE mode** from the bucket's creation (governance mode can be bypassed by any key with `bypassGovernance`), **default retention 30 days**. Compliance cannot be shortened, so the number stays modest.
- **Lifecycle: hide 30 days after upload, delete 1 day after hiding.** Lifecycle never deletes a locked version, and the protection counts from upload.
- **Why lock = keep = 30 (one number):** with a shorter lock and a longer keep (say lock 7, keep 90), the server's add-only key can *hide* any dump older than the lock, and delete-after-hide then removes it the next day, so only the lock window would really be protected. With lock = keep there is no unlocked window.
- A deletion is applied again on any restore (the ledger export, VP-M6). The privacy page says **about 30 days** and names Backblaze (B2) as a processor (§13, O8; a Frontend task later, the owner approves the words).
- Set a **bucket quota alert** so a runaway upload or a full bucket is caught. Bucket provider: **Backblaze B2** (O2); it must support write-only keys and Object Lock [verify, build-day checklist]. The owner confirms the 30 days in O2.

### 7.4 Monthly restore test (operator, on a disposable database)

1. Download last month's newest dump and decrypt it **on the operator's machine** with the restore-test key.
2. Restore into a disposable local PostgreSQL (never the production database). Check: `pg_restore` finishes, row counts are plausible, `prisma migrate status` is clean.
3. Start the API at the matching release against that database, a throwaway local Redis and dummy third-party settings, **twice**: once with the newest ledger export loaded, which must show `erasure_ledger reapplied=<n>` with **n of at least 1** (the drill data includes a test erasure made after the dump was taken, so there is a real re-deletion case); and once with an empty Redis, where the database's own erasure rows refill the ledger. Both end with `/health/ready` 200.
4. Record date, dump name, result and elapsed time in the ops log (no data). Drop the disposable database.

### 7.5 Real restore (disaster)

1. Stop `sks@<shop>`. Keep the shop's Upstash database as it is (it holds the ledger).
2. Restore the chosen dump into a new database (`--no-owner --no-acl`, then the grants in §4.3), and load the **newest ledger export** into Redis before the shop starts (the load is idempotent). Check, then swap names (or point `DATABASE_URL` at it).
3. Start the shop. **Do not reopen the site** until the journal shows `erasure_ledger reapplied=<n>` and `/health/ready` is 200 (spec: `docs/customer-data-deletion-spec.md` §9).
4. Moving a Redis database to another provider must copy `sks:erasure:ledger`; for this move the Upstash database does not change, so it carries over untouched.

## 8. Monitoring

### 8.1 External (the owner gets the email)

- An uptime monitor from outside Hostinger and outside Cloudflare's control, on `https://<host>/health/ready` every 1 to 5 minutes, expecting `200` and the body `{"status":"ready"}`. It goes through Cloudflare, so it carries the lock header. Emails the owner after two failures. A second monitor on `/health/live` tells "site down" from "dependency down".
- Free tiers of common services are enough. The owner creates the account (§11).
- **Dead-man heartbeat:** the on-box host check (§8.2) and the backup timer ping a heartbeat URL on success. Missing pings email the owner, so a silent failure is caught. The ping URL is unguessable and is kept in a root-only file (treated like a secret, not committed).
- Domain and certificate expiry alerts on the same service.

### 8.2 On the box (a systemd timer, every 5 minutes, `sks-hostcheck`)

Fails and reports when: disk use above 80 percent; available memory below 10 percent; any `sks@*`, `cloudflared` or `postgresql` unit not active; `reboot-required` older than 3 days; the newest backup older than 26 hours; the swap file in heavy use. It only pings out; it holds no mail credentials.

It also fails when a shop's `sks-reconcile@<shop>.timer` state does not match its `CHECKOUT_MODE` (active for `staging`, `live` and `closing`; not active for `off`). The line names the mode and the timer state, never a value. A `CHECKOUT_MODE` that cannot be read strictly (for example a hand-edited trailing space, which systemd strips so the API still runs in that mode) is itself a finding: "CHECKOUT_MODE of <shop> is unreadable". `sks-set-env` prints a loud line when no gate ran and so the timer was not changed, and exits non-zero if the timer command fails after a clean gate.

### 8.3 Logs and the monthly checklist

- journald: persistent storage, `SystemMaxUse=500M`, `MaxRetentionSec=30day`, rate limits left on.
- The application logs are already redacted by design: `server/security/requestLog.ts` writes only the method, a registered route template, status, duration and a request ID; the lock's report lines carry counts, never addresses or header values. **Do not add any component that logs full URLs or client addresses**: no nginx access log in front of the shops, `cloudflared` at `warn`. If logs are ever copied off the box, redact first.
- Monthly (30 minutes): Node and `cloudflared` versions against their security notes; `apt` pending; `systemd-analyze security` score unchanged; ban list size; last restore test date; unused users and keys; backup bucket credentials still write-only.

## 9. Deploys and rollback

### 9.1 Build once in CI

The existing `security.yml` jobs (inspect-stage, verify, browser) stay. A new release job on `ubuntu-24.04` builds each shop's artifact with that shop's `VITE_*` public values, prunes dev dependencies, writes a manifest (commit SHA, sha256 of every file) and produces a tarball. Render and Vercel deploys stay in `scripts/release-production.mjs` until retirement; the VPS job is added beside them and becomes the primary at the switch. Workflows are checked with actionlint before they land.

**How a release starts (workflow `release-vps.yml`, "Release to VPS").** Two ways, and nothing else:
- **By hand (`workflow_dispatch`):** the owner picks only the environment (`staging` or `production`; the shop follows from it, `sksstaging` or `sksprod`, so there is no shop name to mistype) and optionally a commit (empty = tip of main). Production starts only this way. A manual staging run is also how the test shop is redeployed after a `VPS_VITE_ENV_STAGING` change. Any commit of main may be given, so it can also roll the test shop back.
- **Automatically, for the TEST shop only (`workflow_run`):** when "Security checks" finishes, the workflow deploys that commit to `sksstaging` in the `staging` environment, and only if **all** hold: the run was a `push` (never `pull_request`), on `main`, in this repository (never a fork), and ended `success`; and the commit is still the tip of main (checks can finish out of order, and an older commit must not roll the test shop back: it is skipped, not failed, because the newer commit has its own run). The tip is read twice: in `gate`, and again in `deploy` right before sending (AS-L1), because a deploy that waited in the queue behind a newer one would otherwise land after it and roll the test shop back. The second read uses the public API with no token, so `deploy` keeps `permissions: {}`. Shop and environment are fixed to `sksstaging` / `staging` in that path; there is no way to reach production from it.

Jobs: `gate` (reads the event, applies the rules above plus the old checks: workflow runs from main, shop and environment belong together (DK-L1), the commit is 40 hex) → `build` (unchanged: the commit is on main, a green `security.yml` push run exists for it, the `VITE_*` allow-list, archive checks) → `deploy` (unchanged: the environment's own approval rules, pinned download action, deploy-key format check, pinned host key). A workflow started by `workflow_run` runs the workflow file from the default branch, so `github.ref` is `refs/heads/main` and the environment's "deployment branches = main" rule is met. `scripts/vps/gate-check.test.sh` runs the gate script from the workflow with a fake `gh` and 16 cases (every refusal above, both manual pairings), then the deploy job's second tip check with a fake `curl` (5 cases); the release build runs it next to the deploy-key test.

**Queue.** The `deploy` job holds a concurrency group per environment (`release-vps-staging`, `release-vps-production`) with `cancel-in-progress: false`: one deploy per environment at a time; a deploy that is waiting is replaced by a newer one that arrives; a deploy that is running is never cancelled. The group is on the job, not the workflow, so runs that skip never take a place in the queue. A manual staging dispatch that is still waiting can be replaced by an automatic run that arrives after it (start it again if that happens).

**Three tries, one approval, one answer (PR-1).** Port 22 of the server sometimes answers nothing to one GitHub machine. So the `deploy` job runs three tries on three machines for BOTH environments; one approval click starts all three (try 2 and 3 wait 2 and 4 minutes). A later try reads the jobs of its own run first (`actions: read`, the only permission the job holds) and does this: an earlier try finished **done** (this version is on the server) → it sends nothing and restarts nothing and ends green; every earlier try only found **port 22 closed** (nothing was sent) → it goes on; an earlier try is still running → it waits (up to 12 minutes); anything else (a deploy that started and failed, a red health check, a wrong host key, a cancelled or unreadable try) → it does **not** touch the server and fails. A try that finds port 22 closed ends green, so one unreachable machine alone never turns the run red. A last job, **Result**, prints one last line: `RESULT: GREEN` when the version is on the server (or nothing was due because a newer commit is on main), `RESULT: RED` when it is not (all three machines unreachable, a failed deploy, or a failed build), and the run is red with it. Production, approvals, main-only, one deploy at a time and the secrets handling are unchanged. Re-running a failed run by hand needs a new approval, as before.

**RR-I1 (30 Dec).** A try that ends as `RESULT: unreachable` now also prints this runner's own public address and the UTC time (one guarded look at an outside address service, IPv4 only; nothing about our server, no secret in the step). Later, a look-only list of the server's own bans and drops can be compared with those lines to see whether the timeouts come from banned runner addresses.

**Staging keeps its approval until DK-L1 is closed (auditor gate).** The `staging` environment keeps **Required reviewers**. Until then an automatic run starts by itself after green checks, builds, and then waits at the deploy job; the owner taps **Approve** (as for a manual run). Landing this change does not alter that. **Do not remove Required reviewers on `staging`, and do not plan it as the next step**, until DK-L1 is closed: today one deploy key serves both shops and the staging environment holds it, so with no reviewer any push to main would use a production-capable key with no human in the loop (a workflow change on main can target `sksprod`). DK-L1 closes when staging has its own deploy key whose server-side forced command accepts only `sksstaging`, and the production key lives in the `production` environment only. Only after that may Required reviewers be removed on `staging` (keep **Deployment branches = main**, the three environment secrets and no environment variables). Never on `production`. While reviewers are on, an older run that waits for approval holds the queue slot, so approve or reject runs in order; the deploy job's tip check (AS-L1) then drops an older run that is approved after a newer commit arrived.

### 9.2 Deploy access: the CI key, the forced command and the privilege path (VP-H1, VP-M1)

The rule: **nothing from the tarball runs as root, and the CI key can only hand over a file.**

**A. The key and the gate (VP-M1, minimum version).**
- The private half of the CI key is an environment secret on a GitHub environment named `production`. That environment **allows deployments from `main` only**, **requires the owner's review**, and **blocks self-approval** (the person who started the run cannot approve it). `staging` is a separate environment with its own key and its own target. No GitHub token is stored on the VPS, and no Cloudflare or Hostinger token is stored in CI.
- The workflow pins the server's SSH host key (a repository variable), so CI cannot be redirected.
- The box checks that the commit SHA in the request is on `main` by calling GitHub's public compare endpoint without a token (`compare/<sha>...main`; the answer must be `ahead` or `identical`) and **fails closed** if the call fails or is rate-limited [verify the response shape on build day]. This proves the commit is on `main`. It does not prove the tarball was built from it, which is why the manifest hashes below and the attestation upgrade matter.
- **Recommended upgrade (when convenient):** a build-provenance attestation made in the release job and shipped beside the tarball. The box verifies it offline against the workflow identity on `refs/heads/main` before extracting [verify the tool and that offline verification works with the bundle; installing it is a later step needing approval].

**B. On the box, the path in four small steps.**
1. **Forced command, spool only.** The `deploy` key is in `authorized_keys` with `restrict`, and `sshd` runs `sks-deploy-entry` (in its own last-sorting file, §3). That command reads the shop name and the 40-character commit SHA from the request, checks the shop name against a fixed list, then copies standard input into a spool file that only `deploy` owns (`/var/spool/sks-deploy/`, 0700 directory, 0600 file) and **stops at a size cap** (proposal 200 MB). Then it runs exactly one command: `sudo /usr/local/sbin/sks-deploy-root <shop> <sha>`.
2. **One exact sudoers line**, for that script only, no wildcard arguments, no `SETENV`, environment reset: `deploy ALL=(root) NOPASSWD: /usr/local/sbin/sks-deploy-root`. The script is root-owned and not writable by anyone else.
3. **The root script validates before it does anything.** The shop name must be in a fixed list and the SHA must match `^[0-9a-f]{40}$`. The spool path is built by the script, never passed in, and must be a regular file of the right owner and size. Then the `main` check above runs.
4. **Extract as an unprivileged user in a sandbox**, never as root. A dedicated user `sks-unpack` runs `tar` inside `systemd-run` with a private temporary directory, no network, no privileges to gain and one writable work directory. Before extracting, list the archive and **refuse the whole file** on any of: an absolute path, a `..` component, a symlink, a hard link, a device, a FIFO, a setuid, setgid or sticky bit, a duplicate path, or too many entries or too many bytes. Extract with no owners and no permissions kept (`--no-same-owner --no-same-permissions`), then re-scan the result for anything that is not a plain file or directory.

**C. Copy into the root-owned release, then check the copy (VP-L9).** After the sandboxed extract, the root script refuses the extract if it holds anything that is not a plain file or directory, then copies it into `/srv/sks/<shop>/releases/<sha>/` as `root:root` **following no links** (no dereference, no owners or modes kept), with directories 0755 and files 0644 set by the script. **Then, on that root-owned copy,** it checks every file's hash against the manifest, that no file exists that the manifest does not list, and that the manifest's commit SHA equals the SHA in the request. A failed check deletes the new release. **Only then** does it flip the symlink. This closes the gap between checking one tree and installing another. Nothing in the tarball is executed as root: no install scripts, no `.bin` files.

**D. Migrations never run as root.** `prisma migrate deploy` runs as a dedicated non-root user `sks-migrate`, inside the same kind of sandbox (a private temporary directory, no privileges to gain, network limited to loopback). The owner-role URL is passed as a **systemd credential** read from `/etc/sks/<shop>/migrate.env`, never as a command line argument and never to the app. The release artifact keeps the pinned `prisma` command line tool for this (CI prunes other dev dependencies) [Backend and DevOps confirm what `migrate deploy` needs at run time].

- **Rotation:** new key pair, update the environment secret, replace the line in `authorized_keys`, delete the old one. Do it when anyone with repository admin leaves.
- **Later hardening (the owner's call):** reach SSH only through the tunnel behind Cloudflare Access, then close port 22.

### 9.3 The deploy, step by step (per shop)

1. Spool, validate, extract and verify the manifest as in §9.2. Keep the last 5 releases.
2. If the release has a migration: take a **pre-deploy `pg_dump` of that shop into a root-only directory** (0700 directory, 0600 file; a timer deletes files older than 3 days), then run the migration step (§9.2 D). Migrations are additive, so the old code still runs against the new schema.
3. Flip `current` to the new release; `systemctl restart sks@<shop>`.
4. **Health gate.** On loopback the gate reads the lock secret as root and sends **both** `X-SKS-Origin-Lock` and `CF-Connecting-IP: 127.0.0.1`. In `cloudflare` mode a signed request without a client address is refused with 400 (VP-L2), so the second header is required. It calls `GET http://127.0.0.1:<port>/health/ready` every 2 seconds for up to 120 seconds (the erasure sync can take a while), then `GET /` and one product API read with the same headers. Pass = all return 200.
5. Pass: log "deployed `<sha>`" and finish. Fail: flip `current` back to the previous release, restart, repeat the gate, mark the run **failed** so CI is red, keep the failed release for inspection.
6. Database rollback is not automatic. Because migrations are additive, rolling the code back is enough. If a migration itself is the problem, restore the pre-deploy dump using §7.5 and tell the owner first.
7. The migration recovery runbook (`docs/migration-recovery.md`) is written for Render's start command. It must be rewritten for the VPS before the switch (DevOps, with the auditor). Until then it does not apply here.

## 10. The switch, in order

### 10.0 Hostname first (VP-M2)

**Why.** The live site runs on the hosting platform's default address. Cloudflare, Firebase, Turnstile and Razorpay's website check all need the owner's own domain. So change the hostname **once, first, on today's stack**. After that the VPS switch keeps the same hostname and only the DNS target changes (to the tunnel). Do it while Razorpay is still in test mode and order volume is low, in the owner's quiet time. Until the last click, both addresses keep working. The plan assumes **one domain (`<zone>`) with one subdomain per shop**: the SKS shop is `<shop-label>.<zone>` and its staging host is `<shop-label>-staging.<zone>`. **Which domain is `<zone>` is the owner's decision and is not made here.**

**Owner's clicks, in plain words** (we sit with the owner for each one; nothing starts until the owner says yes to domain work):
1. **Use the owner's existing Cloudflare login** if they already have one for Turnstile; otherwise make a free account with authenticator-app 2FA, with 2FA on before the zone is added.
2. **Zone onboarding checklist** (for this zone and any later one; a zone often already carries a live website and live mail, and moving its name servers must change neither):
   1. **List every record** in the registrar's DNS editor first (write it down or screenshot it). **Tell whoever runs the zone's other services (mail, the existing website) before the change**, not after.
   2. **Add the zone in Cloudflare (Free plan), then compare** Cloudflare's imported list with the registrar's and add whatever the automatic scan missed. DKIM keys at custom selectors and provider-verification TXT records are the ones most often missed.
   3. **Set every imported existing record to DNS-only** (grey cloud) so the existing site and mail behave exactly as before. Only the new `<host>` record is changed later, in step 3 and at the VPS switch.
   4. **Check CAA** (none, or it must include Cloudflare's certificate authorities) **and DNSSEC**: if a DS record exists at the registrar, turn DNSSEC off there **before** the name-server change, or the zone stops resolving.
   5. **Change the name servers** at the registrar to the two names Cloudflare shows, then **wait until Cloudflare says Active**.
   6. **Verify:** MX, SPF and DKIM answer through Cloudflare's name servers; a test mail works **both ways**; the existing website at the apex still loads.
   7. **Lock the account down, because it now controls the WHOLE zone, mail records included:** authenticator-app 2FA, the fewest members and API tokens possible, and **DNS change notifications ON**. Leave **zone-wide HSTS OFF** (or at least without `includeSubDomains` and `preload`) so the zone's other hosts are not bound by it; the shop's own app headers cover the shop.
   8. **Last step: turn DNSSEC ON for every zone**, whether or not it was on before, only after mail works both ways and the existing apex site loads. Enable DNSSEC in Cloudflare, add the DS record it shows at the registrar [verify the registrar's DS screen], and check that the zone validates (a DNSSEC checker shows a valid chain, and the site, mail and `<host>` still resolve). **Any future name-server move must REMOVE the DS at the registrar first**, or the zone stops resolving. This is a zone-wide change, so it needs the owner's permission, and the zone's other users hear about it with item 1.

**Touch no other zone.** Another zone gets this same checklist only when its site is ready.

**Zone hygiene checklist: for any zone that carries records you did not create** (a zone can arrive with mail, website or verification records set up by an earlier holder, a registrar, or a service nobody remembers). Tick each item; it is a checklist, not a finding.
1. **Before the name-server change, export the zone and list every record with who controls it** (the owner, a named person, or nobody who can be found). Keep the export with the onboarding notes.
2. **Mail the owner does not control, or does not want.** If the zone does not need mail, apply the **no-mail set**: a null MX `0 .`, an SPF record `v=spf1 -all`, and `_dmarc` = `v=DMARC1; p=reject; sp=reject; adkim=s; aspf=s`. Delete every DKIM selector and every verification TXT record that nobody can account for. If the zone does need mail, it keeps only the records of a provider the owner controls.
3. **Apex and `www` the owner does not control:** remove the records, or point them at the proxied redirect in item 5 below. Nothing at the apex or `www` stays under someone else's control.
4. **Account check.** No shop-critical account uses a login or recovery email at a zone mailbox the owner does not control. That covers: the admins' Google accounts, Razorpay, Hostinger (including the domain's contact email), Cloudflare, Firebase, GitHub, Vercel, Render and Upstash. Change each one to an address the owner controls **before** the mail records are locked down, or its recovery path is lost.
5. **Switch-day items:**
   - **CAA:** one record set limited to the certificate authorities Cloudflare uses for the edge certificate. **[verify]** the exact CA list against Cloudflare's current documentation, and **[verify]** how Cloudflare adds its own CAA records automatically; the set must not block the Universal SSL certificate (including its wildcard).
   - **Apex and `www` redirect to the shop host:** a Cloudflare Redirect Rule whose filter is **`hostname equals <zone> or hostname equals www.<zone>`**. **Never** "all incoming requests": that would catch every sibling shop in the zone. The apex and `www` need a **proxied placeholder record** for the rule to run on (an address from the documentation range such as `192.0.2.1`, or `100::`) **[verify]**. Use a **302** until the redirect is stable, then a 301.
6. **Gates (also in the checklist below):** mail is locked down (items 2 and 4) **before** the hostname switch; the apex and `www` are under the owner's control (item 3) **before** live payments. The account gates (Cloudflare 2FA, Razorpay test keys, the hard live-payments list) are in 10.0a.
3. **Add one DNS record for `<host>` as a CNAME to Vercel, DNS-only** (grey cloud, no proxy), and add `<host>` to the Vercel project, **only after the zone is Active and step 2, item 6, passed**. [verify Vercel's current guidance on putting Cloudflare's proxy in front of a Vercel site; until it is checked, stay DNS-only. At the VPS switch the record changes to the tunnel and is proxied.]
4. **Run the hostname-change checklist** (below), in order, each with its check.
5. **Make the platform's default address redirect-only** (a permanent redirect of every path to `<host>`), only after a clean few days on the new hostname and every item below is ticked. **The server accepts exactly one `AUTH_ORIGIN`**, so the owner flips `AUTH_ORIGIN` (and `ORIGIN`) on Render to `https://<host>` at the **same moment** the old platform address becomes redirect-only. Until then Turnstile hostnames and Firebase authorized domains list **both** hosts. The old Render address is already refused directly by the lock.

**Owner environment step before the edge release (B-1) ships:** on Render, add `ORIGIN_LOCK_EDGE=vercel` explicitly. B-1 makes the setting required with no default, so a missing value would stop the new API from starting. Render keeps the previous version serving when a deploy fails to start, so a missing value fails the **release**, not the site. The Backend release that ships B-1 still waits for the owner to confirm this. Soon both edges also need the lock secret (OE-L1); Backend confirms when.

**The hostname-change checklist:**

| Item | Where | Check |
|---|---|---|
| Firebase authorized domains | Firebase console, per project | both hosts are listed during the overlap; sign-in popup works on it. The old address stays until redirect-only is proven, then is removed |
| Turnstile hostnames | Cloudflare Turnstile widgets (admin sign-in, enquiries) | `<host>` added next to the old host; admin sign-in box and enquiry form both pass |
| Razorpay webhook URL | Razorpay dashboard (test mode now) | The URL is on `<host>`; a test webhook is accepted. Razorpay KYC's website step then uses the final address |
| `AUTH_ORIGIN` and `ORIGIN` | API environment on Render | Both are exactly `https://<host>`, flipped on Render at the same moment as the redirect (one exact value only); sign-in works |
| SEO canonical origin, sitemap, robots | `VITE_SITE_URL` in the storefront build (`scripts/storefrontSeo.ts` and the shared origin default) | The built pages, `sitemap.xml` and `robots.txt` show `<host>` only |
| Search Console | The owner's Search Console | A property for `<host>` added and verified; new sitemap submitted |
| WhatsApp links and message text | WhatsApp templates and any link the sender builds | Links use `<host>` |
| Release smoke target | `scripts/release-production.mjs`, constant `storefront` | Points to `<host>`; smoke passes |
| Default site origin in the shared head code | `shared/seoHead.ts` (`defaultSiteOrigin`) | Points to `<host>`; the SEO tests pass |
| Vercel stage inspection | `scripts/inspect-vercel-stage.mjs` | Points to `<host>` |
| Admin test fixture | `server/productionAdmin.postgres.test.mjs` (fixture origin) | Points to `<host>`; the test passes |
| Catalog reconcile origin | `server/reconcileCatalog.ts`, constant `origin` (a literal in its schema) | Changed in the same release; its test passes |
| Customer and admin sessions | Session cookies belong to the hostname (`__Host-` names) | Tell the owner everyone signs in again once |
| Zone mail (gate, before the hostname switch) | Zone hygiene checklist items 2 and 4 | Mail is on the owner's provider or on the no-mail set; no shop-critical account recovers through a mailbox the owner does not control |
| Apex and `www` (gate, before live payments) | Zone hygiene checklist items 3 and 5 | Both are removed or redirect to `<host>` under a hostname-filtered rule; the owner controls them |

### 10.0a Account gates (auditor 0b7f978, b963ed0)

Per-service two-step tests, in the order they bite. "Private-window test" means: sign in to the service in a private window with Google and see that it asks for the second factor after Google.

**Hostname flip (auditor 0b7f978).** Cloudflare's own 2FA is an **authenticator app or a security key (not email codes)**, shown by a Google sign-in in a private window that asks for it after Google.

**Before NEW Razorpay test keys (auditor b963ed0, HIGH now).**
- The Razorpay look is done: the **registered mobile is the owner's**; the team, keys and webhooks are known; the **settlement bank is the LLP's**.
- Razorpay **authenticator 2-step is ON**, with the SMS fallback on the owner's own phone.
- Any keys used anywhere are **generated only after that**.

**Live payments (HARD gate).**
- The Razorpay account and login email is **moved off the old Gmail** to a mailbox with strong 2-Step; a new password if there is one; **every key comes from the KYC'd LLP account and is made after 2-step was on**.
- **Render 2FA is on and tested** by a private-window Google sign-in (asked for the second factor = done; not asked = the owner accepts that in writing, or switches Render to email + password + TOTP).
- A look at the **OpenAI and Brevo Gmail scopes** (what they can read in the mailbox).
- The **old-mailbox All Mail, Spam and Trash search** for codes and unasked reset or new-login mails (auditor e15e819).
- A **re-check of the owner-accepted shop-mailbox items**: signed-in devices (including staff use of the phone that gets the Google prompt), app passwords, third-party apps, recovery options, Chrome sync.
- **Re-offer the Hostinger authenticator** (HM-H4), with new backup codes on paper.

**Hostinger connector (auditor 4991fc1).** The Hostinger connector (plugin) is **disconnected after use, or its read-only deny rules are confirmed**: the four change tools denied, the rest on ask, and the regex hook in place. An OAuth sign-in to it is account-wide, so it is not left connected.

**Optional after the build:** Google Advanced Protection on the shop mailbox, once two passkeys are on two different devices and backup codes are on paper.

### 10.1 The steps

| Step | What | Gate to pass |
|---|---|---|
| 0 | §10.0 complete: the shop lives on `<host>` on today's stack. | Checklist ticked; platform address redirect-only |
| 1 | Owner buys the VPS and does the §11 steps. DevOps hardens it (§3), builds the units, Postgres, tunnel and scripts. No customer data. | §3 acceptance; `systemd-analyze security` recorded |
| 2 | **Staging subdomain**, one level deep (`<shop-label>-staging.<zone>`), with its own database, Upstash, Firebase project, Razorpay test keys, lock secret and Turnstile widget. **Staging runs with `NODE_ENV=production` (OE-I1)**, because the `cloudflare` start-up refusals (secret required, report-only refused, non-empty `TRUSTED_PROXY_IPS` refused) apply only in production; `sks-set-env` fixes this value, and a staging that is not in production mode proves nothing about the lock. | Staging is up through the tunnel in production mode |
| 3 | **Auditor attack test** and **Tester full run** against staging: the abuse cases in §1.4, a port scan from outside (IPv4 and IPv6), a secrets sweep of the box, the full suites with the DML-only role (B-5), a signed-in session's account and order reads showing the cache **bypassed**, and the Google sign-in popup working behind Access. Critical and High findings: fix and retest. | Both sign off in writing |
| 4 | **Data-copy rehearsal.** First on generated fixture data (the mechanics), then a dump of the live database restored with `--no-owner --no-acl` into a **disposable** database, grants applied (§4.3), started against a throwaway Redis with the newest ledger export loaded, then dropped. Time every step. Also rehearse the reverse copy (VPS to old stack). Production data goes only into a disposable database, only after the owner agrees, and is deleted afterwards. | Written timings; `erasure_ledger reapplied=<n>` with n of at least 1 seen on a seeded case; reverse copy works |
| 5 | **Owner's quiet time** (the shop's lowest-traffic hour, announced). **VP-M7: the old stack must stop running, not only refuse requests.** The old API's background loops (the WhatsApp sender, the quote sweep, the erasure sweep) keep working while it returns 403, and keep-warm keeps waking it, so rows queued at the final dump would be sent twice and both stacks could act on the same Razorpay payment link. So, **at the start, before the final dump:** (a) the owner switches checkout off on the old stack (its checkout environment flag; Backend confirms the exact one); (b) keep-warm is disabled (the owner clicks **Disable workflow** on it in GitHub Actions, or the master runs `gh workflow disable` for it at switch time with the owner's go); (c) the owner **suspends the Render service** (Render dashboard, the service, **Suspend**). The shop's API is down from here until step 6, which is why this is the quiet hour. Then: final dump of the live database, restore into the shop's real database on the VPS, load the newest ledger export, start the shop, wait for `/health/ready`. | Gate §9.3 passes; smoke checks pass on the staging hostname pointed at the real data; Render shows Suspended and keep-warm shows disabled **before** the dump starts |
| 6 | **DNS switch** (owner, in Cloudflare): change the record for `<host>` to the tunnel and turn the proxy on. Re-enable checkout. **Second layer (VP-M3):** Render stays suspended; as well, rotate Render's `ORIGIN_LOCK_SECRET` **without** updating Vercel, so every `/api` call through the old edge gets 403, and make sure the Vercel project redirects every remaining address to the hostname. Keep the old secret value in the owner's password manager until retirement. Watch the first hour (§8). | External monitor green; a test order end to end in test mode; admin sign-in works behind Access; a request to the old address is redirected or refused, never served |
| 7 | **Fallback.** Keep Render and Vercel deployed but inert for **N days (proposal: 7)**. After the first real writes on the VPS the old data is stale, so the way back is: **resume Render only to run the rehearsed reverse copy** (VP-M7; keep checkout off and keep-warm disabled until the copy is verified), then restore Render's old lock secret, then flip DNS back, then re-enable keep-warm. For ordinary faults fix forward on the VPS. | Owner agrees N |
| 8 | **Retire** after N clean days: remove the keep-warm workflow, the Render and Vercel steps in the release script, the Vercel inspect job and `vercel.json` (B-6), the Render and Vercel secrets from GitHub, and the old services. Delete the old database copy after a final encrypted dump is stored, following the retention the owner approves. Rotate any credential that was ever on the old stack. | Checklist signed |

Rollback at each step: steps 0 to 5, customers on the old stack keep working (step 0 is reversible by pointing the records back and re-adding the old address). Step 6 within the first hours: flip the DNS record back, restore Render's old lock secret, run the reverse copy. After that, §7.5.

## 11. Owner-only steps, in plain words

1. **Secure your Hostinger account first, before buying.** Use **authenticator-app 2FA** (not text messages; **HM-H4, owner-accepted for now: the account runs on email codes to the shop mailbox, and the authenticator is re-offered before live payments on the VPS and before a second shop**), a **unique password** used nowhere else, keep the **recovery codes on paper or offline**, switch on **login alerts**, and **never share the login** (add people as collaborators if Hostinger allows). Whoever holds this account can reach the server's console, so treat it like the keys to the shop.
2. **Domain first (§10.0).** Tell us yes or no to domain work, and **whether anyone uses email on `<zone>`** (moving the name servers can break its mail). If yes: follow the **zone onboarding checklist** in §10.0 (list every record first, add the zone to Cloudflare Free, keep every existing record DNS-only, check CAA and DNSSEC, change the name servers, wait for **Active**, test mail both ways); then add the record for `<host>` that points it to Vercel; sign everyone in again once.
3. **On Render, add the setting `ORIGIN_LOCK_EDGE` with the value `vercel`** when we ask, and **before the edge release ships**. Type it yourself; it is not a secret. If it is missing the new release fails to start and Render keeps the old version serving, so the site stays up and the release waits for you.
4. **Buy Hostinger VPS KVM 2** (Ubuntu 24.04), in the data centre closest to customers.
5. **Make your SSH key on your own Windows computer** with the built-in tool (`ssh-keygen` in the Claude app's terminal; nothing to install). It makes two files. **Send us or paste into hPanel (VPS settings, SSH keys) only the public one** (the `.pub` file). The private file never leaves your computer, and nobody should ask for it.
6. **Make a free Cloudflare account** (or use the one you have) with authenticator-app 2FA. Add `<zone>` only after your yes in step 2.
7. **Create the tunnel** in Cloudflare's Zero Trust area (free), copy the token, and type it into the script's hidden prompt on the VPS. Do not paste it in chat.
8. **Type the live keys yourself** with the script (§5): the shop's database passwords (the script helps generate them), Upstash, the Firebase key, the Turnstile secret, Cloudinary, the WhatsApp token, and later the Razorpay live keys. The command is one line, run from the Claude app's terminal with the built-in `ssh`; you then type into a hidden prompt. Save each value in your password manager.
9. **Cloudflare Access on the admin paths (DK-7):** create an Access application covering **every** admin page and admin API route (we list them; there are several mounts), allow only your own and approved admin Google accounts, require one-time code or Google 2-step. Exclude exactly `POST /api/v1/webhooks/razorpay` and the public API. On staging, check the Google sign-in popup still works behind it.
10. **Create the monitoring account** (a free uptime service) with your email. Open a bucket account for backups when we ask (§12) and create a **write-only** key. The private backup recovery key stays offline with you.
11. **Approve the quiet time** and the number of fallback days (N). After the switch, tell us if anything looks wrong; the monitor will also email you.
    At the quiet time, **you** click **Suspend** on the Render service and **Disable workflow** on keep-warm in GitHub Actions (or tell the master you are ready and it runs `gh workflow disable` for you), before the final dump (VP-M7). Nothing resumes except to run the reverse copy in a fallback.

## 12. Open questions and risks

Owner decisions:
- **O1** Data centre location and snapshot add-on.
- **O2** **Decided:** the backup bucket is **Backblaze B2** (the owner chose it; the Backend recommended it, with Cloudflare R2 second because R2 tokens cannot be add-only and it would share an account with the front). Dump **every 6 hours, all year** (the master's default; the owner may change it): at most 6 hours of orders at risk, and no festival switch. A quota alert is set on the bucket. Prices and limits are `[verify]`. The checklist is in the build-day runbook ("Backblaze B2 backup bucket checklist"). Still open for the owner: confirm the 30-day retention (7.3).
- **O3** Monitoring service and which email.
- **O4** Fallback days N (proposal: 7).
- **O5** The two static sites: nginx on the VPS, or Cloudflare Pages.
- **O6** Whether to close SSH port 22 later and use Access SSH.
- **O7** Yes or no to domain work now (§10.0), whether the domain has email on it, and whether an existing Cloudflare login is used.
- **O8** The privacy-page wording about backups (task in §13).
- **O10 GATE: backup key per shop, before the second shop.** One key cannot keep shops apart, so one rclone key is acceptable for **one shop only** (auditor, 57fd7a9); no second shop goes on the box until this is done. Today `sks-backup` and `sks-set-env --backup` hold **one** rclone remote and **one** B2 key for all shops (restricted to the first shop's prefix). Before shop #2 goes on the box: one remote and one `writeFiles`-only key **per shop**, each restricted to that shop's `<shop>/` prefix (code work in both scripts, then the build-day B2 checklist again for the new key).
- **O9 Payments for each later shop** (decide before a second shop takes payments). The owner checks with the payment provider whether several brands may share one account.
  - **Ranked first: one payment-provider account per shop.** A key pair can capture, refund and read every payment and customer contact in its account, so sharing one undoes the per-shop isolation.
  - **A shared account is acceptable only with the owner's written acceptance AND all of these:**
    - each shop has its own webhook URL and secret;
    - events that are not this shop's are dropped before any payload is logged (event id only);
    - the refund path refuses a payment whose order is not this shop's;
    - one runbook step rotates the shared key on all shops together;
    - every shop's host is on the account's approved websites.

Risks and limits:
- **One VM is one failure point.** Snapshots and the 6-hourly dumps cover data, not hours of downtime. A second connector or a warm standby is later work.
- **Memory on 8 GB** is fine for six small shops; revisit at the fifth shop.
- **Facts I could not check offline** are marked `[verify]` (Cloudflare plan limits, Vercel's guidance on proxying, `cloudflared` flags, how hPanel's browser terminal logs in, Hostinger's snapshot and firewall screens including IPv6, bucket write-only support, the public compare API response, whether offline attestation verification works). Resolve each on build day, before relying on it.
- **The hPanel browser terminal** may use root login with a password. If so, §3 turns that off and it stops working; if it is a console it bypasses `sshd`. Either way the Hostinger account is root-equivalent (§11 step 1).
- **Migration recovery** and **Cache Rules parity** are rewrites on the VPS and are called out as tasks, not done. The only Cache Rules are the listed public reads; any signed-in read must show the cache as bypassed.
- **Owner time:** each new shop needs about five minutes of dashboard clicks (hostname route and DNS), because we do not hold a Cloudflare API token.
- **Customer data on one box:** keep the retention, the privacy-page wording and the deletion tool (R18) consistent with backup retention (§7.3).

## 13. Who does what, and the order of work

| Owner of the work | Tasks |
|---|---|
| Backend | B-1 to B-8 (§2.5); the hostname-change code items in §10.0 (`reconcileCatalog.ts`); the ledger export and load commands (B-8) |
| Database | Role, grant and restore script (§4.3, including the VP-L1 restore steps), confirm the migration owner and app split, confirm the Postgres version |
| DevOps | Host hardening (§3), units (§4.1), `sks-set-env`, `sks-new-shop`, `sks-deploy-entry`, `sks-deploy-root`, `sks-hostcheck`, backup timers (with the ledger export in its own unit), `sks-task`, the `release-vps` workflow job with actionlint and the `production` environment settings, the nftables rule (§2.4), rewrite of `docs/migration-recovery.md`, `release-production.mjs` `storefront` constant, retirement list |
| Frontend | Privacy-page wording: backups kept up to about six months, and a deletion is applied again on any restore (the owner approves the words); the Cache Rules list for static assets and the home lists; `VITE_SITE_URL` for the new hostname |
| Security auditor | Retest this revision; the staging attack test; review of the deploy scripts before the first deploy |
| Tester | Full run on staging with the runtime DML-only role; the restore drill including the re-deletion case (§7.4) |
| Owner | §11 and the decisions in §12 |

Nothing is bought or built until the owner says yes to the purchase. The deploy path (§9) is not built until its scripts have been reviewed.

## Revision log

- **Rev 1** (`46387ae`): first draft, reviewed by the security auditor: sound, no Critical.
- **Rev 2:** folds in every VP finding. Where each went: VP-H1 §9.2 (spool, one sudoers line, sandboxed extract, manifest, non-root migrate); VP-M1 §9.2 A; VP-M2 §10.0, §11, §12 O7; VP-M3 §10.1 steps 6 and 7; VP-M4 B-1 and B-2 (§2.5); VP-M5 §5.3, §11 steps 1 and 5, §12; VP-M6 §7.1 to §7.5, B-8, §13; VP-L1 §4.3, §10.1 step 4; VP-L2 §2.3, §5.2, §9.3; VP-L3 §3; VP-L4 §3, §4.1; VP-L5 §4.1, §5.2; VP-L6 §2.2; VP-L7 §2.4. Also: no plain dump on disk (§7.2), pre-deploy dumps root-only and deleted after 3 days (§9.3), bucket quota alert (§7.3), signed Node checksum (§4.2), IPv6 firewall check (§3), Access routes and sign-in popup test (§2.2, §11).
- **Rev 3:** folds in the auditor's pass of rev 2 (`80c1337`) and four follow-ups. VP-M7 §10.1 steps 5 to 7 and §11 (suspend Render and disable keep-warm before the final dump; resume Render only for the reverse copy); VP-L8 `<zone>` and `<host>` placeholders throughout, no real domain or registrar state in this file; VP-L9 §9.2 C (copy into the root-owned release first, check the copy, then flip); VP-L10 §7.2 (ledger export in its own sandboxed unit, `REDIS_URL` as a credential, export before dump). Also: the `<zone>`/`<host>` wording of §10.0 and §10.1 (one domain, one subdomain per shop; the domain itself is still the owner's choice); `db:import-catalog` runs with the owner role, never the app role (§4.3); OE-L2 operator scripts that read the full environment run through `sks-task` (§4.3); OE-I1 staging runs with `NODE_ENV=production` (§10.1 step 2); the owner adds `ORIGIN_LOCK_EDGE=vercel` on Render before the edge release (§10.0, §11).
- **Rev 3a:** owner's domain decision relayed (placeholders only): zone onboarding checklist and the one-label design rule in §10.0, §2.1 and §2.2; "repeat for each new zone" list; the extra code touchpoints and the single-`AUTH_ORIGIN` flip in the §10.0 table. The code changes come later from Frontend and Backend.
- **Rev 3b:** payments go-live items. PG-L1: `RAZORPAY_WEBHOOK_SECRET` is now generated by `sks-set-env` (32 or more random characters), shown once like the lock secret, for the owner to paste straight into Razorpay's webhook settings. PG-L2 §2.2: the rate-limit rule and Access skip exactly `POST /api/v1/webhooks/razorpay`; narrow managed-WAF skip to check; a [verify] on Razorpay's delivery log. One lock secret per host. §6: the reconciler timer; `CHECKOUT_MODE` in the manifest.
- **Rev 3c:** PS-L1 the screen clear also clears scrollback; PS-L2 a generated secret on a live shop gets its own `--only` run, and a failed gate names every generated secret that was not kept; PG-M1 the `closing` pause mode in the manifest and §6, reconciler timer enabled in `closing` too.
- **Rev 3d:** zone hygiene checklist added to §10.0 (zones with records you did not create: export first, no-mail set, apex and `www`, account check, CAA, hostname-filtered redirect) and two gates in the hostname-change table.
- **Rev 3e:** §12 O9 added: payments for each later shop (one provider account per shop ranked first; the conditions for a shared account).
- **Rev 3f:** PG2-L1: `sks-set-env <shop> --leave-payments`, the supported closing-to-off step (one write, confirmation, gate, reconciler timer disabled).
- **Rev 3g:** LS-L1: the reconciler timer follows the mode `sks-set-env` just wrote (on for staging, live, closing; off for off); re-entering payments is a full run with the mode and both keys.
- **Rev 3h:** §3.1 Monarx (owner's choice 18 Dec, auditor SC-M1, conditions 1 to 7, scope-based test for condition 3); runbook: reinstall step if the codes mailbox lacked a strong second factor.
- **Rev 3i:** the reconciler unit runs `reconcilePayments.js --once` (the script is a loop without it); timer adds `RandomizedDelaySec=60`; interval stays 10 minutes as in the payments spec.
- **Rev 3j:** reconciler timing from the Backend's worst case (165 s): timeout 300 s stays, interval counted from the end of a run (`OnUnitInactiveSec=10min`); unit comment says non-zero on a failed pass is intended; selftest keeps the timeout between the worst case and the interval.
- **Rev 3k:** HM-H1 (account gate): the build-day runbook starts with the account gate and a reinstall from a plain image before any work on the box; the conditional reinstall step is superseded.
- **Rev 3l:** TM-L1: the reconciler timer also has `OnActiveSec=1min` (the first enable comes long after boot), with a build-day proof step (20b).
- **Rev 3m:** HM-H1 follow-up: gate order fixed (firewall and snapshot before the first SSH; host key read in the browser terminal), every account on the old mailbox checked, general incident rule, ed25519-pinned first connection, one sitting from first SSH to hardening.
- **Rev 3n:** runbook: reconciler proof window about 4 minutes (random delay also applies to the first pass); one source for the host key fingerprint; Hostinger sign-in must be its own password plus authenticator with no linked social login.
- **Rev 3o:** repair: revisions 3l to 3n had overwritten the title and status lines; restored, and moved into this log. No content change.
- **Rev 3p:** O2 decided: Backblaze B2, dump every 6 hours (timer 20:30, 02:30, 08:30, 14:30 UTC; hostcheck alarm at 8 hours); retention proposal (age-only, 90 days) replaces the 7/4/6 tiers; B2 build-day checklist; today's scripts hold one backup key for all shops (per-shop remote is code work before a second shop).
- **Rev 3q:** B2 requirements from the auditor (58a188d): compliance-mode Object Lock with a 30-day default retention (replaces my 7-day governance / 90-day proposal), account hygiene, proofs with the real key (a to f), offline read key and age identity, weekly off-server check, poisoning note, B2 named in the privacy page task.
- **Rev 3r:** retention fixed as lock = keep = 30 days (compliance mode; no unlocked window), tiers removed, history 30 days; O10 per-shop backup key before shop #2.
- **Rev 3s:** O10 is a gate before shop #2 (auditor 57fd7a9); build-day step 21 expects a second same-name upload to make a new version, not fail.
- **Rev 3t:** HM-H1 gate update: six look-only hPanel screenshots start the sitting; HM-H4 (Medium, owner-accepted, auditor 3c022c7) no authenticator for now, re-offered before live payments and before a second shop; the old-mailbox search moved to before live payments (auditor e15e819).
- **Rev 3u:** HM-H3 (old-mailbox account sweep) does not block the reinstall; timings: GitHub today, Cloudflare before the hostname flip and first app deploy, Render, Vercel and Razorpay before live payments.
- **Rev 3v:** account gates added as 10.0a: Cloudflare 2FA before the hostname flip (auditor 0b7f978), Razorpay look and 2-step before new test keys (HIGH, b963ed0), the hard live-payments list, optional Advanced Protection.
- **Rev 3w:** the HM-H3 timing for Razorpay is before the new test keys (HIGH), not only before live payments.
- **Rev 3x (18 Dec build day):** harden-host.sh fixes (allowusers check reads every line; dry run no longer needs the target directory). Runbook: login-time rule (120 s before the lock-down, 20 s after; copy the passphrase first), one try at a time against the ufw and fail2ban limits, refusal proofs from the PC, break-glass = hPanel recovery mode (not "reset root password"), the browser terminal stops after the lock-down, hPanel root-password change can silently fail (prove with `/etc/shadow` change time), snapshots are one-slot, next-day undo points (no paid backups; OS recovery = reinstall plus scripts, data recovery = B2). Plan: section 3.1 records the on-box Monarx inventory (SC-M1 scope and apt-key fingerprint stay open), 10.0a gains the Hostinger connector line, and `sks-reconcile@` is never enabled before `--once` ships.

## Sources inside this repo

`server/security/originLock.ts`, `server/index.ts`, `server/app.ts`, `server/staticSite.ts`, `server/config/environment.ts`, `server/security/requestLog.ts`, `docs/customer-data-deletion-spec.md` (§9), `docs/ENVIRONMENT_VARIABLES.md`, `docs/migration-recovery.md`, `.github/workflows/security.yml`, `.github/workflows/keep-warm.yml`, and the Cloud guide on `codex/hostinger-deploy`.
