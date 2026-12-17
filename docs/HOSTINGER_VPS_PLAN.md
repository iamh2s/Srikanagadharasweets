# Hostinger VPS move and security plan

Status: **draft for auditor review.** Nothing is bought, installed or changed. Base: main `e434b02`. Written 17 Dec by DevOps.

This replaces the Cloud-plan route for the first shop. The Cloud guide on `codex/hostinger-deploy` (`docs/HOSTINGER_DEPLOYMENT.md`) stays as reference. Its MySQL line is parked, not deleted.

Placeholders used everywhere: `<shop>` (short lowercase name), `<host>` (the shop's public hostname), `<port>` (the shop's local port). No real hostnames, addresses or secrets belong in this file.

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
| D8 | Backups | Hostinger snapshots **plus** a nightly encrypted `pg_dump` per shop to a bucket the server can write to but not delete from. | A hacked server cannot erase its own backups (§7). |
| D9 | Deploys | CI builds once; the VPS never runs `npm`. A forced-command deploy key, a health gate, a symlink rollback. | No build tools or broad tokens on the production host (§9). |
| D10 | Switch | Staging subdomain, auditor attack test, Tester full run, data rehearsal, quiet time, DNS flip, old stack kept N days. | Reversible at every step (§10). |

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
| | No inbound path; the app refuses requests without the secret header (403) | `read` deletes every forwarding header first | | Same | Same | Secret is in a 0600 file per shop; optional uid-only loopback rule (§2.4) |
| B3 | Shop A user connects to shop B's port | Shop A writes shop B's files | | Shop A reads shop B's env or DB | One shop eats all memory | Shared kernel, shared root |
| | Per-shop lock secret | Own user, read-only releases, `ProtectSystem=strict` | | 0600 files, DB `CONNECT` revoked from PUBLIC | `MemoryMax`, `TasksMax` per unit | `NoNewPrivileges`, empty capability set, patching |
| B4 | Stolen DB password used from elsewhere | Runtime role can drop tables | | Dump copied off | Connection exhaustion | Runtime role is DML-only |
| | Postgres on localhost only | Separate owner (DDL) and app (DML) roles | | Roles per database | Small pool per shop | |
| B5 | Attacker pushes a build | Poisoned artifact | Deploy log with the commit SHA | CI secrets leaked | n/a | Deploy key runs only one command |
| B6 | Password guessing, stolen key | Edited sshd config | Audit via journald, `last` | Keys on laptops | Account lockout | Keys only, no root login, 2FA on Hostinger |
| B7 | Forged webhook | Replay | Idempotent order updates | n/a | Webhook flood | Signature check; path exempt only from the lock, never from the signature |
| B8 | Fake backup uploaded | Backup edited or deleted by an intruder | Bucket access log | Plain dump read by provider | Bucket full | Server key is write-only; dumps encrypted to keys the server does not hold |

### 1.4 Abuse cases (each becomes a test, §10 step 3)

1. A visitor sends `CF-Connecting-IP: <any>` and `X-Forwarded-For` to dodge rate limits. Expect: ignored, limit applies to the real address.
2. A visitor sends `X-SKS-Origin-Lock: <guess>`. Expect: replaced by Cloudflare's rule; request is signed with the real secret, not the guess.
3. Someone finds the origin and calls it directly. Expect: no listener on any public port; a scan from outside finds only SSH.
4. A process under shop A's user calls `127.0.0.1:<shop B port>`. Expect: 403 `ORIGIN_LOCKED` (and, if the optional rule is on, a refused connection).
5. A forged Razorpay webhook (valid path, bad signature, or replayed). Expect: rejected; no order changes.
6. A deploy with a broken build or migration. Expect: health gate fails, previous release is back within a minute, CI is red.
7. The server is wiped by an intruder. Expect: the off-server encrypted dumps are intact (write-only key) and the restore drill works from them.
8. A customer is erased, then a backup from before the erasure is restored. Expect: the startup ledger sync re-erases them and logs `erasure_ledger reapplied=<n>` before `/health/ready` turns 200.
9. A stolen admin session cookie. Expect: Cloudflare Access (owner step, §11) blocks the admin path before the cookie is checked; the existing session idle limit still applies.
10. One shop's env file leaks. Expect: only that shop's Postgres role, Redis, Firebase project and Razorpay account are exposed, and each can be rotated alone.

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
- Shops listen on `127.0.0.1` only (`HOST` defaults to it in `server/config/environment.ts`). No nginx is needed for the shops. The two static sites use a small nginx on loopback (§4.5).
- Verify on build day [verify]: the exact `cloudflared` service flags and how it reads `TUNNEL_TOKEN`. No downloads were done for this plan.

