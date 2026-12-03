import type { adminEmailOtp } from './adminEmailOtp.js'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { Router, json, type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express'
import { ipKeyGenerator } from 'express-rate-limit'
import { z } from 'zod'
import { logAuthSessionFailure, type AuthSessionStage, type AdminMappingDenial, type AdminSignInDenial } from './authDiagnostics.js'

export type Session = { uid: string; role: 'customer' | 'superAdmin'; authTime: number; expiresAt: number; idleExpiresAt?: number; mfa: boolean; emailOtp?: boolean; photoUrl?: string }
export const sessionIdleMs = (role: Session['role']) => (role === 'superAdmin' ? 15 : 30) * 60_000
type Identity = { uid: string; provider: string; phone?: string; email?: string; emailVerified: boolean; authTime: number; mfa: boolean; picture?: string }
export const checkoutDetails = z.strictObject({
  name: z.string().trim().min(1).max(120), email: z.email().max(254),
  contact: z.string().regex(/^[6-9]\d{9}$/), street: z.string().trim().min(1).max(180),
  city: z.string().trim().min(1).max(80), state: z.string().trim().min(1).max(80),
  pin: z.string().regex(/^[1-9]\d{5}$/),
})
export type CheckoutDetails = z.infer<typeof checkoutDetails>
type AccountStatus = { disabled: boolean; validAfter: number; photoUrl?: string }
type Headers = {
  authOrigin: string
  secure: boolean
  requireMfa: boolean
  otp?: ReturnType<typeof adminEmailOtp>
  captcha?: { siteKey: string; verify: (token: string) => Promise<boolean> }
}
export type IdentityServices = {
  verify: (idToken: string) => Promise<Identity | null>
  account: (uid: string) => Promise<AccountStatus | null>
  activeAdmin: (uid: string, onDenied?: (reason: AdminMappingDenial) => void) => Promise<boolean>
  activeCustomer: (uid: string) => Promise<boolean>
  registerCustomer: (uid: string, email: string | undefined, phone?: string) => Promise<boolean>
  checkoutProfile: (uid: string) => Promise<Partial<CheckoutDetails>>
  saveCheckoutDetails: (uid: string, details: CheckoutDetails) => Promise<void>
  recordAdminLogin: (uid: string) => Promise<void>
  revokeFirebase: (uid: string) => Promise<void>
  allowSignIn: (network: string) => Promise<boolean>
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
  otp: z.union([z.literal('resend'), z.string().regex(/^\d{6}$/)]).optional(),
})
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const customerLifetime = 12 * 60 * 60_000
const adminLifetime = 4 * 60 * 60_000

function googlePhoto(picture?: string) {
  if (!picture || picture.length > 2048) return
  try {
    const url = new URL(picture)
    if (url.protocol === 'https:' && /^lh\d+\.googleusercontent\.com$/.test(url.hostname) &&
        !url.port && !url.username && !url.password) return url.href
  } catch { /* The account icon is used if Google did not provide a usable photo. */ }
}

