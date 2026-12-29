import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { Router, json, type RequestHandler, type Response } from 'express'
import type { createFoundation } from './foundation.js'
import { z } from 'zod'
import { formLimit, type LimitStores } from '../security/writeLimits.js'
import { sendTemplate, type WhatsAppConfig } from './whatsapp.js'

// The WhatsApp number check before the checkout tick counts (owner, 21 Dec). The code is kept only as an HMAC, bound to the
// session and the phone, for as long as Meta keeps the message (5 minutes); a right code marks the phone verified for that
// session for 30 minutes, and the order route re-reads it. Logs carry codes only: never the phone or the code.
type Redis = ReturnType<typeof createFoundation>['redis']
export const CODE_TTL_SECONDS = 300
export const VERIFIED_TTL_SECONDS = 30 * 60
const MAX_ATTEMPTS = 5
const RESEND_SECONDS = 60
const hourMs = 60 * 60_000
const india = /^\+91[6-9]\d{9}$/
const e164 = /^\+[1-9]\d{7,14}$/
// shortcut: one HMAC key per process, so a restart ends the codes in flight; a second API instance needs a shared key.
const macKey = randomBytes(32)
const mac = (session: string, phone: string, code: string) => createHmac('sha256', macKey).update(session + '\n' + phone + '\n' + code).digest()
const phoneHash = (phone: string) => createHash('sha256').update('sks:wa-phone:' + phone).digest('hex').slice(0, 32)
// Checkout codes are keyed by the sign-in session, form codes by a random verification id. The prefixes differ, so a code
// or a proof from one can never be used for the other.
type Scope = { code: string, verified: string }
const CHECKOUT: Scope = { code: 'sks:wa-code:', verified: 'sks:wa-verified:' }
const FORM: Scope = { code: 'sks:wa-form-code:', verified: 'sks:wa-form-verified:' }
const verifiedKey = (session: string) => CHECKOUT.verified + session
// Form codes come out of the shared daily budget, at most this many a day, so the forms can never use up checkout's codes.
export const FORM_CODES_PER_DAY = 30
// And at most this many form codes a day to one number.
export const FORM_CODES_PER_PHONE_DAY = 5
// Form ids are kept in Redis only as a hash.
const formKey = (id: string) => createHash('sha256').update('sks:wa-form-id:' + id).digest('hex')
// Every cap is read first and all are counted only when none is full, so a refused code uses up no other budget.
// ARGV: the limits, then the windows in milliseconds. Returns {1}, or {0, the full cap's position, its PTTL}.
export const countCaps = `for i=1,#KEYS do
  if tonumber(redis.call('GET',KEYS[i]) or '0')>=tonumber(ARGV[i]) then return {0,i,redis.call('PTTL',KEYS[i])} end
end
for i=1,#KEYS do
  if redis.call('INCR',KEYS[i])==1 then redis.call('PEXPIRE',KEYS[i],ARGV[#KEYS+i]) end
end
return {1}`
// One step on the database side: no code, too many tries (removed), or the try number and the stored HMAC.
const attempt = `if redis.call('EXISTS',KEYS[1])==0 then return {0} end
local n=redis.call('HINCRBY',KEYS[1],'attempts',1)
if n>tonumber(ARGV[1]) then redis.call('DEL',KEYS[1]); return {2} end
return {1, n, redis.call('HGET',KEYS[1],'mac')}`
// Only the request that removes the code wins, so a code works once.
const claim = "if redis.call('HGET',KEYS[1],'mac')==ARGV[1] then return redis.call('DEL',KEYS[1]) end; return 0"
// A form proof names one phone and serves one enquiry: the first enquiry id is kept, and only that id (a retry) passes again.
const spend = `local p=redis.call('HGET',KEYS[1],'phone')
if not p or p~=ARGV[1] then return 0 end
local used=redis.call('HGET',KEYS[1],'used')
if not used then redis.call('HSET',KEYS[1],'used',ARGV[2]); return 1 end
if used==ARGV[2] then return 1 end
return 0`

export type VerifyLimits = { perSession: number, perPhone: number, perDay: number, perAddress: number }
export function readVerifyLimits(env: Record<string, string | undefined> = process.env): VerifyLimits {
  const read = (value: string | undefined, fallback: number) => {
    const number = Number(value)
    return value && Number.isInteger(number) && number > 0 && number <= 100_000 ? number : fallback
  }
  return { perSession: read(env.WHATSAPP_OTP_PER_SESSION_HOUR, 5), perPhone: read(env.WHATSAPP_OTP_PER_PHONE_HOUR, 3),
    perDay: read(env.WHATSAPP_OTP_PER_DAY, 100), perAddress: read(env.WHATSAPP_OTP_PER_IP_HOUR, 10) }
}

