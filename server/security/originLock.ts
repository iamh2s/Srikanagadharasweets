import { createHash, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import type { RequestHandler, Response } from 'express'

type Fail = (res: Response, status: number, code: string, message: string) => unknown
const digest = (value: string) => createHash('sha256').update(value).digest()
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
const routeCap = 50
const layoutCap = 32
// The edge's own client headers, by the short name the report uses.
const edgeHeaders = { vff: 'x-vercel-forwarded-for', rip: 'x-real-ip', vpf: 'x-vercel-proxied-for' } as const

// The IPv4 documentation networks (RFC 5737). Test traffic sends only these, so a flag shows where a test value lands
// without logging the value.
export const documentationAddress = (value: string) =>
  isIP(value) === 4 && /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/.test(value)

const entries = (value: unknown) => typeof value === 'string' ? value.split(',').map(entry => entry.trim()) : undefined

// One signed request's forwarding layout as counts and flags only: never an address.
function forwardingLayout(headers: Record<string, unknown>) {
  const forwarded = entries(headers['x-forwarded-for']) ?? []
  const edge = Object.fromEntries(Object.entries(edgeHeaders).map(([short, name]) => [short, entries(headers[name])])) as
    Record<keyof typeof edgeHeaders, string[] | undefined>
  const position = (value: string | undefined) => value === undefined ? null : {
    doc: documentationAddress(value),
    eq: Object.entries(edge).flatMap(([short, list]) => !list ? [] : value === list[0] ? [short]
      : list.length > 1 && value === list.at(-1) ? [short + '.last'] : []),
  }
  const header = (list: string[] | undefined) =>
    list ? { n: Math.min(list.length, 10), docFirst: documentationAddress(list[0]), docLast: documentationAddress(list.at(-1)!) } : null
  return {
    xff: Math.min(forwarded.length, 10), left: position(forwarded[0]), right: position(forwarded.at(-1)),
    right2: position(forwarded.length > 1 ? forwarded.at(-2) : undefined),
    vff: header(edge.vff), rip: header(edge.rip), vpf: header(edge.vpf),
  }
}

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
  let signed = 0
  const layouts = new Map<string, number>()
  // Exact method and path: a trailing slash, other letter case or another method is not exempt.
  const exempt = (method: string, path: string) => (method === 'GET' && (path === '/health/live' || (edge === 'vercel' && path === '/health/ready'))) ||
    (method === 'POST' && path === '/api/v1/webhooks/razorpay')

  // Runs before the app removes untrusted forwarding headers, because the client address is one of them.
  const read: RequestHandler = (req, res, next) => {
    const presented = req.headers['x-sks-origin-lock']
    const forwarded = req.headers['x-forwarded-for']
    const leftmost = typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : undefined
    const client = edge === 'vercel' ? leftmost : req.headers['cf-connecting-ip']
    const isSigned = typeof presented === 'string' && timingSafeEqual(digest(presented), expected)
    if (isSigned && edge === 'vercel') {
      signed++
      let key = JSON.stringify(forwardingLayout(req.headers))
      if (!layouts.has(key) && layouts.size >= layoutCap) key = 'other'
      layouts.set(key, (layouts.get(key) ?? 0) + 1)
    }
    // Never let the secret or an unverified client address reach handlers, logs or responses.
    for (const name of ['x-sks-origin-lock', 'cf-connecting-ip', 'x-forwarded-for', ...Object.values(edgeHeaders)]) delete req.headers[name]
    const verified = isSigned && typeof client === 'string' && isIP(client) !== 0
    // Rate limits and sign-in throttles key on req.ip. Exempt paths get the client too when the edge signed the request,
    // so unsigned junk on the webhook path cannot fill the bucket Razorpay's real webhooks use (OL-1).
    if (verified) Object.defineProperty(req, 'ip', { value: client, configurable: true, enumerable: true })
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
    if (signed) log(JSON.stringify({ event: 'origin_lock_report', mode, reason: 'signed', count: signed }))
    // One line per forwarding layout seen on signed requests: entry counts, which edge header each position equals and
    // documentation-address flags.
    for (const [key, count] of layouts) {
      const layout = key === 'other' ? { layout: 'other' } : JSON.parse(key) as object
      log(JSON.stringify({ event: 'origin_lock_report', mode, reason: 'signed_layout', count, ...layout }))
    }
    counts.clear()
    layouts.clear()
    signed = 0
  }

  return { read, enforce, flush }
}