### 2.2 Cloudflare zone settings (owner clicks, DevOps lists them)

- SSL/TLS full (strict) is irrelevant for the tunnel hop, but set Always Use HTTPS and a minimum of TLS 1.2. HSTS stays in the app (Helmet sets it in production).
- Managed WAF rules on (the free managed set). Bot Fight Mode: if it blocks the Razorpay webhook, add a skip rule for `POST /api/v1/webhooks/razorpay` [verify on staging].
- One rate-limit rule (the Free plan allows one) on the sign-in and enquiry paths, as a second layer on top of the app's limits.
- Cache Rules: cache `/assets/*` (hashed names, long life). Never cache `/api/*` by default. The Vercel setup edge-caches the home product lists (R7); reproduce only what `vercel.json` does today, as explicit Cache Rules that respect the origin's `Cache-Control`. The Frontend/Backend owner confirms the list before switch.
- Request Header Transform Rule per shop: **Set static** `X-SKS-Origin-Lock` = that shop's secret, for `(http.host eq "<host>")`. This is the same rule the Cloud guide describes in §7.4. The Free plan allows 10 rules; past 10 shops use one rule over a host set [verify on the owner's plan].
- Cloudflare Access on the admin paths (owner step, DK-7): see §11.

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
5. Exempt paths, by design: `GET /health/live` and `POST /api/v1/webhooks/razorpay` (signature-checked in the app). In `cloudflare` mode `GET /health/ready` is **not** exempt (the code exempts it only for `vercel`). Consequences: the external uptime monitor goes through Cloudflare, so it is signed; the on-box deploy gate reads the secret as root (§9.3).

### 2.4 Optional extra: only the tunnel may connect to shop ports

Add an `nftables` rule on loopback that accepts connections to the shop ports only from the `cloudflared` uid and root, and drops the rest. It is four lines and makes abuse case 4 a refused connection instead of a 403. The auditor decides whether it is worth the extra thing to maintain.

### 2.5 Code changes the Backend must make (from reading `originLock.ts`, `app.ts`, `index.ts`)

