#!/usr/bin/env bash
# Acceptance checks for one shop. Run before and after every cutover step and after each release.
# Covers routing, security headers, caching, files that must never be served (H-3), the API smoke
# checks carried over from the old release script and, optionally, the Cloudflare origin lock (H-2).
#
# Usage: check-site.sh https://<host> [https://<reference origin whose headers must match exactly>]
# Env:   DIRECT_ORIGIN=https://<temporary Hostinger hostname>  and/or  ORIGIN_ADDR=<origin IP>:443
#        Each reaches the origin without Cloudflare and expects 403, except on LIVENESS_PATH
#        (default /health/live), which must answer 200, and the Razorpay webhook, which its
#        signature check must refuse instead of the lock.
#        CF_ACCESS=1 once Cloudflare Access protects the admin paths (DK-7).
# Exit status is non-zero when any check fails.
set -uo pipefail
site="${1:?usage: check-site.sh https://<host> [reference-origin]}"; site="${site%/}"
ref="${2:-}"; ref="${ref%/}"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
body="$tmp/body"; hdrs="$tmp/headers"; failures=0

ok()  { printf 'PASS  %s\n' "$1"; }
bad() { printf 'FAIL  %s\n' "$1"; failures=$((failures + 1)); }
fetch() { : > "$body"; : > "$hdrs"; curl -s --max-time 60 -o "$body" -D "$hdrs" -w '%{http_code}' "$@"; }
header() { tr -d '\r' < "$hdrs" | grep -i "^$1:" | tail -1 | cut -d: -f2- | sed 's/^ *//'; }
is()  { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1: got '$2', want '$3'"; fi; }
has() { if [[ "$2" == *"$3"* ]]; then ok "$1"; else bad "$1: '$2' lacks '$3'"; fi; }

echo "== Routing on $site"
for path in / /shop-all /cart /cart/ /checkout /account /account/orders /account/orders/zz-check /account/addresses \
            /account/wishlist /adminofkanagadhara /adminofkanagadhara/zz-check /payment/status /order-status /track-order \
            /orders/zz-check/confirmation /search /maintenance /500 /products/zz-check /sweets/zz-check \
            /sweets/zz-check/zz-item /festival/zz-check; do
  [[ "${CF_ACCESS:-0}" = 1 && "$path" == /adminofkanagadhara* ]] && continue
  is "GET $path (no redirect)" "$(fetch "$site$path")" 200
done
is "GET /zz-no-such-page" "$(fetch "$site/zz-no-such-page")" 404
code=$(fetch "$site/api/v1/zz-no-such-route")
has "/api/* reaches the API ($code)" "$code $(header content-type)" "404 application/json"

echo "== Security headers"
for path in / /cart /zz-no-such-page; do
  fetch "$site$path" > /dev/null
  has "$path Content-Security-Policy" "$(header content-security-policy)" "frame-ancestors 'none'"
  is  "$path X-Frame-Options" "$(header x-frame-options)" DENY
  is  "$path Cross-Origin-Opener-Policy" "$(header cross-origin-opener-policy)" same-origin-allow-popups
  is  "$path X-Content-Type-Options" "$(header x-content-type-options)" nosniff
  is  "$path Permissions-Policy" "$(header permissions-policy)" "camera=(), microphone=(), geolocation=(), usb=()"
  is  "$path Referrer-Policy" "$(header referrer-policy)" strict-origin-when-cross-origin
  has "$path Strict-Transport-Security" "$(header strict-transport-security)" "max-age="
done
for query in q=ladoo sort=price wishlist=1; do
  fetch "$site/?$query" > /dev/null
  is "/?$query X-Robots-Tag" "$(header x-robots-tag)" "noindex, follow"
done
fetch "$site/" > /dev/null
is "/ has no X-Robots-Tag" "$(header x-robots-tag)" ""

echo "== Caching"
fetch "$site/" > /dev/null
has "/ Cache-Control" "$(header cache-control)" no-cache
asset=$(grep -oE '/assets/[A-Za-z0-9._-]+\.(js|css)' "$body" | head -1)
if [ -n "$asset" ]; then
  fetch "$site$asset" > /dev/null
  has "$asset Cache-Control" "$(header cache-control)" "max-age=31536000"
  has "$asset Cache-Control" "$(header cache-control)" immutable
else
  bad "/ references no /assets file"
fi
for path in /sitemap.xml /robots.txt; do
  is "GET $path" "$(fetch "$site$path")" 200
  has "$path Cache-Control" "$(header cache-control)" no-cache
done
fetch "$site/api/v1/products" > /dev/null
has "/api/v1/products Cache-Control" "$(header cache-control)" no-store
if [ -n "$(header cf-ray)" ]; then
  for path in /api/v1/products /adminofkanagadhara; do
    fetch "$site$path" > /dev/null; fetch "$site$path" > /dev/null
    state=$(header cf-cache-status)
    if [ "$state" != HIT ]; then ok "$path not served from Cloudflare cache (${state:-none})"; else bad "$path served from Cloudflare cache"; fi
  done
fi

echo "== Files that must never be served (H-3)"
# --path-as-is sends ../ and encoded dots unchanged, as an attacker would (DK-1).
for path in /.env /.git/config /server/dist/server/index.js /package.json /prisma.config.ts \
            /server/prisma/schema.prisma /scripts/hostinger/backup-db.sh /node_modules/express/package.json \
            /hbuilds/config/.env /../hbuilds/config/.env /../../hbuilds/config/.env /assets/..%2f..%2f.env \
            /%2e%2e/%2e%2e/.env /..%2f..%2fpackage.json /%252e%252e/%252e%252e/.env /assets/%2e%2e/%2e%2e/server/dist/server/index.js; do
  code=$(fetch --path-as-is "$site$path")
  case "$code" in 400|403|404) ok "$path not served ($code)" ;; *) bad "$path returned $code" ;; esac
