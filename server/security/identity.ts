import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { Router, json, type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express'
import { ipKeyGenerator } from 'express-rate-limit'
import { applyLimits, formLimit, readsOnly, type LimitStores } from './writeLimits.js'
import { z } from 'zod'
import { logAuthSessionFailure, type AuthSessionStage, type AdminMappingDenial, type AdminSignInDenial } from './authDiagnostics.js'

export type Session = { uid: string; role: 'customer' | 'superAdmin'; authTime: number; expiresAt: number; idleExpiresAt?: number; mfa: boolean; photoUrl?: string; adminVersion?: number }
const customerLifetime = 30 * 24 * 60 * 60_000
// Owner, 22 Dec: customers are never signed out for being idle, only when the 30 days end; admins after 15 idle minutes.
export const sessionIdleMs = (role: Session['role']) => role === 'superAdmin' ? 15 * 60_000 : customerLifetime
export type Identity = { uid: string; provider: string; phone?: string; email?: string; emailVerified: boolean; authTime: number; mfa: boolean; picture?: string }
export const checkoutDetails = z.strictObject({
  name: z.string().trim().min(1).max(120), email: z.email().max(254),
  contact: z.string().regex(/^[6-9]\d{9}$/), street: z.string().trim().min(1).max(180),
  city: z.string().trim().min(1).max(80), state: z.string().trim().min(1).max(80),
  pin: z.string().regex(/^[1-9]\d{5}$/),
  // The customer's own name for the saved address (a chip); none when unset. Erased with the rest of the details.
  label: z.enum(['Home', 'Friends', 'Work', 'Other']).nullable().optional(),
})
export type CheckoutDetails = z.infer<typeof checkoutDetails>
type AccountStatus = { disabled: boolean; validAfter: number; photoUrl?: string; hasVerifiedGoogle?: boolean }
type Headers = {
  authOrigin: string
  secure: boolean
  requireMfa?: boolean
  captcha?: { siteKey: string; verify: (token: string, action?: string) => Promise<boolean> }
  // Shared stores for the per-client write limits below; omitted in tests and local development.
  limitStores?: LimitStores
  // True only while WhatsApp order messages are fully configured; the checkout then shows the opt-in box.
  whatsappOrderMessages?: boolean
}
type AdminActivity = 'Signed in' | 'Signed out' | 'Sessions revoked'

export type IdentityServices = {
  verify: (idToken: string) => Promise<Identity | null>
  account: (uid: string) => Promise<AccountStatus | null>
  activeAdmin: (uid: string, onDenied?: (reason: AdminMappingDenial) => void, version?: number) => Promise<boolean>
  acceptAdminInvitation?: (identity: Identity, requestId: string) => Promise<boolean>
  activeCustomer: (uid: string) => Promise<boolean>
  // True while an erasure of this uid's customer is not finished (docs/customer-data-deletion-spec.md §5 sign-in guard).
  erasurePending?: (uid: string) => Promise<boolean>
  registerCustomer: (uid: string, email: string | undefined, phone?: string) => Promise<boolean>
  checkoutProfile: (uid: string) => Promise<Partial<CheckoutDetails>>
  saveCheckoutDetails: (uid: string, details: CheckoutDetails) => Promise<void>
  recordAdminLogin: (uid: string, authTime: number) => Promise<number | null | void>
  recordAdminActivity?: (uid: string, requestId: string, action: AdminActivity) => Promise<void>
  revokeFirebase: (uid: string) => Promise<void>
  allowSignIn: (network: string) => Promise<boolean>
  recordFailedSignIn: (network: string) => Promise<void>
  sessions: {
    issue: (digest: string, session: Session) => Promise<void>
    read: (digest: string, renewIdle?: boolean) => Promise<Session | null>
    remove: (digest: string) => Promise<void>
    revokeAll: (uid: string) => Promise<void>
  }
}

const signIn = z.strictObject({
  idToken: z.string().min(16).max(8192),
  intent: z.enum(['customer', 'admin', 'auto']),
  captchaToken: z.string().min(1).max(2048).optional(),
})
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const adminLifetime = 4 * 60 * 60_000

export function recentAdminAuth(authTime: number) {
  const age = Date.now() - authTime * 1000
  return Number.isSafeInteger(authTime) && age >= -60_000 && age <= 5 * 60_000
}

export function googlePhoto(picture?: string) {
  if (!picture || picture.length > 2048) return
  try {
    const url = new URL(picture)
    if (url.protocol === 'https:' && /^lh\d+\.googleusercontent\.com$/.test(url.hostname) &&
        !url.port && !url.username && !url.password) return url.href
  } catch { /* The account icon is used if Google did not provide a usable photo. */ }
}

// Customers sign in with Google or a verified email and password only; phone, anonymous and custom tokens are refused.
function verifiedCustomerIdentity(identity: Identity) {
  switch (identity.provider) {
    case 'google.com':
    case 'password': return identity.emailVerified
    default: return false
  }
}

type AdminSecurityEvent = 'admin_sign_in_denied' | 'admin_sign_in_succeeded' | 'admin_sessions_revoked'

export function identityRoutes(
  services: IdentityServices,
  config: Headers,
  audit: (event: AdminSecurityEvent, requestId: string, reason?: AdminSignInDenial) => void = () => {},
) {
  const router = Router()
  async function adminActivity(uid: string, requestId: string, action: AdminActivity) {
    try {
      await services.recordAdminActivity?.(uid, requestId, action)
    } catch {
      console.warn(JSON.stringify({ event: 'admin_activity_not_persisted', requestId, action }))
    }
  }
  // Per-client write limits, counted after the session, origin and CSRF checks, so refused requests never count.
  const window = 15 * 60_000
  const stores = config.limitStores
  const customerWrites = formLimit(stores, { name: 'customer-writes', limit: 30, windowMs: window, skip: readsOnly,
    key: (_req, res) => res.locals.customerUid })
  const adminWrites = formLimit(stores, { name: 'admin-writes', limit: 120, windowMs: window, skip: readsOnly,
    key: (_req, res) => res.locals.adminUid })
  // Pictures and videos travel as large JSON bodies; anything over 64 KB, or of unknown length, counts as an upload.
  const upload = (req: Request) => {
    const length = req.get('Content-Length')
    return length === undefined ? req.get('Transfer-Encoding') !== undefined : Number(length) > 64 * 1024
  }
  const adminUploads = formLimit(stores, { name: 'admin-uploads', limit: 20, windowMs: window,
    skip: req => readsOnly(req) || !upload(req), key: (_req, res) => res.locals.adminUid })
  // Signing out needs no session, so it counts per address, before any session lookup.
  const logoutLimit = formLimit(stores, { name: 'logout', limit: 30, windowMs: window })
  const revokeLimit = formLimit(stores, { name: 'session-revoke', limit: 5, windowMs: window,
    key: (_req, res) => (res.locals.revokeSession as Session | undefined)?.uid })
  type Scope = 'customer' | 'admin'
  const cookieName = (scope: Scope) => {
    const name = scope === 'admin' ? 'sks_admin_session' : 'sks_session'
    return config.secure ? '__Host-' + name : name + '_dev'
  }
  const scopeInput = z.enum(['customer', 'admin']).default('customer')
  const cookieOptions = (scope: Scope) => ({
    httpOnly: true, secure: config.secure, sameSite: scope === 'admin' ? 'strict' as const : 'lax' as const, path: '/',
  })
  const fail = (res: Response, status: number, code: string, message: string) =>
    res.status(status).json({ error: { code, message }, requestId: res.locals.requestId })
  const tokenHash = (req: Request, scope: Scope) => {
    const name = cookieName(scope)
    const cookie = req.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(name + '='))
    const token = cookie?.slice(name.length + 1)
    return token && /^[a-f0-9]{64}$/.test(token) ? digest(token) : ''
  }
  const csrfToken = (hash: string) => digest('sks:csrf:' + hash)
  function validCsrf(req: Request, hash: string) {
    const received = req.get('X-CSRF-Token') ?? ''
    return Boolean(hash) && /^[a-f0-9]{64}$/.test(received) &&
      timingSafeEqual(Buffer.from(received, 'hex'), Buffer.from(csrfToken(hash), 'hex'))
  }
  const sessionData = (session: Session, hash: string) => ({
    role: session.role, expiresAt: new Date(session.expiresAt).toISOString(), csrfToken: csrfToken(hash),
    idleExpiresAt: new Date(session.idleExpiresAt ?? Math.min(session.expiresAt, Date.now() + sessionIdleMs(session.role))).toISOString(),
    photoUrl: session.photoUrl,
  })
  const sameOrigin = (req: Request) => req.get('Origin') === config.authOrigin && req.get('X-SKS-Auth') === '1' &&
    req.get('Sec-Fetch-Site') !== 'cross-site'
  async function current(req: Request, scope: Scope, renewIdle = true) {
    const hash = tokenHash(req, scope)
    if (!hash) return null
    const session = await services.sessions.read(hash, renewIdle)
    if (!session || session.role !== (scope === 'admin' ? 'superAdmin' : 'customer') || Math.min(session.expiresAt, session.idleExpiresAt ?? session.expiresAt) <= Date.now()) return null
    const identity = await services.account(session.uid)
    if (!identity || identity.disabled || session.authTime < identity.validAfter) return null
    const active = session.role === 'superAdmin'
      ? identity.hasVerifiedGoogle !== false && (!config.requireMfa || session.mfa) && await services.activeAdmin(session.uid, undefined, session.adminVersion ?? 0)
      : await services.activeCustomer(session.uid)
    return active ? { ...session, photoUrl: googlePhoto(identity.photoUrl) ?? session.photoUrl } : null
  }
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store')
    if (req.method === 'POST' && !sameOrigin(req)) return fail(res, 403, 'ORIGIN_DENIED', 'Request unavailable.')
    next()
  })
  // Only the public site key, the same for everyone: Vercel's CDN may keep it, so the sign-in box draws while Render wakes.
  router.get('/captcha', (_req, res) => res.set('CDN-Cache-Control', 'public, max-age=60, stale-while-revalidate=86400, stale-if-error=86400')
    .json({ data: { siteKey: config.captcha?.siteKey ?? null } }))
  function markSessionStage(res: Response, stage: AuthSessionStage) {
    res.locals.authSessionStage = stage
  }

  // Only refused sign-ins count toward an address's limit: mobile networks put many customers behind one address.
  // Successes, 429s and 503s never count.
  const signInNetwork = (req: Request) => ipKeyGenerator(req.ip ?? req.socket.remoteAddress ?? 'unknown')
  async function refuse(req: Request, res: Response, status: 400 | 401 | 403, code: string, message: string) {
    markSessionStage(res, 'sign_in_rate_limit')
    await services.recordFailedSignIn(signInNetwork(req))
    return fail(res, status, code, message)
  }
  router.post('/session', async (req, res, next) => {
    markSessionStage(res, 'sign_in_rate_limit')
    if (!await services.allowSignIn(signInNetwork(req))) {
      return fail(res, 429, 'RATE_LIMITED', 'Too many sign-in requests. Try again later.')
    }
    markSessionStage(res, 'parse_request')
    next()
  }, json({ limit: '16kb', inflate: false }), async (req, res) => {
    const input = signIn.safeParse(req.body)
    if (!input.success) return refuse(req, res, 400, 'INVALID_INPUT', 'Provide a Firebase ID token and sign-in type.')
    markSessionStage(res, 'firebase_verify_token')
    const identity = await services.verify(input.data.idToken)
    const intent = input.data.intent
    // Only an explicit admin sign-in can mint an admin session; storefront sign-ins stay customer.
    const admin = intent === 'admin'
    const scope = admin ? 'admin' : 'customer'
    const mapping: { reason: AdminSignInDenial } = { reason: 'administrator_not_authorized' }
    markSessionStage(res, 'postgres_admin_lookup')
    let authorizedAdmin = admin && identity?.provider === 'google.com' &&
      identity.emailVerified && await services.activeAdmin(identity.uid, reason => { mapping.reason = reason })
    // Every sign-in passes the shop's security check. Admin fails closed without one; production always configures it.
    if (admin || config.captcha) {
      if (!config.captcha) return fail(res, 503, 'CAPTCHA_UNAVAILABLE', 'The security check is temporarily unavailable. Please try again.')
      markSessionStage(res, 'captcha_verify')
      let verified = false
      try {
        // Distinct actions: a token solved on one page can't sign in on another.
        if (input.data.captchaToken) verified = await config.captcha.verify(input.data.captchaToken, admin ? 'login' : 'customer_login')
      } catch (error) {
        logAuthSessionFailure(res.locals.requestId, 'captcha_verify', 503, error)
        return fail(res, 503, 'CAPTCHA_UNAVAILABLE', 'The security check is temporarily unavailable. Please try again.')
      }
      // The check is the bot gate: stale or missing tokens from a shared address must not lock everyone out.
      if (!verified) return fail(res, 403, 'CAPTCHA_REQUIRED', 'Please complete a new security check and try again.')
    }
    // An erased customer's uid can't sign in again until its follow-up has deleted it, or the upsert below would
    // create a fresh customer for it. Admin uids are never erased (ADMIN_ACCOUNT), so admin sign-in skips the read.
    if (!identity || !verifiedCustomerIdentity(identity) || (!admin && await services.erasurePending?.(identity.uid))) {
      if (input.data.intent === 'admin') audit('admin_sign_in_denied', res.locals.requestId, 'identity_rejected')
      return refuse(req, res, 401, 'IDENTITY_REJECTED', 'Sign in using a supported, verified Firebase account.')
    }
    if (admin) {
      let reason: AdminSignInDenial | undefined
      if (identity.provider !== 'google.com' || !identity.emailVerified) {
        reason = 'google_identity_required'
      } else if (config.requireMfa && !identity.mfa) {
        reason = 'mfa_required'
      } else if (!recentAdminAuth(identity.authTime)) {
        reason = 'recent_sign_in_required'
      } else if (!authorizedAdmin) {
        markSessionStage(res, 'postgres_admin_lookup')
        authorizedAdmin = intent === 'admin' && mapping.reason === 'administrator_missing' &&
          await services.acceptAdminInvitation?.(identity, res.locals.requestId) === true
        if (!authorizedAdmin) reason = mapping.reason
      }
      if (reason) {
        audit('admin_sign_in_denied', res.locals.requestId, reason)
        return refuse(req, res, 403, 'ADMIN_ACCESS_DENIED', 'Administrator access is unavailable.')
      }
    }
    markSessionStage(res, 'postgres_customer_sync')
    if (!admin && !await services.registerCustomer(identity.uid, identity.emailVerified ? identity.email : undefined)) {
      return refuse(req, res, 403, 'ACCOUNT_DISABLED', 'Customer access is unavailable.')
    }
    const previous = tokenHash(req, scope)
    if (previous) {
      markSessionStage(res, 'redis_session_remove')
      await services.sessions.remove(previous)
    }
    const token = randomBytes(32).toString('hex')
    const expiresAt = Date.now() + (admin ? adminLifetime : customerLifetime)
    const session: Session = { uid: identity.uid, role: admin ? 'superAdmin' : 'customer', expiresAt,
      authTime: identity.authTime, mfa: identity.mfa, photoUrl: identity.provider === 'google.com' ? googlePhoto(identity.picture) : undefined }
    if (admin) {
      markSessionStage(res, 'postgres_admin_login')
      const version = await services.recordAdminLogin(identity.uid, identity.authTime)
      if (version === null) return refuse(req, res, 403, 'ADMIN_ACCESS_DENIED', 'Administrator access is unavailable.')
      session.adminVersion = version ?? 0
    }
    const hash = digest(token)
    markSessionStage(res, 'redis_session_issue')
    await services.sessions.issue(hash, session)
    if (admin) {
      audit('admin_sign_in_succeeded', res.locals.requestId)
      await adminActivity(identity.uid, res.locals.requestId, 'Signed in')
    }
    markSessionStage(res, 'set_session_cookie')
    res.cookie(cookieName(scope), token, { ...cookieOptions(scope), maxAge: expiresAt - Date.now() })
    res.json({ data: sessionData(session, hash) })
  })
  router.get('/me', async (req, res) => {
    const scope = scopeInput.safeParse(req.query.intent)
    if (!scope.success) return fail(res, 400, 'INVALID_INPUT', 'Choose a valid session type.')
    const session = await current(req, scope.data, false)
    res.json({ data: session ? sessionData(session, tokenHash(req, scope.data)) : null })
  })
  router.get('/admin', async (req, res) => {
    const session = await current(req, 'admin')
    if (session?.role !== 'superAdmin') return fail(res, 403, 'ADMIN_ACCESS_DENIED', 'Administrator access is unavailable.')
    res.json({ data: { role: session.role, permissions: ['dashboard:read'] } })
  })
  router.post('/logout', logoutLimit, async (req, res) => {
    const scope = scopeInput.safeParse(req.query.intent)
    if (!scope.success) return fail(res, 400, 'INVALID_INPUT', 'Choose a valid session type.')
    const hash = tokenHash(req, scope.data)
    if (hash && !validCsrf(req, hash)) return fail(res, 403, 'CSRF_DENIED', 'Request unavailable.')
    const session = hash && services.recordAdminActivity ? await services.sessions.read(hash, false).catch(() => null) : null
    if (hash) await services.sessions.remove(hash)
    if (session?.role === 'superAdmin') await adminActivity(session.uid, res.locals.requestId, 'Signed out')
    res.clearCookie(cookieName(scope.data), cookieOptions(scope.data))
    res.sendStatus(204)
  })
  router.post('/session/revoke', async (req, res, next) => {
    const scope = scopeInput.safeParse(req.query.intent)
    if (!scope.success) return fail(res, 400, 'INVALID_INPUT', 'Choose a valid session type.')
    if (!validCsrf(req, tokenHash(req, scope.data))) return fail(res, 403, 'CSRF_DENIED', 'Request unavailable.')
    const session = await current(req, scope.data)
    if (!session) return fail(res, 401, 'SIGN_IN_REQUIRED', 'Sign in to revoke your sessions.')
    res.locals.revokeSession = session
    res.locals.revokeScope = scope.data
    next()
  }, revokeLimit, async (req, res) => {
    const session = res.locals.revokeSession as Session
    const scope = { data: res.locals.revokeScope as Scope }
    await services.sessions.revokeAll(session.uid)
    if (session.role === 'superAdmin') audit('admin_sessions_revoked', res.locals.requestId)
    await services.revokeFirebase(session.uid)
    if (session.role === 'superAdmin') await adminActivity(session.uid, res.locals.requestId, 'Sessions revoked')
    res.clearCookie(cookieName(scope.data), cookieOptions(scope.data))
    res.sendStatus(204)
  })
  const handleBody: ErrorRequestHandler = (error, _req, res, next) => {
    if ([400, 413, 415].includes(error.status)) {
      fail(res, error.status, 'INVALID_INPUT', 'Invalid sign-in request.')
    } else next(error)
  }
  const customerOnly: RequestHandler = async (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    const session = await current(req, 'customer')
    if (!session || session.role !== 'customer') return fail(res, 401, 'SIGN_IN_REQUIRED', 'Sign in as a customer.')
    if (req.method !== 'GET' && req.method !== 'HEAD' && (!sameOrigin(req) || !validCsrf(req, tokenHash(req, 'customer')))) {
      return fail(res, 403, 'CSRF_DENIED', 'Request unavailable.')
    }
    res.locals.customerUid = session.uid
    // The session's own key (a hash of its cookie), for state tied to this sign-in such as the WhatsApp number check.
    res.locals.customerSession = tokenHash(req, 'customer')
    // Counted once per request, even where a route checks the session twice.
    if (res.locals.customerLimitsApplied) return next()
    res.locals.customerLimitsApplied = true
    return applyLimits([customerWrites], req, res, next)
  }
  const adminOnly: RequestHandler = async (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    // The page's own timed reads send X-SKS-Quiet: 1, so an unattended admin is still signed out after 15 minutes.
    // The header can only leave the time as it is, never add to it.
    const session = await current(req, 'admin', req.get('X-SKS-Quiet') !== '1')
    if (session?.role !== 'superAdmin') return fail(res, 403, 'ADMIN_ACCESS_DENIED', 'Administrator access is unavailable.')
    if (req.method !== 'GET' && req.method !== 'HEAD' && (!sameOrigin(req) || !validCsrf(req, tokenHash(req, 'admin')))) {
      return fail(res, 403, 'CSRF_DENIED', 'Request unavailable.')
    }
    res.locals.adminUid = session.uid
    res.locals.adminAuthTime = session.authTime
    res.locals.adminSessionVersion = session.adminVersion ?? 0
    // Handlers re-check the admin after an upload (recheckAdmin); that second check never counts again.
    if (res.locals.adminLimitsApplied) return next()
    res.locals.adminLimitsApplied = true
    return applyLimits([adminWrites, adminUploads], req, res, next)
  }
  router.get('/checkout-profile', customerOnly, async (req, res) => {
    const details = await services.checkoutProfile(res.locals.customerUid)
    res.json({ data: { details, csrfToken: csrfToken(tokenHash(req, 'customer')), whatsappOrderMessages: config.whatsappOrderMessages === true } })
  })
  router.put('/checkout-profile', customerOnly, json({ limit: '4kb', inflate: false }), async (req, res) => {
    const input = checkoutDetails.safeParse(req.body)
    if (!input.success) return fail(res, 400, 'INVALID_INPUT', 'Check the contact and delivery details.')
    await services.saveCheckoutDetails(res.locals.customerUid, input.data)
    res.sendStatus(204)
  })
  router.use(handleBody)
  // Who is signed in, for the public forms; it neither renews the session nor refuses anyone.
  const customerUid = async (req: Request) => (await current(req, 'customer', false))?.uid
  return { router, customerOnly, adminOnly, customerUid }
}