| ID | Change | Where | Note |
|---|---|---|---|
| B-1 | Add `ORIGIN_LOCK_EDGE` = `vercel` (default) or `cloudflare`; pass it to `originLock(...)` | `server/config/environment.ts`, `server/index.ts:259` | Default keeps Render and Vercel unchanged during the fallback period |
| B-2 | In production with `ORIGIN_LOCK_EDGE=cloudflare`, **refuse to start** without `ORIGIN_LOCK_SECRET`, and refuse `ORIGIN_LOCK_REPORT_ONLY=1` | same | Today the secret is optional and the lock is simply off if it is missing. The VPS must fail closed |
| B-3 | Confirm no code path trusts a forwarded header when `TRUSTED_PROXY_IPS` is empty (the current `app.ts:140-153` middleware deletes them) and add one test with both headers forged | `server/*.test.mjs` | Abuse case 1 |
| B-4 | Check every rate-limit key and the sign-in throttle use `req.ip` after the lock, and decide how IPv6 clients are keyed (per /64 is the usual choice) | rate-limit setup in `server/index.ts` | A visitor with a whole /64 can otherwise rotate addresses |
| B-5 | Run the full API and Postgres suites with the **DML-only runtime role** (§4.3) | tests | Proves the app never needs DDL at runtime |
| B-6 | Keep the single source of security headers in the Express app (`server/staticSite.ts` already copies `vercel.json`). At switch, delete the `vercel.json` copy | `server/staticSite.ts` | The file's own comment says to do this at the switch |
| B-7 | Optional: accept a Unix-socket database URL (`host=/var/run/postgresql`) and test it with `z.url` | `server/config/environment.ts` | Would remove the database password. Baseline is loopback plus password, which needs no change |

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
   AllowTcpForwarding no
   ClientAliveInterval 300
   ClientAliveCountMax 2

   Match User deploy
       ForceCommand /usr/local/sbin/sks-deploy-entry
       PermitTTY no
   ```
   Check with `sshd -t`, reload, open a **new** session as `sksadmin`, and only then close root.
4. **Firewall, two layers.** Hostinger's panel firewall (outside the VM, so root on the VM cannot change it) allows inbound **TCP 22 only**. Inside: `ufw default deny incoming`, `ufw default allow outgoing`, `ufw limit 22/tcp`, `ufw enable`. Tunnel traffic is outbound, so nothing else opens.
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
9. **sysctl and misc.** Defaults are acceptable. Add `kernel.dmesg_restrict=1` and make `/proc` `hidepid=2` so a shop user cannot list other users' processes (`/proc/<pid>/environ` is already owner-only, this hides the command lines too).
10. **Acceptance for this section:** key login works, root and password login are refused, `ufw status` is as above, an outside port scan finds only 22, `systemctl list-unit-files --state=enabled` is reviewed and short.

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
| `/etc/sks/<shop>/env` | `sks-<shop>:sks-<shop>`, **0600** | The shop's runtime secrets |
| `/etc/sks/<shop>/migrate.env` | `root:root`, **0600** | The database owner role's URL, used only during a deploy |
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

- Same version as CI (`24.22.1` in `.github/workflows/security.yml`). Install the official Linux x64 tarball into `/opt/node-<version>` (root-owned), verify its published checksum, and point `/opt/node` at it. No `npm` or build tools run on the box.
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

- Reads a **manifest of names only** committed in the repo (no values, with a pattern per name that mirrors `server/config/environment.ts`, for example `ORIGIN_LOCK_SECRET` must match `^[A-Za-z0-9]{40,}$`).
- For each name it prompts with hidden input (`read -rs`), validates the pattern, and shows only "set (N characters)". Nothing is echoed, put in a command line, or left in shell history (it runs with history off).
- Multi-line values (the Firebase service-account JSON) are read until end-of-input with echo off, then checked as JSON, and the `project_id` must equal `FIREBASE_PROJECT_ID`.
- It writes to a temporary file in the same directory with mode 0600, `chown`s it to the shop user, then `mv`s it into place so a reader never sees a half-written file. It keeps the previous file as `env.prev` (0600) until the next successful start.
- It generates `ORIGIN_LOCK_SECRET` itself when asked (`openssl rand`), shows it **once** so the owner can paste it into the Cloudflare rule, and does not store it anywhere else.
- It restarts `sks@<shop>` and runs the health gate (§9.3). On failure it restores `env.prev` and restarts again.
- It can set one name only (`sks-set-env <shop> --only NAME`) for rotations, and it logs "name changed" (never the value) to the journal.
- The same script handles the tunnel token (`sks-set-env --tunnel`) and the backup bucket credentials.

### 5.3 Where the owner runs it

Preferred: **SSH from the owner's own computer** with their key (the secret then crosses only their machine and the encrypted SSH link). Fallback: Hostinger's browser terminal in hPanel (works without SSH, but the keystrokes pass through Hostinger's web console, so use it only if SSH is not available). Every live value is also saved by the owner in their password manager. Razorpay live keys: owner only, after the payments gate (see `docs/project-plan.md`).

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
- If a loop's dependency (Redis, WhatsApp) is down it logs a `*_unavailable` label and retries on its next tick; the process stays up.

## 7. Backups

### 7.1 Layers

| Layer | What | Frequency | Held where | Restores |
|---|---|---|---|---|
| Hostinger snapshot | Whole VM, crash-consistent | Automatic if the plan offers it [verify], and by hand before every OS upgrade and before the cutover | Hostinger | Fast return to a known box. Not the data backup of record |
| Nightly dump | `pg_dump -Fc` per shop, encrypted | Nightly at about 23:00 IST, plus one before every deploy that has a migration | Off-server bucket (§7.3) | Data. RPO about 24 hours (owner may choose more often; the database is small) |
| Redis (Upstash) | Rate limits, the erasure ledger | Provider's own persistence | Upstash | The ledger is also refilled from the database's `CustomerErasure` rows at startup |

### 7.2 The nightly job (systemd timer, one unit per shop)

1. As the `postgres` OS user (peer auth): `pg_dump -Fc <shop>`.
2. Encrypt with `age` to **two recipients**, both public keys only on the server: the owner's key (private half offline, in the owner's password manager) and the operator's restore-test key (private half on the operator's machine, never on the server).
3. Name: `<shop>-<UTC date>.dump.age`. Keep 3 days locally in `/var/backups/sks/` (0700, `postgres`).
4. Upload with `rclone` using a key that can **create but not delete or overwrite** (write-only). The bucket has versioning or object lock and lifecycle rules do the expiry, so a stolen server key cannot erase history.
5. Sanity: refuse and alert if the dump is smaller than half of yesterday's or the upload fails. The timer's success pings the heartbeat monitor (§8.1).

### 7.3 Retention (set as bucket lifecycle rules)

7 daily, 4 weekly, 6 monthly per shop. Erased customers are re-erased on any restore by the ledger, so this retention is safe to state in the privacy page; the owner approves the wording. Bucket provider is an owner decision (§12); it must support write-only keys and versioning or object lock [verify].

### 7.4 Monthly restore test (operator, on a disposable database)

1. Download last month's newest dump and decrypt it **on the operator's machine** with the restore-test key.
2. Restore into a disposable local PostgreSQL (never the production database). Check: `pg_restore` finishes, row counts are plausible, `prisma migrate status` is clean.
3. Start the API at the matching release against that database, a throwaway local Redis and dummy third-party settings. Expect `/health/ready` 200 and the startup line `erasure_ledger reapplied=<n>` (`n` can be 0 with a fresh ledger).
4. Record date, dump name, result and elapsed time in the ops log (no data). Drop the disposable database.

### 7.5 Real restore (disaster)

1. Stop `sks@<shop>`. Keep the shop's Upstash database as it is (it holds the ledger).
2. Restore the chosen dump into a new database, check, then swap names (or point `DATABASE_URL` at it).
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

### 8.3 Logs and the monthly checklist

- journald: persistent storage, `SystemMaxUse=500M`, `MaxRetentionSec=30day`, rate limits left on.
- The application logs are already redacted by design: `server/security/requestLog.ts` writes only the method, a registered route template, status, duration and a request ID; the lock's report lines carry counts, never addresses or header values. **Do not add any component that logs full URLs or client addresses**: no nginx access log in front of the shops, `cloudflared` at `warn`. If logs are ever copied off the box, redact first.
- Monthly (30 minutes): Node and `cloudflared` versions against their security notes; `apt` pending; `systemd-analyze security` score unchanged; ban list size; last restore test date; unused users and keys; backup bucket credentials still write-only.

## 9. Deploys and rollback

### 9.1 Build once in CI

The existing `security.yml` jobs (inspect-stage, verify, browser) stay. A new release job on `ubuntu-24.04` builds each shop's artifact with that shop's `VITE_*` public values, prunes dev dependencies, writes a manifest (commit SHA, sha256 of every file) and produces a tarball. Render and Vercel deploys stay in `scripts/release-production.mjs` until retirement; the VPS job is added beside them and becomes the primary at the switch. Workflows are checked with actionlint before they land.

### 9.2 Least-privilege deploy key

- A dedicated key pair for CI. The **private** half is a GitHub **environment** secret on an environment named `production` with a required reviewer (the owner's approval gate); a separate `staging` environment has its own key and target. No GitHub token is stored on the VPS and no Cloudflare or Hostinger token is stored in CI.
- On the box the key is in `deploy`'s `authorized_keys` with `restrict`, so it has no shell, no forwarding, no terminal, and the `sshd` `Match User deploy` forced command (§3) runs `sks-deploy-entry`. That command accepts one shop name from a fixed list and the tarball on standard input, and nothing else.
- The workflow pins the server's SSH host key (a repository variable) so CI cannot be redirected.
- `sks-deploy-entry` verifies the manifest against the tarball and refuses anything whose commit SHA is not on `main` [verify how CI proves this, for example by passing the SHA and checking it was built by the workflow run].
- Rotation: new key pair, update the environment secret, replace the line in `authorized_keys`, delete the old one. Do it when anyone with repository admin leaves.
- Later hardening (the owner's call): reach SSH only through the tunnel behind Cloudflare Access, then close port 22.

### 9.3 The deploy, step by step (per shop)

1. Unpack into `/srv/sks/<shop>/releases/<sha>/`, `root:root`, read-only. Keep the last 5 releases.
2. If the release has a migration: take a pre-deploy `pg_dump` of that shop (kept 3 days), then run `prisma migrate deploy` with `migrate.env` (owner role) from the new release. Migrations are additive, so the old code still runs against the new schema.
3. Flip `current` to the new release; `systemctl restart sks@<shop>`.
4. **Health gate:** read the lock secret from the env file as root and call `GET http://127.0.0.1:<port>/health/ready` with the lock header, every 2 seconds for up to 120 seconds (the erasure sync can take a while). Then `GET /` and one product API read through the same path. Pass = all return 200.
5. Pass: log "deployed `<sha>`" and finish. Fail: flip `current` back to the previous release, restart, repeat the gate, mark the run **failed** so CI is red, keep the failed release for inspection.
6. Database rollback is not automatic. Because migrations are additive, rolling the code back is enough. If a migration itself is the problem, restore the pre-deploy dump using §7.5 and tell the owner first.
7. The migration recovery runbook (`docs/migration-recovery.md`) is written for Render's start command. It must be rewritten for the VPS before the switch (DevOps, with the auditor). Until then it does not apply here.

