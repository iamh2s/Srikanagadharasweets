import { createHash } from 'node:crypto'
import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { ipKeyGenerator, rateLimit, type Store } from 'express-rate-limit'

// One store per limiter, each under its own 'sks:rate:<name>:' prefix; undefined keeps the in-memory store (tests, dev).
export type LimitStores = (prefix: string) => Store | undefined

// The visitor's address, as the app resolved it: behind the edge, only the client address the origin lock verified.
export const visitorKey = (req: Request) => ipKeyGenerator(req.ip ?? req.socket.remoteAddress ?? 'unknown')
// Contact details are counted, never stored: the key is a digest, so no email or phone reaches the store or a log.
export const hashedKey = (kind: string, value: string) => createHash('sha256').update(kind + ':' + value).digest('hex')

const reads = new Set(['GET', 'HEAD', 'OPTIONS'])
export const readsOnly = (req: Request) => reads.has(req.method)

type Options = {
  name: string
  limit: number
  windowMs: number
  // undefined means "no key": the request is refused, never counted in one shared bucket.
  key?: (req: Request, res: Response) => string | undefined
  skip?: (req: Request, res: Response) => boolean
  message?: string
  // Counts only requests this says succeeded; the others are taken back when their response ends.
  counts?: (res: Response) => boolean
  // Seconds until the refused client may try again, when that is not the end of the window (a calendar day).
  retryAfter?: () => number
}

// A per-client write limit: shared store, fails closed like the global limiter, standard 429 with Retry-After.
export function formLimit(stores: LimitStores | undefined, { name, limit, windowMs, key = visitorKey, skip, message, counts, retryAfter }: Options): RequestHandler {
  const limiter = rateLimit({
    windowMs, limit, identifier: name, store: stores?.('sks:rate:' + name + ':'), passOnStoreError: false,
    ...(counts && { skipFailedRequests: true, requestWasSuccessful: (_req: Request, res: Response) => counts(res) }),
    standardHeaders: 'draft-8', legacyHeaders: false,
    // Set by the wrapper just before this limiter runs; limits run one at a time per request.
    keyGenerator: (_req, res) => res.locals.limitKey as string,
    handler: (_req, res) => {
      console.warn(JSON.stringify({ event: 'rate_limited', requestId: res.locals.requestId, limiter: name }))
      if (retryAfter) res.set('Retry-After', String(retryAfter()))
      fail(res, 429, 'RATE_LIMITED', message ?? 'Too many requests. Please try again later.')
    },
  })
  return (req, res, next) => {
    if (skip?.(req, res)) return next()
    const value = key(req, res)
    if (!value) return fail(res, 401, 'SIGN_IN_REQUIRED', 'Sign in to continue.')
    res.locals.limitKey = value
    return limiter(req, res, next)
  }
}

// Runs limits one after another, then next; a store error reaches the app's error handler (503).
export function applyLimits(limits: RequestHandler[], req: Request, res: Response, next: NextFunction) {
  const run = async (index: number): Promise<void> => {
    if (index === limits.length) return next()
    try { await limits[index](req, res, error => error ? next(error) : run(index + 1)) } catch (error) { next(error) }
  }
  return run(0)
}

function fail(res: Response, status: number, code: string, message: string) {
  res.status(status).json({ error: { code, message }, requestId: res.locals.requestId })
}