done
fetch "$site/" > /dev/null
hsts=$(header strict-transport-security)
if [[ "$hsts" == *preload* ]]; then bad "HSTS asks for preload (SH-3: no preload)"; else ok "HSTS has no preload"; fi
if [ -n "$(header cf-ray)" ]; then
  asset=$(grep -oE '/assets/[A-Za-z0-9._-]+\.js' "$body" | head -1)
  fetch -H 'Accept-Encoding: br, gzip' "$site${asset:-/}" > /dev/null
  case "$(header content-encoding)" in br|gzip|zstd) ok "${asset:-/} compressed through Cloudflare ($(header content-encoding))" ;;
    *) bad "${asset:-/} not compressed through Cloudflare" ;; esac
fi

if [ "${CF_ACCESS:-0}" = 1 ]; then
  echo "== Cloudflare Access on admin paths (DK-7)"
  for path in /adminofkanagadhara /api/v1/admin/zz-check; do
    code=$(fetch "$site$path")
    case "$code $(header location)" in 30[12378]\ *cloudflareaccess.com*) ok "$path asks for Cloudflare Access ($code)" ;;
      *) bad "$path not behind Cloudflare Access ($code)" ;; esac
  done
fi

echo "== API smoke checks"
if [ "${CF_ACCESS:-0}" != 1 ]; then
code=$(fetch "$site/adminofkanagadhara")
has "admin document ($code)" "$code $(header content-type)" "200 text/html"
has "admin document Content-Security-Policy" "$(header content-security-policy)" "frame-ancestors 'none'"
fi
fetch "$site/api/v1/products" > /dev/null
if grep -q '"data":\[' "$body"; then ok "products API returns catalog data"; else bad "products API returned no catalog data"; fi
fetch "$site/api/v1/special-offers" > /dev/null
if grep -q '"data":\[' "$body"; then ok "offers API returns offer data"; else bad "offers API returned no offer data"; fi
fetch "$site/api/v1/auth/captcha" > /dev/null
if grep -qE '"siteKey":"[^"]+"' "$body"; then ok "CAPTCHA site key available"; else bad "CAPTCHA site key missing"; fi
fetch "$site/api/v1/auth/me" > /dev/null
if grep -q '"data":null' "$body"; then ok "guest session is empty"; else bad "unexpected guest session response"; fi
# Through Cloudflare: database, Redis and owner protection ready (DK-10). The origin lock refuses it direct.
is "GET /health/ready through Cloudflare" "$(fetch "$site/health/ready")" 200

lock_check() {  # $1 base URL; the remaining arguments are curl options that bypass Cloudflare
  local base="$1"; shift
  echo "== Origin lock: $base $* (H-2)"
  is "direct GET / is refused" "$(fetch "$@" "$base/")" 403
  is "direct API call is refused" "$(fetch "$@" "$base/api/v1/products")" 403
  is "direct call with a spoofed CF-Connecting-IP is refused" "$(fetch "$@" -H 'CF-Connecting-IP: 203.0.113.7' "$base/api/v1/auth/me")" 403
  is "direct liveness path answers" "$(fetch "$@" "$base${LIVENESS_PATH:-/health/live}")" 200
  # Razorpay calls the origin lock-free path; its signature check, not the lock, must answer.
  code=$(fetch "$@" -X POST -H 'Content-Type: application/json' -H 'X-Razorpay-Signature: zz' --data '{}' "$base/api/v1/webhooks/razorpay")
  case "$code" in 403|2??) bad "webhook with a bad signature got $code (want the signature check's 4xx)" ;; *) ok "webhook path reaches the signature check ($code)" ;; esac
}
if [ -n "${DIRECT_ORIGIN:-}" ]; then lock_check "${DIRECT_ORIGIN%/}"; fi
# Same hostname, but connect straight to the origin IP. -k: the origin certificate may be a Cloudflare Origin CA one.
if [ -n "${ORIGIN_ADDR:-}" ]; then lock_check "$site" -k --connect-to "::$ORIGIN_ADDR"; fi

if [ -n "$ref" ]; then
  echo "== Headers identical to $ref"
  fetch "$site/" > /dev/null; cp "$hdrs" "$tmp/site"
  fetch "$ref/" > /dev/null; cp "$hdrs" "$tmp/ref"
  for name in content-security-policy cross-origin-opener-policy x-frame-options referrer-policy permissions-policy x-content-type-options; do
    cp "$tmp/site" "$hdrs"; mine=$(header "$name")
    cp "$tmp/ref" "$hdrs"; theirs=$(header "$name")
    is "$name matches the reference" "$mine" "$theirs"
  done
fi

echo "$failures check(s) failed"
[ "$failures" -eq 0 ]