// The phone this session proved, if within 30 minutes; the order route calls it inside its transaction.
export const verifiedWhatsApp = (redis: Redis) => async (res: Response) => {
  const session = res.locals.customerSession as string | undefined
  const stored = session ? await redis.get(verifiedKey(session)) : null
  const value = stored ? JSON.parse(stored) as { phone: string, at: number } : undefined
  return value && Date.now() - value.at < VERIFIED_TTL_SECONDS * 1000 ? value.phone : undefined
}

type Failure = { status: number, code: string, message: string, details?: object }
const tooMany = (retryAfterSeconds: number): Failure =>
  ({ status: 429, code: 'TOO_MANY_CODES', message: 'Too many codes. Please try again later.', details: { retryAfterSeconds } })
const tooManyAttempts: Failure = { status: 429, code: 'TOO_MANY_ATTEMPTS', message: 'Too many wrong codes. Ask for a new one.' }
const wrongPhone = (phone: string): Failure | undefined =>
  !e164.test(phone) ? { status: 422, code: 'INVALID_PHONE', message: 'Enter the full number, for example +91 98765 43210.' }
  : !india.test(phone) ? { status: 422, code: 'WHATSAPP_INDIA_ONLY', message: 'WhatsApp codes go to Indian mobile numbers only.' } : undefined
export const whatsappCodeOff: Failure = { status: 409, code: 'WHATSAPP_OFF', message: 'WhatsApp messages are switched off.' }
export const sendFailure = (res: Response, failure: Failure) => res.status(failure.status)
  .json({ error: { code: failure.code, message: failure.message, ...(failure.details && { details: failure.details }) }, requestId: res.locals.requestId })

// The shared steps: count the caps, make, keep and send a code, and check a code. Used by checkout and by the forms.
function codeSteps(redis: Redis, config: WhatsAppConfig, template: string, request: typeof fetch) {
  return {
    async send(scope: Scope, id: string, phone: string, caps: (readonly [string, number, number])[], requestId: unknown): Promise<Failure | undefined> {
      const [open, full, ttl] = await redis.eval(countCaps, { keys: caps.map(([name]) => 'sks:wa-cap:' + name),
        arguments: [...caps.map(([, limit]) => String(limit)), ...caps.map(([, , windowMs]) => String(windowMs))] }) as [number, number?, number?]
      if (!open) {
        console.warn(JSON.stringify({ event: 'whatsapp_code_capped', requestId, cap: caps[full! - 1][0].split(':')[0] }))
        return tooMany(Math.max(1, Math.ceil(ttl! / 1000)))
      }
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
      const key = scope.code + id
      // A new code replaces the old one, with fresh tries.
      await redis.multi().del(key).hSet(key, { mac: mac(key, phone, code).toString('hex'), attempts: '0' }).expire(key, CODE_TTL_SECONDS).exec()
      const outcome = await sendTemplate(config, request, phone, template, [
        { type: 'body', parameters: [{ type: 'text', text: code }] },
        { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] },
      ])
      // One answer whether or not the number is on WhatsApp; any other provider error is generic.
      if (outcome.kind === 'sent' || outcome.code === 'NOT_WHATSAPP_USER') return undefined
      await redis.del(key)
      console.warn(JSON.stringify({ event: 'whatsapp_code_failed', requestId, code: outcome.code }))
      return { status: 502, code: 'WHATSAPP_SEND_FAILED', message: 'We could not send the code. Please try again.' }
    },
    // Undefined when the code is right; the caller then records the proof.
    async check(scope: Scope, id: string, phone: string, code: string): Promise<Failure | undefined> {
      const key = scope.code + id
      const [state, tries, stored] = await redis.eval(attempt, { keys: [key], arguments: [String(MAX_ATTEMPTS)] }) as [number, number?, string?]
      if (state === 0) return { status: 410, code: 'CODE_EXPIRED', message: 'The code expired. Ask for a new one.' }
      if (state === 2) return tooManyAttempts
      const expected = Buffer.from(stored!, 'hex')
      const given = mac(key, phone, code)
      if (expected.length === given.length && timingSafeEqual(expected, given)
        && await redis.eval(claim, { keys: [key], arguments: [stored!] }) === 1) return undefined
      if (tries! >= MAX_ATTEMPTS) {
        await redis.del(key)
        return tooManyAttempts
      }
      return { status: 422, code: 'WRONG_CODE', message: 'That code is not right.', details: { triesLeft: MAX_ATTEMPTS - tries! } }
    },
  }
}