## 10. The switch, in order

Same hostname throughout, so Firebase authorized domains, the Turnstile hostname and the Razorpay webhook URL do not change. **Do it while Razorpay is still in test mode and order volume is low.**

| Step | What | Gate to pass |
|---|---|---|
| 1 | Owner buys the VPS and does the §11 steps. DevOps hardens it (§3), builds the units, Postgres, tunnel and scripts. No customer data. | §3 acceptance; `systemd-analyze security` recorded |
| 2 | **Staging subdomain**, one level deep (`<shop>-staging.<domain>`), its own database, Upstash, Firebase project, Razorpay test keys, lock secret and Turnstile widget. | Staging is up through the tunnel |
| 3 | **Auditor attack test** and **Tester full run** against staging. The abuse cases in §1.4, a port scan from outside, a secrets sweep of the box, plus the full suites (including Postgres, browser, SEO and checkout). Critical and High findings: fix and retest. | Both sign off in writing |
| 4 | **Data-copy rehearsal.** First on generated fixture data (the mechanics), then a dump of the live database restored into a **disposable** database on the VPS, checked, started against a throwaway Redis, and dropped. Time every step. Also rehearse the reverse copy (VPS to old stack). Production data goes only into a disposable database, only after the owner agrees, and is deleted afterwards. | Written timings; the `erasure_ledger reapplied=<n>` line seen; reverse copy works |
| 5 | **Owner's quiet time** (the shop's lowest-traffic hour, announced). Switch checkout off on the old stack (its checkout environment flag; Backend confirms the exact one), final dump of the live database, restore into the shop's real database on the VPS, start the shop, wait for `/health/ready`. | Gate §9.3 passes; smoke checks pass on the staging hostname pointed at the real data |
| 6 | **DNS switch** (owner, in Cloudflare): change the record for `<host>` to the tunnel. Proxied records take effect within minutes. Re-enable checkout. Watch the first hour (§8). | External monitor green; a test order end to end in test mode; admin sign-in works behind Access |
| 7 | **Fallback.** Keep Render and Vercel deployed but receiving no traffic for **N days (proposal: 7)**. After the first real writes on the VPS, the old stack's data is stale, so going back means the rehearsed reverse copy, not a simple flip. The fallback's purpose is "VPS is unusable"; for ordinary faults fix forward on the VPS. | Owner agrees N |
| 8 | **Retire** after N clean days: remove the keep-warm workflow, the Render and Vercel steps in the release script, the Vercel inspect job and `vercel.json` (B-6), the Render and Vercel secrets from GitHub, and the old services. Delete the old database copy after a final dump is stored encrypted, following the retention the owner approves. Rotate any credential that was ever on the old stack. | Checklist signed |

