# Purchase day: owner checklist

One page for the day you buy hosting. Details are in [HOSTINGER_DEPLOYMENT.md](HOSTINGER_DEPLOYMENT.md), cited as §. Never paste a password, key or secret into chat, email or a file. Type it straight into the website that needs it, and keep a copy in your password manager.

## 0. Before you buy: get written answers from Hostinger

Ask Hostinger's pre-sales chat these three questions, and buy only if all three come back yes in writing. Save the answers for the team.
- [ ] Does Cloud Startup run **Node.js 24.2 or newer** for a Node.js web app?
- [ ] Can a cron job run **every minute** with a command (CLI cron)?
- [ ] **With binary logging on, can my database user run CREATE TRIGGER without SUPER?** In other words, is `log_bin_trust_function_creators=1` on our database server, or is binary logging off? A TRIGGER grant alone is not enough. The shop's owner protection depends on database triggers, so a "no" here is a blocker (§12.3).

## 1. Buy (you do this; nobody else can)

- [ ] **Hostinger Cloud Startup.** Choose the length of contract you prefer.
- [ ] **Turn on 2FA** for Hostinger right away (§12.1).
- [ ] Nothing else today. Cloudflare's free plan, Upstash and the backup bucket come later, when you set up the first shop.

## 2. Ask Hostinger (send these questions to support the same day)

Copy the questions from §16 into a support chat. The most important are 1, 2, 6, 7 and 8: the Node version, 1-minute cron, the proxy hop, isolation between sites and the folder layout. Save their written answers for the team.

## 3. Set in hPanel (no shop is built yet)

- [ ] **SSH access:** turn it on and add your SSH key. Hostinger shows a username; that is `<user>` in the runbook.
- [ ] **Databases → create one test database and user**, named `gate0`. Put its password only in your password manager.
- [ ] **Remote MySQL:** leave it off.

## 4. Run Gate 0 (same day, about 10 minutes)

Run Gate 0 right after step 3, before any shop is built.
1. Sign in over SSH.
2. Create a file `~/gate0.cnf` with mode 600 holding the `gate0` user and password, in the format shown in §9.1 step 3.
3. Paste the SQL block from §12.3 and run it.
4. Send the output to the team. It contains no secrets. Expect exactly three errors: duplicate entry, `owner row` and `CONSTRAINT … failed`.
5. Then delete the `gate0` database, its user and `~/gate0.cnf`.

If the trigger step fails, or the version is older than MariaDB 10.6, stop and tell the team before buying anything else.

## 5. Values you will paste later, per shop (names only)

You don't need these today. Each one goes into **hPanel → the shop's website → Environment variables**, never anywhere else (§5, `scripts/hostinger/env.template`).

| Name | Where the value comes from |
|---|---|
| `DATABASE_URL` | The shop's own database and user, created in hPanel |
| `REDIS_URL` | The shop's own Upstash database |
| `ORIGIN_LOCK_SECRET` | You generate it with `openssl rand -hex 32`; the same value also goes into the shop's Cloudflare rule (§7.4). The exception to the password-manager rule: keep no other copy. If it is lost, generate a new one and replace it in both places. |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | The shop's Cloudflare Turnstile widget |
| `FIREBASE_PROJECT_ID`, `SUPER_ADMIN_UID`, `VITE_FIREBASE_*` | Firebase |
| `CLOUDINARY_*` | Cloudinary |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | Razorpay. Test keys (`rzp_test_`) on staging; live keys only on production after the auditor signs off (§7.8). |
| `CHECKOUT_STAGING=1` | Staging only, with test keys. |
| `PAYMENTS_LIVE=1` | Production only, on go-live day, with live keys, after the auditor and you sign off. Never on staging. |
| `VITE_SITE_URL`, `AUTH_ORIGIN` | Both exactly `https://<shop>.shakshagroupllp.in`; on staging `https://<shop>-staging.shakshagroupllp.in`. The code insists on `-staging.` for staging and refuses it for live. |
| `NODE_ENV=production`, `STOREFRONT_DIST=dist`, `NPM_CONFIG_IGNORE_SCRIPTS=true` | Fixed values; type them as shown |

The Firebase service-account file is uploaded over SSH into `~/ops/<shop>/`, never pasted (§4 step 7).

## 6. Not today, but don't forget

- [ ] **Vercel**, before the next release: set `VITE_SITE_URL=https://srikanagadharasweets.vercel.app` in its Production environment. Without it the build stops.
- [ ] Registrar lock and 2FA at the domain registrar for `shakshagroupllp.in` (§12.1).
- [ ] Analytics (Clarity and GA4) come at the final pre-launch stage.
