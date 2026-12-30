import { json, Router, type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express'
import { formLimit, hashedKey, type LimitStores } from './security/writeLimits.js'
import type { turnstile } from './security/turnstile.js'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { locationInput } from './locations.js'
import { referenceNotifications } from './referenceNotifications.js'
import { storePhone } from '../shared/storeLocation.js'
import { topics } from '../shared/supportTopics.js'
import { sendFailure, whatsappCodeOff, type formWhatsAppCodes } from './infrastructure/whatsappVerify.js'

export const enquiryInput = z.strictObject({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().max(254).pipe(z.email()),
  phone: z.string().trim().regex(/^\+[1-9]\d{7,14}$/).optional(),
  subject: z.string().trim().min(1).max(100),
  message: z.string().trim().min(1).max(1500),
  location: locationInput.optional(),
})
// The storefront forms (21 Dec) name their type; the contact form sends name, phone and message and may leave out the email,
// and its stored topic is fixed. Any form may ask for a WhatsApp "request received" message, which needs a phone.
export const CONTACT_SUBJECT = 'Message to the shop'
export const publicEnquiryInput = enquiryInput.extend({
  type: z.enum(['contact', 'grievance', 'bulk', 'festival']).optional(),
  email: enquiryInput.shape.email.optional(),
  subject: enquiryInput.shape.subject.optional(),
  whatsappOptIn: z.boolean().optional(),
}).refine(form => form.type === 'contact' ? Boolean(form.phone) : Boolean(form.email && form.subject))
  .refine(form => !form.whatsappOptIn || Boolean(form.phone))
  // A contact message without an email keeps the column's empty string; no limit or notice keys on it.
  .transform(({ type, ...form }) => ({ ...form, email: form.email ?? '', subject: type === 'contact' ? CONTACT_SUBJECT : form.subject ?? '',
    whatsappOptIn: form.whatsappOptIn ?? false }))
export type PublicEnquiry = z.output<typeof publicEnquiryInput>
export const inquiryStatus = z.enum(['New', 'In review', 'Resolved'])
// The form an enquiry came from is its subject: the bulk and festival forms send their topic's title; every other form is a query.
const orderTopics = new Set([topics['bulk-enquiry'].title, topics['festival-preorders'].title].map(title => title.toLowerCase()))
export const enquiryGroup = (subject: string) => orderTopics.has(subject.trim().toLowerCase()) ? 'orders' : 'queries'
// India has one time zone, 5 h 30 min ahead of UTC, and no daylight saving.
const istOffsetMs = 330 * 60_000
const istDate = () => new Date(Date.now() + istOffsetMs).toISOString().slice(0, 10)
const secondsToIstMidnight = () => 86_400 - Math.floor((Date.now() + istOffsetMs) / 1000) % 86_400
// One mailbox however it is spelled: case, dots and +tags fold together (Gmail's rules, applied to every address).
export const canonicalGmail = (email: string) => {
  const [mailbox, domain] = email.toLowerCase().split('@')
  return mailbox.split('+')[0].replaceAll('.', '') + '@' + domain
}

export function inquiryStore(db: DatabaseSync) {
  referenceNotifications(db)
  db.exec(`CREATE TABLE IF NOT EXISTS customer_inquiries (
    id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL, subject TEXT NOT NULL,
    message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'New' CHECK (status IN ('New', 'In review', 'Resolved')),
    createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, location TEXT, phone TEXT
  ) STRICT`)
  db.exec(`CREATE TABLE IF NOT EXISTS admin_inquiry_archives (
    id TEXT PRIMARY KEY REFERENCES customer_inquiries(id), archivedAt TEXT NOT NULL, actor TEXT NOT NULL
  ) STRICT`)
  db.exec('BEGIN IMMEDIATE')
  try {
    const columns = db.prepare('PRAGMA table_info(customer_inquiries)').all()
    if (!columns.some(column => column.name === 'location')) {
      db.exec('ALTER TABLE customer_inquiries ADD COLUMN location TEXT')
    }
    if (!columns.some(column => column.name === 'phone')) db.exec('ALTER TABLE customer_inquiries ADD COLUMN phone TEXT')
    db.exec(`CREATE TRIGGER IF NOT EXISTS enqueue_inquiry_reference AFTER INSERT ON customer_inquiries
      BEGIN
        INSERT OR IGNORE INTO reference_notifications(kind, reference, channel, recipient)
          VALUES ('ticket', NEW.id, 'email', NEW.email);
        INSERT OR IGNORE INTO reference_notifications(kind, reference, channel, recipient)
          SELECT 'ticket', NEW.id, 'sms', NEW.phone WHERE NEW.phone IS NOT NULL;
      END`)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  const insert = db.prepare('INSERT INTO customer_inquiries (id, name, email, subject, message, createdAt, updatedAt, location, phone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
  const get = db.prepare('SELECT * FROM customer_inquiries WHERE id = ?')
  const active = 'id NOT IN (SELECT id FROM admin_inquiry_archives)'
  const list = db.prepare(`SELECT * FROM customer_inquiries WHERE ${active} ORDER BY createdAt DESC, id DESC LIMIT 100`)
  const update = db.prepare(`UPDATE customer_inquiries SET status = ?, updatedAt = ? WHERE id = ? AND ${active} RETURNING *`)
  const activeStatus = db.prepare(`SELECT status FROM customer_inquiries WHERE id = ? AND ${active}`)
  const archive = db.prepare(`INSERT OR IGNORE INTO admin_inquiry_archives
    SELECT id, ?, ? FROM customer_inquiries WHERE (? IS NULL OR id = ?)`)
  const demand = db.prepare(`SELECT subject AS label, COUNT(*) AS count FROM customer_inquiries
    WHERE createdAt >= ? GROUP BY lower(subject) ORDER BY count DESC, label LIMIT 10`)
  const read = (row: ReturnType<typeof get.get>) => row && ({
    ...row, location: typeof row.location === 'string' ? JSON.parse(row.location) : null,
  })
  return {
    // The preview store has no WhatsApp: the tick is dropped.
    create(id: string, { whatsappOptIn: _ignored, ...fields }: PublicEnquiry) {
      const instant = new Date().toISOString()
      const location = fields.location && Object.keys(fields.location).length ? JSON.stringify(fields.location) : null
      const phone = fields.phone ?? null
      const created = insert.run(id, fields.name, fields.email, fields.subject, fields.message, instant, instant, location, phone).changes === 1
      if (created) return 'created'
      const previous = get.get(id)
      return previous && Object.entries({ ...fields, location, phone }).every(([key, value]) => previous[key] === value) ? 'repeat' : 'conflict'
    },
    list: () => list.all().map(read),
    status: (id: string) => activeStatus.get(id)?.status,
    demand: (start: string) => demand.all(start),
    archive: (id: string | null, actor: string) => Number(archive.run(new Date().toISOString(), actor, id, id).changes),
    update: (id: string, status: z.infer<typeof inquiryStatus>) => read(update.get(status, new Date().toISOString(), id)),
  }
}

export function inquiryRoutes(store: { create: (id: string, fields: PublicEnquiry) =>
  'created' | 'repeat' | 'conflict' | Promise<'created' | 'repeat' | 'conflict'>, whatsappQueued?: (id: string) => Promise<boolean> }, fail: (res: Response, status: number, code: string, message: string) => void,
  captcha?: ReturnType<typeof turnstile>, stores?: LimitStores, exactOrigin?: string,
  // WhatsApp on: the forms' code check (22 Dec), and a ticked enquiry needs a proof from it.
  codes?: ReturnType<typeof formWhatsAppCodes>) {
  const router = Router()
  const message = 'Please wait before sending another enquiry.'
  const details = (res: Response) => (res.locals.enquiry as { fields: PublicEnquiry }).fields
  // Only checked enquiries count: per address (10 in 5 minutes), then per email and per phone (5 an hour each), so
  // rotating addresses can't flood one inbox and a failed check never locks anyone's email out.
  const perAddress = formLimit(stores, { name: 'inquiries', limit: 10, windowMs: 5 * 60_000, message })
  const perEmail = formLimit(stores, { name: 'inquiry-email', limit: 5, windowMs: 60 * 60_000, message, skip: (_req, res) => !details(res).email,
    key: (_req, res) => hashedKey('email', canonicalGmail(details(res).email)) })
  const perPhone = formLimit(stores, { name: 'inquiry-phone', limit: 5, windowMs: 60 * 60_000, message,
    skip: (_req, res) => !details(res).phone, key: (_req, res) => hashedKey('phone', details(res).phone ?? '') })
  // The owner's daily caps: 4 queries and 5 order enquiries (the bulk and festival forms) per IST calendar day, per email and
  // per phone, the first reached refusing. Not per address: many phones share one mobile-network address, and the 10 in 5
  // minutes per address plus the captcha guard each address. The key holds the IST date, so a new day starts a new count;
  // the 26-hour window only clears the old keys. Only stored sends count: a repeat or a refusal further on is taken back.
  const daily = [['queries', 4, 'You have sent 4 messages today.'], ['orders', 5, 'You have sent 5 order enquiries today.']] as const
  const dailyLimits = daily.flatMap(([group, limit, text]) => {
    const options = { limit, windowMs: 26 * 60 * 60_000, message: text + ' Please try again tomorrow, or call the shop on ' + storePhone + '.',
      counts: (res: Response) => res.statusCode === 201, retryAfter: secondsToIstMidnight }
    const other = (res: Response) => enquiryGroup(details(res).subject) !== group
    return [
      formLimit(stores, { ...options, name: 'inquiry-day-' + group + '-email', skip: (_req, res) => other(res) || !details(res).email,
        key: (_req, res) => hashedKey('email', canonicalGmail(details(res).email)) + ':' + istDate() }),
      formLimit(stores, { ...options, name: 'inquiry-day-' + group + '-phone', skip: (_req, res) => other(res) || !details(res).phone,
        key: (_req, res) => hashedKey('phone', details(res).phone ?? '') + ':' + istDate() }),
    ]
  })
  // `whatsapp` tells the forms whether to offer the WhatsApp tick.
  router.get('/captcha', (_req, res) => res.set('Cache-Control', 'no-store').json({ data: { siteKey: captcha?.siteKey ?? null,
    whatsapp: Boolean(codes) } }))
  // The form header and origin, for the enquiry and its WhatsApp code routes.
  const guard: RequestHandler = (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    const origin = req.get('Origin')
    if (req.get('X-Inquiry-Request') !== '1' || req.get('Sec-Fetch-Site') === 'cross-site' ||
      (exactOrigin ? origin !== exactOrigin : origin && origin !== `${req.protocol}://${req.get('host')}`)) {
      return fail(res, 403, 'ORIGIN_DENIED', 'Request unavailable.')
    }
    next()
  }
  // False when the security check failed (the answer is sent).
  const human = async (req: Request, res: Response) => {
    if (!captcha) return true
    const token = z.string().min(1).max(2048).safeParse(req.get('X-Captcha-Token'))
    if (!token.success) return fail(res, 403, 'CAPTCHA_REQUIRED', 'Please complete the security check.'), false
    let valid: boolean
    try { valid = await captcha.verify(token.data, 'inquiry') }
    catch { return fail(res, 503, 'CAPTCHA_UNAVAILABLE', 'The security check is unavailable. Please try again.'), false }
    if (!valid) return fail(res, 403, 'CAPTCHA_REQUIRED', 'Please complete a new security check.'), false
    return true
  }
  const small = json({ limit: '1kb', inflate: false })
  const badInput = { status: 422, code: 'INVALID_INPUT', message: 'Provide your phone number and code.' }
  const secure = exactOrigin?.startsWith('https:') ?? false
  const phoneOnly = z.strictObject({ phone: z.string().max(20) })
  // Whether this customer or device already proved this number; the page asks before it offers a code. Sends nothing.
  router.post('/whatsapp/known', guard, small, (req, res, next) => {
    if (!codes) return sendFailure(res, whatsappCodeOff)
    const body = phoneOnly.safeParse(req.body)
    if (!body.success) return sendFailure(res, badInput)
    const problem = codes.phoneProblem(body.data.phone)
    if (problem) return sendFailure(res, problem)
    res.locals.whatsappPhone = body.data.phone
    next()
  }, formLimit(stores, { name: 'whatsapp-known', limit: 120, windowMs: 60 * 60_000, message: 'Too many tries. Please try again later.' }), async (req, res) =>
    res.json({ data: { verified: await codes!.known(req, secure, res.locals.whatsappPhone) } }))
  // Header, off, body, phone and security check come before the per-address count; the code caps are counted after it.
  router.post('/whatsapp/start', guard, small, async (req, res, next) => {
    if (!codes) return sendFailure(res, whatsappCodeOff)
    const body = phoneOnly.safeParse(req.body)
    if (!body.success) return sendFailure(res, badInput)
    const problem = codes.phoneProblem(body.data.phone)
    if (problem) return sendFailure(res, problem)
    if (!await human(req, res)) return
    res.locals.whatsappPhone = body.data.phone
    next()
  }, codes ? codes.perAddress(stores) : (_req, _res, next) => next(), async (req, res) => {
    if (await codes!.known(req, secure, res.locals.whatsappPhone)) return res.json({ data: { status: 'verified' } })
    const result = await codes!.start(res.locals.whatsappPhone, res.locals.requestId)
    if ('status' in result) return sendFailure(res, result)
    return res.status(202).json({ data: { status: 'sent', ...result } })
  })
  // Each code allows 5 tries; this bounds the checks one address can make.
  const checks = formLimit(stores, { name: 'whatsapp-code-check', limit: 30, windowMs: 60 * 60_000, message: 'Too many tries. Please try again later.' })
  router.post('/whatsapp/check', guard, small, (req, res, next) => {
    if (!codes) return sendFailure(res, whatsappCodeOff)
    const body = z.strictObject({ verificationId: z.string().max(64), phone: z.string().max(20), code: z.string().regex(/^\d{6}$/) })
      .safeParse(req.body)
    if (!body.success) return sendFailure(res, badInput)
    const problem = codes.phoneProblem(body.data.phone)
    if (problem) return sendFailure(res, problem)
    res.locals.whatsappCheck = body.data
    next()
  }, checks, async (req, res) => {
    const { verificationId, phone, code } = res.locals.whatsappCheck as { verificationId: string, phone: string, code: string }
    const failure = await codes!.check(verificationId, phone, code)
    if (failure) return sendFailure(res, failure)
    await codes!.proved(req, secure, phone)
    return res.json({ data: { verified: true } })
  })
  // Origin, body, input and security check come before the limiter, so only checked enquiries count: mobile networks
  // put many customers behind one address.
  router.post('/', guard, json({ limit: '8kb', inflate: false }), async (req, res, next) => {
    // The code proof is not part of the enquiry: it is read here and never stored.
    const { whatsappVerification, ...body } = (typeof req.body === 'object' && req.body) || {}
    const proof = z.string().max(64).optional().safeParse(whatsappVerification)
    const fields = publicEnquiryInput.safeParse(body)
    const id = z.uuid().safeParse(req.get('Idempotency-Key'))
    if (!fields.success || !id.success || !proof.success) return fail(res, 400, 'INVALID_INPUT', 'Provide your name, email, topic and message.')
    if (fields.data.whatsappOptIn && !/^\+91[6-9]\d{9}$/.test(fields.data.phone ?? '')) {
      return fail(res, 422, 'WHATSAPP_INDIA_ONLY', 'WhatsApp messages go to Indian mobile numbers only. Untick WhatsApp or use a +91 number.')
    }
    if (!await human(req, res)) return
    res.locals.enquiry = { id: id.data, fields: fields.data, proof: proof.data }
    next()
  }, ...dailyLimits, perAddress, perEmail, perPhone, async (req, res) => {
    const { id, fields, proof } = res.locals.enquiry as { id: string, fields: PublicEnquiry, proof?: string }
    // With WhatsApp on, the tick needs a known number, or a code proof for this phone, spent on this enquiry only (a retry of
    // it passes).
    const fresh = Boolean(codes && fields.whatsappOptIn && proof && await codes.spend(proof, fields.phone!, id))
    if (codes && fields.whatsappOptIn && !fresh && !await codes.known(req, secure, fields.phone!)) {
      return fail(res, 409, 'WHATSAPP_NOT_VERIFIED', 'Confirm your WhatsApp number with the code first, or untick WhatsApp messages.')
    }
    const result = await store.create(id, fields)
    if (result === 'conflict') return fail(res, 409, 'INQUIRY_CHANGED', 'The enquiry changed. Please try again.')
    if (codes && fields.whatsappOptIn) await codes.accepted(req, res, secure, fields.phone!, id, fresh)
    res.status(result === 'created' ? 201 : 200).json({ data: { reference: id, whatsappQueued: await store.whatsappQueued?.(id) ?? false } })
  })
  const bodyError: ErrorRequestHandler = (error, _req, res, next) => {
    if ([400, 413, 415].includes(error.status)) fail(res, error.status, 'INVALID_INPUT', 'Invalid enquiry details.')
    else next(error)
  }
  router.use(bodyError)
  return router
}