const perAddressLimit = (stores: LimitStores | undefined, limits: VerifyLimits) => formLimit(stores, { name: 'whatsapp-code',
  limit: limits.perAddress, windowMs: hourMs, message: 'Too many codes. Please try again later.' })

export function whatsappVerifyRoutes(redis: Redis, customerOnly: RequestHandler, config: WhatsAppConfig | undefined, template: string,
  stores?: LimitStores, limits = readVerifyLimits({}), request: typeof fetch = fetch) {
  const router = Router()
  const steps = config && codeSteps(redis, config, template, request)
  const input = z.strictObject({ phone: z.string().max(20), code: z.string().regex(/^\d{6}$/).optional() })
  // Off, the body, the phone: the cheap checks come before any limit counts.
  const checked: RequestHandler = (req, res, next) => {
    if (!config) return sendFailure(res, whatsappCodeOff)
    if (!res.locals.customerSession) return sendFailure(res, { status: 401, code: 'SIGN_IN_REQUIRED', message: 'Sign in as a customer.' })
    const body = input.safeParse(req.body)
    if (!body.success || (req.path === '/check') !== (body.data.code !== undefined)) {
      return sendFailure(res, { status: 422, code: 'INVALID_INPUT', message: 'Provide your phone number and code.' })
    }
    const phone = wrongPhone(body.data.phone)
    if (phone) return sendFailure(res, phone)
    res.locals.whatsappVerify = body.data
    next()
  }
  router.use(customerOnly, json({ limit: '1kb', inflate: false }))

  router.post('/start', checked, perAddressLimit(stores, limits), async (_req, res) => {
    const session: string = res.locals.customerSession
    const { phone } = res.locals.whatsappVerify as { phone: string }
    const failure = await steps!.send(CHECKOUT, session, phone, [['session:' + session, limits.perSession, hourMs],
      ['phone:' + phoneHash(phone), limits.perPhone, hourMs], ['day', limits.perDay, 24 * hourMs]], res.locals.requestId)
    if (failure) return sendFailure(res, failure)
    return res.status(202).json({ data: { status: 'sent', resendInSeconds: RESEND_SECONDS } })
  })

  router.post('/check', checked, async (_req, res) => {
    const session: string = res.locals.customerSession
    const { phone, code } = res.locals.whatsappVerify as { phone: string, code: string }
    const failure = await steps!.check(CHECKOUT, session, phone, code)
    if (failure) return sendFailure(res, failure)
    await redis.set(verifiedKey(session), JSON.stringify({ phone, at: Date.now() }), { EX: VERIFIED_TTL_SECONDS })
    return res.json({ data: { verified: true } })
  })
  return router
}

// The enquiry forms (22 Dec): no sign-in, so each code gets a random verification id. The enquiry route checks the form's
// guards and captcha first, then calls these.
const verificationId = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
export function formWhatsAppCodes(redis: Redis, config: WhatsAppConfig, template: string, limits = readVerifyLimits({}),
  request: typeof fetch = fetch) {
  const steps = codeSteps(redis, config, template, request)
  return {
    phoneProblem: wrongPhone,
    perAddress: (stores?: LimitStores) => perAddressLimit(stores, limits),
    async start(phone: string, requestId: unknown): Promise<Failure | { verificationId: string, resendInSeconds: number }> {
      const id = randomBytes(32).toString('base64url')
      // The per-phone hour and the day total are shared with checkout; the form caps are checked with them in one step.
      const failure = await steps.send(FORM, formKey(id), phone, [['phone:' + phoneHash(phone), limits.perPhone, hourMs],
        ['form-phone-day:' + phoneHash(phone), FORM_CODES_PER_PHONE_DAY, 24 * hourMs], ['form-day', FORM_CODES_PER_DAY, 24 * hourMs],
        ['day', limits.perDay, 24 * hourMs]], requestId)
      return failure ?? { verificationId: id, resendInSeconds: RESEND_SECONDS }
    },
    async check(id: string, phone: string, code: string): Promise<Failure | undefined> {
      if (!verificationId.safeParse(id).success) return { status: 410, code: 'CODE_EXPIRED', message: 'The code expired. Ask for a new one.' }
      const failure = await steps.check(FORM, formKey(id), phone, code)
      const proof = FORM.verified + formKey(id)
      if (!failure) await redis.multi().hSet(proof, { phone: phoneHash(phone) }).expire(proof, VERIFIED_TTL_SECONDS).exec()
      return failure
    },
    // True when the id proved this phone in the last 30 minutes and serves no other enquiry.
    async spend(id: string, phone: string, enquiryId: string) {
      return verificationId.safeParse(id).success
        && await redis.eval(spend, { keys: [FORM.verified + formKey(id)], arguments: [phoneHash(phone), enquiryId] }) === 1
    },
  }
}
