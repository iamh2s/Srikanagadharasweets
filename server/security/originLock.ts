import { createHash, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import type { RequestHandler, Response } from 'express'

type Fail = (res: Response, status: number, code: string, message: string) => unknown
const digest = (value: string) => createHash('sha256').update(value).digest()
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
const routeCap = 50

// Evidence names a route without echoing what a sender chose: up to four segments, each shown only if it is a short run
// of letters and hyphens.
export function evidenceRoute(path: string) {
  const parts = path.split('/').slice(1)
  return '/' + parts.slice(0, 4).map(part => part.length <= 32 && /^[A-Za-z-]*$/.test(part) ? part : ':x').join('/') +
    (parts.length > 4 ? '/:more' : '')
}

export type OriginLockOptions = {
  secret: string
  // Unsigned requests pass, keyed by the socket address; signed ones still key per client.
  reportOnly?: boolean
  // Where a signed request's client address comes from: 'vercel', the leftmost X-Forwarded-For entry written by the
  // storefront's API rewrite (GET /health/ready is exempt there too); 'cloudflare', CF-Connecting-IP.
  edge: 'vercel' | 'cloudflare'
}

// Only the edge knows the secret, so a matching X-SKS-Origin-Lock proves the request came through it, and the edge's
// client header then names the client. Digests keep the comparison constant-time whatever the header length.
export function originLock({ secret, reportOnly = false, edge }: OriginLockOptions, log = (line: string) => console.log(line)) {
  const expected = digest(secret)
  const counts = new Map<string, number>()
  const signed = { total: 0, leftmostIsRealIp: 0 }
  // Exact method and path: a trailing slash, other letter case or another method is not exempt.
  const exempt = (method: string, path: string) => (method === 'GET' && (path === '/health/live' || (edge === 'vercel' && path === '/health/ready'))) ||
    (method === 'POST' && path === '/api/v1/webhooks/razorpay')

  // Runs before the app removes untrusted forwarding headers, because the client address is one of them.
  const read: RequestHandler = (req, res, next) => {
    const presented = req.headers['x-sks-origin-lock']
    const forwarded = req.headers['x-forwarded-for']
    const leftmost = typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : undefined
    const realIp = req.headers['x-real-ip']
    const client = edge === 'vercel' ? leftmost : req.headers['cf-connecting-ip']
    // Never let the secret or an unverified client address reach handlers, logs or responses.
    for (const name of ['x-sks-origin-lock', 'cf-connecting-ip', 'x-forwarded-for', 'x-real-ip']) delete req.headers[name]
    const isSigned = typeof presented === 'string' && timingSafeEqual(digest(presented), expected)
    const verified = isSigned && typeof client === 'string' && isIP(client) !== 0
    // Rate limits and sign-in throttles key on req.ip. Exempt paths get the client too when the edge signed the request,
    // so unsigned junk on the webhook path cannot fill the bucket Razorpay's real webhooks use (OL-1).
    if (verified) Object.defineProperty(req, 'ip', { value: client, configurable: true, enumerable: true })
    if (isSigned && edge === 'vercel') {
      signed.total++
      if (leftmost && leftmost === realIp) signed.leftmostIsRealIp++
    }
    if (!verified && !exempt(req.method, req.path)) {
      const reason = isSigned ? 'signed_no_address' : 'unsigned'
      res.locals.originLockRefusal = reason
      const method = methods.has(req.method) ? req.method : 'OTHER'
      let key = JSON.stringify([reason, method, evidenceRoute(req.path)])
      if (!counts.has(key) && counts.size >= routeCap) key = JSON.stringify([reason, method, 'other'])
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    next()
  }

  // Runs after the request ID is set and before the busy cap, rate limits and routes.
  const enforce = (fail: Fail): RequestHandler => (_req, res, next) => {
    const refusal = res.locals.originLockRefusal
    if (reportOnly || !refusal) return next()
    if (refusal === 'unsigned') return fail(res, 403, 'ORIGIN_LOCKED', 'Direct access to this server is not allowed.')
    fail(res, 400, 'INVALID_CLIENT_ADDRESS', 'The client address is missing.')
  }

  // One JSON line per reason, method and route counted since the last flush; never an address or a header value.
  function flush() {
    const mode = reportOnly ? 'report_only' : 'enforced'
    for (const [key, count] of counts) {
      const [reason, method, route] = JSON.parse(key) as string[]
      log(JSON.stringify({ event: 'origin_lock_report', mode, reason, method, route, count }))
    }
    if (signed.total) {
      log(JSON.stringify({ event: 'origin_lock_report', mode, reason: 'signed', count: signed.total,
        leftmostIsRealIp: { yes: signed.leftmostIsRealIp, no: signed.total - signed.leftmostIsRealIp } }))
    }
    counts.clear()
    signed.total = signed.leftmostIsRealIp = 0
  }

  return { read, enforce, flush }
}