function verifiedCustomerIdentity(identity: Identity) {
  switch (identity.provider) {
    case 'phone': return /^\+[1-9]\d{1,14}$/.test(identity.phone ?? '')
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
  const cookieName = config.secure ? '__Host-sks_session' : 'sks_session_dev'
  const pendingName = config.secure ? '__Host-sks_admin_pending' : 'sks_admin_pending_dev'
  const cookieOptions = { httpOnly: true, secure: config.secure, sameSite: 'lax' as const, path: '/' }
  const fail = (res: Response, status: number, code: string, message: string) =>
    res.status(status).json({ error: { code, message }, requestId: res.locals.requestId })
  const tokenHash = (req: Request) => {
    const cookie = req.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(cookieName + '='))
    const token = cookie?.slice(cookieName.length + 1)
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
  async function current(req: Request, renewIdle = true) {
    const hash = tokenHash(req)
    if (!hash) return null
    const session = await services.sessions.read(hash, renewIdle)
    if (!session || Math.min(session.expiresAt, session.idleExpiresAt ?? session.expiresAt) <= Date.now()) return null
    const identity = await services.account(session.uid)
    if (!identity || identity.disabled || session.authTime < identity.validAfter) return null
    const active = session.role === 'superAdmin'
      ? (config.otp ? config.otp.available && session.emailOtp === true
        : (!config.requireMfa || session.mfa)) && await services.activeAdmin(session.uid)
      : await services.activeCustomer(session.uid)
    return active ? { ...session, photoUrl: googlePhoto(identity.photoUrl) ?? session.photoUrl } : null
  }
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store')
    if (req.method === 'POST' && !sameOrigin(req)) return fail(res, 403, 'ORIGIN_DENIED', 'Request unavailable.')
    next()
  })
  router.get('/captcha', (_req, res) => res.json({ data: { siteKey: config.captcha?.siteKey ?? null, ...(config.otp && { emailOtp: config.otp.available }) } }))
  function markSessionStage(res: Response, stage: AuthSessionStage) {
    res.locals.authSessionStage = stage
  }

  router.post('/session', async (req, res, next) => {
    markSessionStage(res, 'sign_in_rate_limit')
    if (!await services.allowSignIn(ipKeyGenerator(req.ip ?? req.socket.remoteAddress ?? 'unknown'))) {
      return fail(res, 429, 'RATE_LIMITED', 'Too many sign-in requests. Try again later.')
    }
    markSessionStage(res, 'parse_request')
    next()
  }, json({ limit: '16kb', inflate: false }), async (req, res) => {
    const input = signIn.safeParse(req.body)
    if (!input.success) return fail(res, 400, 'INVALID_INPUT', 'Provide a Firebase ID token and sign-in type.')
    markSessionStage(res, 'firebase_verify_token')
    const identity = await services.verify(input.data.idToken)
    const intent = input.data.intent
    let mappingDenial: AdminSignInDenial = 'administrator_not_authorized'
    markSessionStage(res, 'postgres_admin_lookup')
    const authorizedAdmin = intent !== 'customer' && identity?.provider === 'google.com' &&
      identity.emailVerified && await services.activeAdmin(identity.uid, reason => { mappingDenial = reason })
    const admin = intent === 'admin' || authorizedAdmin
    const otp = input.data.otp
    const finishing = config.otp && otp !== undefined
    if (admin && config.captcha && !finishing) {
      markSessionStage(res, 'captcha_verify')
      let verified = false
      try {
        if (input.data.captchaToken) verified = await config.captcha.verify(input.data.captchaToken)
      } catch (error) {
        logAuthSessionFailure(res.locals.requestId, 'captcha_verify', 503, error)
        return fail(res, 503, 'CAPTCHA_UNAVAILABLE', 'The security check is temporarily unavailable. Please try again.')
      }
      if (!verified) return fail(res, 403, 'CAPTCHA_REQUIRED', 'Please complete a new security check and try again.')
    }
    if (!identity || !verifiedCustomerIdentity(identity)) {
      if (input.data.intent === 'admin') audit('admin_sign_in_denied', res.locals.requestId, 'identity_rejected')
      return fail(res, 401, 'IDENTITY_REJECTED', 'Sign in using a supported, verified Firebase account.')
    }
    let emailOtp: boolean | undefined
    if (admin) {
      let reason: AdminSignInDenial | undefined
      if (!authorizedAdmin) {
        reason = identity.provider === 'google.com' && identity.emailVerified ? mappingDenial : 'google_identity_required'
      } else if (!config.otp && config.requireMfa && !identity.mfa) {
        reason = 'mfa_required'
      } else if (!finishing && Date.now() - identity.authTime * 1000 > 5 * 60_000) {
        reason = 'recent_sign_in_required'
      }
      if (reason) {
        audit('admin_sign_in_denied', res.locals.requestId, reason)
        return fail(res, 403, 'ADMIN_ACCESS_DENIED', 'Administrator access is unavailable.')
      }
    }
    if (admin && config.otp) {
      const pending = req.headers.cookie?.split(';').map(value => value.trim())
        .find(value => value.startsWith(pendingName + '='))?.slice(pendingName.length + 1)
      if (!config.otp.available || !config.captcha) return fail(res, 503, 'OTP_UNAVAILABLE', 'Administrator verification is temporarily unavailable.')
      if (finishing && (!pending || !/^[a-f0-9]{64}$/.test(pending))) return fail(res, 403, 'OTP_REJECTED', 'Start a new administrator sign-in.')
      markSessionStage(res, 'admin_email_otp')
      try {
        if (otp === undefined || otp === 'resend') {
          const result = await config.otp.deliver(identity.uid, input.data.idToken,
            ipKeyGenerator(req.ip ?? req.socket.remoteAddress ?? 'unknown'), otp === 'resend' ? pending : undefined)
          if (result.status === 'limited') return fail(res, 429, 'OTP_LIMITED', 'Wait before requesting another code.')
          if (result.status === 'invalid') return fail(res, 403, 'OTP_REJECTED', 'Start a new administrator sign-in.')
          if (result.status !== 'sent') return fail(res, 503, 'OTP_UNAVAILABLE', 'Administrator verification is temporarily unavailable.')
          if (otp === undefined) res.cookie(pendingName, result.sid, { ...cookieOptions, maxAge: 900_000 })
          return res.json({ data: { maskedEmail: result.maskedEmail, expiresAt: result.expiresAt, resendAt: result.resendAt } })
        }
        if (!await config.otp.verify(identity.uid, input.data.idToken, pending!, otp)) {
          return fail(res, 403, 'OTP_REJECTED', 'The code is incorrect, expired, or exhausted.')
        }
      } catch (error) {
        logAuthSessionFailure(res.locals.requestId, 'admin_email_otp', 503, error)
        return fail(res, 503, 'OTP_UNAVAILABLE', 'Administrator verification is temporarily unavailable.')
      }
      res.clearCookie(pendingName, cookieOptions)
      emailOtp = true
    }
    markSessionStage(res, 'postgres_customer_sync')
    if (!admin && !await services.registerCustomer(identity.uid, identity.emailVerified ? identity.email : undefined, identity.provider === 'phone' ? identity.phone : undefined)) {
      return fail(res, 403, 'ACCOUNT_DISABLED', 'Customer access is unavailable.')
    }
    const previous = tokenHash(req)
    if (previous) {
      markSessionStage(res, 'redis_session_remove')
      await services.sessions.remove(previous)
    }
    const token = randomBytes(32).toString('hex')
    const expiresAt = Date.now() + (admin ? adminLifetime : customerLifetime)
    const session: Session = { uid: identity.uid, role: admin ? 'superAdmin' : 'customer', expiresAt,
      authTime: identity.authTime, mfa: identity.mfa, emailOtp, photoUrl: identity.provider === 'google.com' ? googlePhoto(identity.picture) : undefined }
    if (admin) {
      markSessionStage(res, 'postgres_admin_login')
      await services.recordAdminLogin(identity.uid)
    }
    const hash = digest(token)
    markSessionStage(res, 'redis_session_issue')
    await services.sessions.issue(hash, session)
    if (admin) audit('admin_sign_in_succeeded', res.locals.requestId)
    markSessionStage(res, 'set_session_cookie')
    res.cookie(cookieName, token, { ...cookieOptions, maxAge: expiresAt - Date.now() })
    res.json({ data: sessionData(session, hash) })
  })
  router.get('/me', async (req, res) => {
    const session = await current(req, false)
    res.json({ data: session ? sessionData(session, tokenHash(req)) : null })
  })
  router.get('/admin', async (req, res) => {
    const session = await current(req)
    if (session?.role !== 'superAdmin') return fail(res, 403, 'ADMIN_ACCESS_DENIED', 'Administrator access is unavailable.')
    res.json({ data: { role: session.role, permissions: ['dashboard:read'] } })
  })
  router.post('/logout', async (req, res) => {
    const hash = tokenHash(req)
    if (hash && !validCsrf(req, hash)) return fail(res, 403, 'CSRF_DENIED', 'Request unavailable.')
    if (hash) await services.sessions.remove(hash)
    res.clearCookie(cookieName, cookieOptions)
    res.sendStatus(204)
  })
  router.post('/session/revoke', async (req, res) => {
    if (!validCsrf(req, tokenHash(req))) return fail(res, 403, 'CSRF_DENIED', 'Request unavailable.')
    const session = await current(req)
    if (!session) return fail(res, 401, 'SIGN_IN_REQUIRED', 'Sign in to revoke your sessions.')
    await services.sessions.revokeAll(session.uid)
    if (session.role === 'superAdmin') audit('admin_sessions_revoked', res.locals.requestId)
    await services.revokeFirebase(session.uid)
    res.clearCookie(cookieName, cookieOptions)
    res.sendStatus(204)
  })
  const handleBody: ErrorRequestHandler = (error, _req, res, next) => {
    if ([400, 413, 415].includes(error.status)) {
      fail(res, error.status, 'INVALID_INPUT', 'Invalid sign-in request.')
    } else next(error)
  }
  const customerOnly: RequestHandler = async (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    const session = await current(req)
    if (!session || session.role !== 'customer') return fail(res, 401, 'SIGN_IN_REQUIRED', 'Sign in as a customer.')
    if (req.method !== 'GET' && req.method !== 'HEAD' && (!sameOrigin(req) || !validCsrf(req, tokenHash(req)))) {
      return fail(res, 403, 'CSRF_DENIED', 'Request unavailable.')
    }
    res.locals.customerUid = session.uid
    next()
  }
  const adminOnly: RequestHandler = async (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    const session = await current(req)
    if (session?.role !== 'superAdmin') return fail(res, 403, 'ADMIN_ACCESS_DENIED', 'Administrator access is unavailable.')
    if (req.method !== 'GET' && req.method !== 'HEAD' && (!sameOrigin(req) || !validCsrf(req, tokenHash(req)))) {
      return fail(res, 403, 'CSRF_DENIED', 'Request unavailable.')
    }
    res.locals.adminUid = session.uid
    next()
  }
  router.get('/checkout-profile', customerOnly, async (req, res) => {
    const details = await services.checkoutProfile(res.locals.customerUid)
    res.json({ data: { details, csrfToken: csrfToken(tokenHash(req)) } })
  })
  router.put('/checkout-profile', customerOnly, json({ limit: '4kb', inflate: false }), async (req, res) => {
    const input = checkoutDetails.safeParse(req.body)
    if (!input.success) return fail(res, 400, 'INVALID_INPUT', 'Check the contact and delivery details.')
    await services.saveCheckoutDetails(res.locals.customerUid, input.data)
    res.sendStatus(204)
  })
  router.use(handleBody)
  return { router, customerOnly, adminOnly }
}