Rollback at each step: steps 1 to 5, nothing customer-facing changed. Step 6 within the first hours: flip the DNS record back and run the reverse copy. After that, §7.5.

## 11. Owner-only steps, in plain words

1. **Buy Hostinger VPS KVM 2** (Ubuntu 24.04), in the data centre closest to customers. Turn on **two-step sign-in (2FA)** for the Hostinger account first, and use a strong password that is only for Hostinger. Never share the login; add people as account collaborators if Hostinger allows.
2. **Add our SSH public key** in hPanel (VPS settings, SSH keys). We send only the public key. You never paste or send a private key, and nobody should ask for one.
3. **Make a free Cloudflare account** with two-step sign-in. Add the domain **only after you say yes to domain work**, then change the nameservers at the registrar as Cloudflare shows. We guide each click. Nothing else changes until you approve.
4. **Create the tunnel** in Cloudflare's Zero Trust area (free), copy the token, and type it into the script's hidden prompt on the VPS. Do not paste it in chat.
5. **Type the live keys yourself** with the script (§5): the shop's database passwords (the script helps generate them), Upstash, Firebase key file, Turnstile secret, Cloudinary, WhatsApp token, and later the Razorpay live keys. Save each in your password manager.
6. **Cloudflare Access on the admin paths (DK-7):** create an Access application for the admin page path and `/api/v1/admin`, allow only your own and approved admin Google accounts, require one-time code or Google 2-step. Exclude `/api/v1/webhooks/razorpay` and the public API.
7. **Create the monitoring account** (free uptime service) and give it your email. Open a bucket account for backups when we ask (§12) and create a write-only key; the private recovery key for backups stays offline with you.
8. **Approve the quiet time** and the number of fallback days (N).
9. After the switch: tell us if anything looks wrong on your phone first. The monitor will also email you.

