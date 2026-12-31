import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { Router, json, type Request, type RequestHandler, type Response } from 'express'
import type { createFoundation } from './foundation.js'
import { z } from 'zod'
import { humanCheck, type turnstile } from '../security/turnstile.js'
import { formLimit, type LimitStores } from '../security/writeLimits.js'
import { sendTemplate, type WhatsAppConfig } from './whatsapp.js'

// The WhatsApp number check before the checkout tick counts (owner, 21 Dec). The code is kept only as an HMAC, bound to the
// session and the phone, for as long as Meta keeps the message (5 minutes); a right code makes the number known for that
// customer (knownNumbers below), and the order route reads it again. Logs carry codes only: never the phone or the code.
type Redis = ReturnType<typeof createFoundation>['redis']
export const CODE_TTL_SECONDS = 300
export const VERIFIED_TTL_SECONDS = 30 * 60
const KNOWN_TTL_SECONDS = 180 * 86_400
const KNOWN_NUMBERS = 20
const MAX_ATTEMPTS = 5
const RESEND_SECONDS = 60
const hourMs = 60 * 60_000
// How long a person waits after too many codes (owner, 31 Dec: 2 minutes, not 1 hour); the day caps below hold the total.
const waitMs = 2 * 60_000
const india = /^\+91[6-9]\d{9}$/
const e164 = /^\+[1-9]\d{7,14}$/
// shortcut: one HMAC key per process, so a restart ends the codes in flight; a second API instance needs a shared key.
const macKey = randomBytes(32)
const mac = (session: string, phone: string, code: string) => createHmac('sha256', macKey).update(session + '\n' + phone + '\n' + code).digest()
const phoneHash = (phone: string) => createHash('sha256').update('sks:wa-phone:' + phone).digest('hex').slice(0, 32)
// Checkout codes are keyed by the sign-in session, form codes by a random verification id. The prefixes differ, so a code
// or a proof from one can never be used for the other.
const CHECKOUT = 'sks:wa-code:'
const FORM = 'sks:wa-form-code:'
const formProof = (id: string) => 'sks:wa-form-verified:' + formKey(id)
// The forms' own day, apart from checkout's (WHATSAPP_OTP_PER_DAY): only a checked number can order, so the forms must never
// use up the buyers' codes. Together they stay below the 250 people a day that Meta allows a new business.
export const FORM_CODES_PER_DAY = 30
// And one customer account can't use up the buyers' day.
export const CODES_PER_CUSTOMER_DAY = 10
export const CODES_PER_ADDRESS_DAY = 40
// All codes a day to one number, checkout and forms together, so nobody can fill a stranger's phone.
export const CODES_PER_PHONE_DAY = 10
// And at most this many form codes a day to one number.
export const FORM_CODES_PER_PHONE_DAY = 5
// Form ids are kept in Redis only as a hash.
const formKey = (id: string) => createHash('sha256').update('sks:wa-form-id:' + id).digest('hex')
// Every cap is read first and all are counted only when none is full, so a refused code uses up no other budget.
// ARGV: the limits, then the windows in milliseconds. Returns {1}, or {0, the full cap's position, its PTTL}.
const count = `for i=1,#KEYS do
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
  return { perSession: read(env.WHATSAPP_OTP_PER_SESSION, 5), perPhone: read(env.WHATSAPP_OTP_PER_PHONE, 3),
    perDay: read(env.WHATSAPP_OTP_PER_DAY, 170), perAddress: read(env.WHATSAPP_OTP_PER_IP_HOUR, 10) }
}

// The numbers a customer or a visitor's device has proved, so the same one needs no second code (owner, 30 Dec): a sorted set
// per owner, scored by the time of the right code, for 180 days; use never renews it, because numbers get new owners. The
// owner is part of every hash and is never stored or logged, so Redis alone shows neither owner nor phone.
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
export const customerOwner = (uid: string) => 'customer:' + uid
export const knownKey = (owner: string) => 'sks:wa-known:' + sha('sks:wa-known-owner:' + owner)
// The device that sent a form, by enquiry, so erasing the enquiry can forget that device too.
export const knownEnquiryKey = (id: string) => 'sks:wa-known-enquiry:' + id
const knownMember = (owner: string, phone: string) => sha('sks:wa-known-phone:' + owner + '\n' + phone)
export function knownNumbers(redis: Redis) {
  return {
    // Redis down or the entry gone: not known, so the code is asked again.
    async has(owner: string, phone: string) {
      const key = knownKey(owner)
      try {
        await redis.zRemRangeByScore(key, 0, Date.now() - KNOWN_TTL_SECONDS * 1000)
        return await redis.zScore(key, knownMember(owner, phone)) !== null
      } catch { return false }
    },
    async remember(owner: string, phone: string) {
      const key = knownKey(owner)
      await redis.multi().zAdd(key, { value: knownMember(owner, phone), score: Date.now() })
        .zRemRangeByRank(key, 0, -KNOWN_NUMBERS - 1).expire(key, KNOWN_TTL_SECONDS).exec()
    },
  }
}

// Whether this customer proved this number; the order route calls it inside its transaction.
export const verifiedWhatsApp = (redis: Redis) => async (res: Response, phone: string) =>
  knownNumbers(redis).has(customerOwner(res.locals.customerUid as string), phone)

// Today's checkout codes for the admin, a count only. Nothing when Redis is down or slow: the order list waits half a second at most.
export const codesToday = (redis: Pick<Redis, 'get'>, limit: number) => async () => {
  try {
    const today = await Promise.race([redis.get('sks:wa-cap:day'), wait(500, false as const)])
    return today === false ? undefined : { today: Number(today ?? 0), limit }
  } catch { return undefined }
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
    async send(scope: string, id: string, phone: string, caps: (readonly [string, number, number])[], requestId: unknown): Promise<Failure | undefined> {
      const [open, full, ttl] = await redis.eval(count, { keys: caps.map(([name]) => 'sks:wa-cap:' + name),
        arguments: [...caps.map(([, limit]) => String(limit)), ...caps.map(([, , windowMs]) => String(windowMs))] }) as [number, number?, number?]
      if (!open) {
        console.warn(JSON.stringify({ event: 'whatsapp_code_capped', requestId, cap: caps[full! - 1][0].split(':')[0] }))
        return tooMany(Math.max(1, Math.ceil(ttl! / 1000)))
      }
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
      const key = scope + id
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
      return { status: 503, code: 'WHATSAPP_SEND_FAILED', message: 'We could not send the code. Please try again.' }
    },
    // Undefined when the code is right; the caller then records the proof.
    async check(scope: string, id: string, phone: string, code: string): Promise<Failure | undefined> {
      const key = scope + id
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

// One number's caps, the same keys for checkout and the forms.
const phoneCaps = (limits: VerifyLimits, phone: string): [string, number, number][] => [['phone-wait:' + phoneHash(phone), limits.perPhone, waitMs],
  ['phone-day:' + phoneHash(phone), CODES_PER_PHONE_DAY, 24 * hourMs]]
const perAddressLimit = (stores: LimitStores | undefined, limits: VerifyLimits) => formLimit(stores, { name: 'whatsapp-code',
  limit: limits.perAddress, windowMs: hourMs, message: 'Too many codes. Please try again later.' })

export function whatsappVerifyRoutes(redis: Redis, customerOnly: RequestHandler, config: WhatsAppConfig | undefined, template: string,
  stores: LimitStores | undefined, limits: VerifyLimits, request: typeof fetch,
  // Required, so a caller can't forget it; undefined only where no security check is configured.
  captcha: ReturnType<typeof turnstile> | undefined) {
  const router = Router()
  const human = humanCheck(captcha, (res, status, code, message) => sendFailure(res, { status, code, message }))
  // Checkout only: many accounts at one address can't use up the buyers' day. Mobile networks share addresses, so it is roomy.
  const perAddressDay = formLimit(stores, { name: 'whatsapp-code-day', limit: CODES_PER_ADDRESS_DAY, windowMs: 24 * hourMs, message: 'Too many codes. Please try again later.' })
  const steps = config && codeSteps(redis, config, template, request)
  const known = knownNumbers(redis)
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

  // The page asks this to show the number as verified; it sends nothing and answers only for the caller's own numbers.
  router.post('/known', checked, async (_req, res) => res.json({ data: {
    verified: await known.has(customerOwner(res.locals.customerUid), res.locals.whatsappVerify.phone) } }))

  router.post('/start', checked, async (req, res, next) => { if (await human(req, res)) next() }, perAddressLimit(stores, limits), perAddressDay, async (_req, res) => {
    const session: string = res.locals.customerSession
    const { phone } = res.locals.whatsappVerify as { phone: string }
    if (await known.has(customerOwner(res.locals.customerUid), phone)) return res.json({ data: { status: 'verified' } })
    const failure = await steps!.send(CHECKOUT, session, phone, [['session-wait:' + session, limits.perSession, waitMs], ...phoneCaps(limits, phone),
      ['customer-day:' + sha('sks:wa-cap:' + res.locals.customerUid), CODES_PER_CUSTOMER_DAY, 24 * hourMs],
      ['day', limits.perDay, 24 * hourMs]], res.locals.requestId)
    if (failure) return sendFailure(res, failure)
    return res.status(202).json({ data: { status: 'sent', resendInSeconds: RESEND_SECONDS } })
  })

  router.post('/check', checked, async (_req, res) => {
    const session: string = res.locals.customerSession
    const { phone, code } = res.locals.whatsappVerify as { phone: string, code: string }
    const failure = await steps!.check(CHECKOUT, session, phone, code)
    if (failure) return sendFailure(res, failure)
    await known.remember(customerOwner(res.locals.customerUid), phone)
    return res.json({ data: { verified: true } })
  })
  return router
}

// The enquiry forms (22 Dec): no sign-in, so each code gets a random verification id. The enquiry route checks the form's
// guards and captcha first, then calls these. A proved number is known for the signed-in customer at once, or else for the
// device, by a random cookie, once an enquiry with that number was accepted (30 Dec).
const verificationId = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
export function formWhatsAppCodes(redis: Redis, config: WhatsAppConfig, template: string, limits = readVerifyLimits({}),
  request: typeof fetch = fetch, customerUid?: (req: Request) => Promise<string | undefined>) {
  const steps = codeSteps(redis, config, template, request)
  const known = knownNumbers(redis)
  const cookieName = (secure: boolean) => secure ? '__Host-sks_wa_device' : 'sks_wa_device_dev'
  // The customer when signed in, never the device then; undefined when the sign-in can't be read, so nothing is known or kept.
  async function visitor(req: Request, secure: boolean): Promise<{ owner?: string, device?: string } | undefined> {
    let uid: string | undefined
    try { uid = await customerUid?.(req) } catch { return undefined }
    if (uid) return { owner: customerOwner(uid) }
    const name = cookieName(secure) + '='
    const device = verificationId.safeParse(req.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(name))?.slice(name.length)).data
    return device ? { owner: 'device:' + device, device } : {}
  }
  return {
    phoneProblem: wrongPhone,
    async known(req: Request, secure: boolean, phone: string) {
      const owner = (await visitor(req, secure))?.owner
      return owner !== undefined && known.has(owner, phone)
    },
    // After a right code: a signed-in customer's number is known at once. A visitor's waits for the enquiry (accepted).
    async proved(req: Request, secure: boolean, phone: string) {
      const found = await visitor(req, secure)
      if (found?.owner && !found.device) await known.remember(found.owner, phone)
    },
    // A ticked enquiry was stored. It notes the visitor's device, so that erasing the enquiry forgets it, and a number that
    // came with a code is known on that device from now on. The enquiry is already saved, so a failure here only means that
    // the code is asked again.
    async accepted(req: Request, res: Response, secure: boolean, phone: string, enquiryId: string, fresh: boolean) {
      const found = await visitor(req, secure)
      if (!found || (found.owner && !found.device)) return
      const device = found.device ?? randomBytes(32).toString('base64url')
      const owner = 'device:' + device
      try {
        await redis.set(knownEnquiryKey(enquiryId), knownKey(owner), { EX: KNOWN_TTL_SECONDS })
        if (!fresh) return
        await known.remember(owner, phone)
        res.cookie(cookieName(secure), device, { httpOnly: true, secure, sameSite: 'lax', path: '/', maxAge: KNOWN_TTL_SECONDS * 1000 })
      } catch { /* asked again */ }
    },
    perAddress: (stores?: LimitStores) => perAddressLimit(stores, limits),
    async start(phone: string, requestId: unknown): Promise<Failure | { verificationId: string, resendInSeconds: number }> {
      const id = randomBytes(32).toString('base64url')
      // The number's caps are shared with checkout; the form caps are checked with it in one step.
      const failure = await steps.send(FORM, formKey(id), phone, [...phoneCaps(limits, phone),
        ['form-phone-day:' + phoneHash(phone), FORM_CODES_PER_PHONE_DAY, 24 * hourMs], ['form-day', FORM_CODES_PER_DAY, 24 * hourMs]], requestId)
      return failure ?? { verificationId: id, resendInSeconds: RESEND_SECONDS }
    },
    async check(id: string, phone: string, code: string): Promise<Failure | undefined> {
      if (!verificationId.safeParse(id).success) return { status: 410, code: 'CODE_EXPIRED', message: 'The code expired. Ask for a new one.' }
      const failure = await steps.check(FORM, formKey(id), phone, code)
      const proof = formProof(id)
      if (!failure) await redis.multi().hSet(proof, { phone: phoneHash(phone) }).expire(proof, VERIFIED_TTL_SECONDS).exec()
      return failure
    },
    // True when the id proved this phone in the last 30 minutes and serves no other enquiry.
    async spend(id: string, phone: string, enquiryId: string) {
      return verificationId.safeParse(id).success
        && await redis.eval(spend, { keys: [formProof(id)], arguments: [phoneHash(phone), enquiryId] }) === 1
    },
  }
}