## 12. Open questions and risks

Owner decisions:
- **O1** Data centre location and snapshot add-on.
- **O2** Backup bucket provider, and how often to dump (nightly, or more often during festivals).
- **O3** Monitoring service and which email.
- **O4** Fallback days N (proposal: 7).
- **O5** The two static sites: nginx on the VPS, or Cloudflare Pages.
- **O6** Whether to close SSH port 22 later and use Access SSH.

Risks and limits:
- **One VM is one failure point.** Snapshots and nightly dumps cover data, not hours of downtime. A second connector or a warm standby is later work.
- **Memory on 8 GB** is fine for six small shops; revisit at the fifth shop.
- **Facts I could not check offline** are marked `[verify]` (Cloudflare plan limits, `cloudflared` flags, Hostinger's snapshot and firewall screens, bucket write-only support). Resolve each on build day, before relying on it.
- **Migration recovery** and **Cache Rules parity** are rewrites on the VPS and are called out as tasks, not done.
- **Owner time:** each new shop needs about five minutes of dashboard clicks (hostname route and DNS), because we do not hold a Cloudflare API token.
- **Customer data on one box:** keep the retention, privacy-page wording and deletion tool (R18) consistent with backup retention (§7.3).

## 13. Who does what, and the order of work

| Owner of the work | Tasks |
|---|---|
| Backend | B-1 to B-7 (§2.5) |
| Database | Role and grant script (§4.3), confirm the migration owner/app split, confirm the Postgres version |
| DevOps | Host hardening (§3), units (§4.1), `sks-set-env`, `sks-new-shop`, `sks-deploy-entry`, `sks-hostcheck`, backup timers, the `release-vps` workflow job with actionlint, rewrite of `docs/migration-recovery.md`, retirement list |
| Frontend | Confirm the Cache Rules list for static assets and the home lists; no source change expected |
| Security auditor | Review this plan before anything is bought; the staging attack test; the nftables option (§2.4) |
| Tester | Full run on staging with the runtime DML-only role; the monthly restore drill procedure |
| Owner | §11 and the decisions in §12 |

Nothing is bought or built until the auditor has reviewed this plan and the owner says yes to the purchase.

## Sources inside this repo

`server/security/originLock.ts`, `server/index.ts`, `server/app.ts`, `server/staticSite.ts`, `server/config/environment.ts`, `server/security/requestLog.ts`, `docs/customer-data-deletion-spec.md` (§9), `docs/ENVIRONMENT_VARIABLES.md`, `docs/migration-recovery.md`, `.github/workflows/security.yml`, `.github/workflows/keep-warm.yml`, and the Cloud guide on `codex/hostinger-deploy`.
