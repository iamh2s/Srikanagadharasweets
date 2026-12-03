import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import express, { type ErrorRequestHandler, type Request, type Response } from 'express'
import { ipKeyGenerator, MemoryStore, rateLimit } from 'express-rate-limit'
import { productFields, type catalogDatabase } from './catalogDatabase.js'
import { catalogSlug } from '../shared/catalogSlug.js'
import { inquiryStatus, type inquiryStore } from './inquiries.js'
import { z } from 'zod'
import type { testPaymentStore } from './razorpayTest.js'
import { reportingDays } from './adminReporting.js'
import { parseSpecialOffer } from './specialOffers.js'
import { sendMedia } from './mediaResponse.js'
import { uploadAdminMedia } from './cloudinary.js'

const lifetime = 4 * 60 * 60 * 1000
const signInLimit = 4
const signInWindow = 15 * 60_000
const digest = (value: string) => createHash('sha256').update(value).digest()

const adminError = (res: Response, status: number, code: string, message: string) =>
  res.status(status).json({ error: { code, message }, requestId: res.locals.requestId })
const handleBodyError: ErrorRequestHandler = (error, _req, res, next) => {
    if ([400, 413, 415].includes(error.status)) {
      adminError(res, error.status, 'INVALID_INPUT', 'Invalid request body.')
    } else next(error)
  }

export function adminSessions(catalog: ReturnType<typeof catalogDatabase>, payments?: ReturnType<typeof testPaymentStore>, inbox?: ReturnType<typeof inquiryStore>) {
  const router = express.Router()
  const audit = catalog.audit()

  const username = process.env.ADMIN_USERNAME ?? ''
  const password = process.env.ADMIN_PASSWORD ?? ''
  const minimumPassword = 12
  const configured = username.trim().length > 0 && username.length <= 128 && password.length >= minimumPassword && password.length <= 256
  const expectedUser = digest(username)
  const expectedPassword = digest(password)
  const secure = process.env.NODE_ENV === 'production'
  const cookieName = secure ? '__Host-ks_admin' : 'ks_admin_dev'
  const options = { httpOnly: true, secure, sameSite: 'strict' as const, path: '/' }
  const sessions = new Map<string, number>()
  const signInStore = new MemoryStore()
  const signInKey = (req: Request) => ipKeyGenerator(req.ip ?? req.socket.remoteAddress ?? '')
  const sessionKey = (req: Request) => {
    const entry = (req.headers.cookie ?? '').split(';').map(s => s.trim()).find(s => s.startsWith(cookieName + '='))
    return entry ? digest(entry.slice(cookieName.length + 1)).toString('hex') : ''
  }
  const fail = adminError
  const success = (res: Response, expiresAt: number) =>
    res.json({ data: { authenticated: true, expiresAt: new Date(expiresAt).toISOString() } })

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store')
    if (!configured) return fail(res, 503, 'ADMIN_UNAVAILABLE', 'Admin sign-in is unavailable.')
    if (req.path === '/session') res.set('X-Admin-Sign-In-Limit', String(signInLimit))
    if (req.method === 'POST' || req.method === 'DELETE' || req.method === 'PATCH') {
      // A cross-origin browser cannot send this header without a successful CORS preflight.
      if (req.get('X-Admin-Request') !== '1' || req.get('Sec-Fetch-Site') === 'cross-site') {
        return fail(res, 403, 'ORIGIN_DENIED', 'Request unavailable.')
      }
      const origin = req.get('Origin')
      const expectedOrigin = (secure ? 'https' : req.protocol) + '://' + req.get('host')
      if (origin && origin !== expectedOrigin) return fail(res, 403, 'ORIGIN_DENIED', 'Request unavailable.')
    }
    next()
  })
  router.get('/session', (req, res) => {
    const key = sessionKey(req)
    const expiry = sessions.get(key)
    if (expiry && expiry > Date.now()) return success(res, expiry)
    sessions.delete(key)
    return fail(res, 401, 'SIGN_IN_REQUIRED', 'Please sign in.')
  })
  router.get('/session/status', async (req, res) => {
    const key = sessionKey(req)
    const expiry = sessions.get(key) ?? 0
    const authenticated = expiry > Date.now()
    if (!authenticated) sessions.delete(key)
    const usage = await signInStore.get(signInKey(req))
    const resetAt = usage?.resetTime?.getTime() ?? 0
    const remaining = resetAt > Date.now() ? Math.max(0, signInLimit - (usage?.totalHits ?? 0)) : signInLimit
    res.json({ data: {
      authenticated,
      expiresAt: authenticated ? new Date(expiry).toISOString() : null,
      signIn: { limit: signInLimit, remaining, resetAt },
    } })
  })
  router.post('/session', rateLimit({
    windowMs: signInWindow, limit: signInLimit, identifier: 'admin-sign-in', standardHeaders: 'draft-8', legacyHeaders: false,
    store: signInStore,
    keyGenerator: signInKey,
    skipSuccessfulRequests: true,
    handler: (_req, res) => fail(res, 429, 'RATE_LIMITED', 'Too many sign-in attempts. Try again later.'),
  }), express.json({ limit: '4kb', inflate: false }), (req, res) => {
    const body = req.body
    if (!body || typeof body.username !== 'string' || typeof body.password !== 'string' ||
        Object.keys(body).length !== 2 || body.username.length > 128 || body.password.length > 256) {
      return fail(res, 400, 'INVALID_INPUT', 'Enter your username and password.')
    }
    const userMatches = timingSafeEqual(digest(body.username), expectedUser)
    const passwordMatches = timingSafeEqual(digest(body.password), expectedPassword)
    if (!userMatches || !passwordMatches) return fail(res, 401, 'INVALID_LOGIN', 'Incorrect username or password.')
    audit.append(username, 'Signed in')
    const now = Date.now()
    for (const [key, expiry] of sessions) if (expiry <= now) sessions.delete(key)
    sessions.delete(sessionKey(req))
    if (sessions.size >= 64) sessions.delete(sessions.keys().next().value!)
    const token = randomBytes(32).toString('hex')
    sessions.set(digest(token).toString('hex'), now + lifetime)
    res.cookie(cookieName, token, { ...options, maxAge: lifetime })
    return success(res, now + lifetime)
  })
  router.delete('/session', (req, res) => {
    if ((sessions.get(sessionKey(req)) ?? 0) > Date.now()) audit.append(username, 'Signed out')
    sessions.delete(sessionKey(req))
    res.clearCookie(cookieName, options)
    res.sendStatus(204)
  })
  const requireSession: express.RequestHandler = (req, res, next) => {
    const key = sessionKey(req)
    if ((sessions.get(key) ?? 0) <= Date.now()) {
      sessions.delete(key)
      return fail(res, 401, 'SIGN_IN_REQUIRED', 'Please sign in.')
    }
    next()
  }
  router.use(adminManagement(catalog, username, requireSession, payments, inbox, req =>
    (sessions.get(sessionKey(req)) ?? 0) > Date.now()))
  router.use(handleBodyError)
  return router
}

export function adminManagement(
  catalog: ReturnType<typeof catalogDatabase>, actor: string, requireSession: express.RequestHandler,
  payments?: ReturnType<typeof testPaymentStore>, inbox?: ReturnType<typeof inquiryStore>,
  sessionStillValid?: (req: Request) => boolean,
) {
  const router = express.Router()
  async function storeUploads(res: Response, ...files: ({ mime: string; bytes: Buffer } | null | undefined)[]) {
    try {
      for (const file of files) {
        if (!file) continue
        const uploaded = await uploadAdminMedia(file)
        if (uploaded) catalog.setCloudMedia(uploaded.id, uploaded.url)
      }
      return true
    } catch {
      adminError(res, 502, 'MEDIA_UPLOAD_FAILED', 'Cloudinary upload failed. Check the server settings and try again.')
      return false
    }
  }
  const audit = catalog.audit()
  const fail = adminError
  const jsonRequest = (kind: 'product' | 'offer'): express.RequestHandler => (req, res, next) => {
    if (!req.is('application/json')) return fail(res, 415, 'INVALID_INPUT', `Send a JSON ${kind} update.`)
    next()
  }
  const productJson = jsonRequest('product')
  const offerJson = jsonRequest('offer')
  const productBody = express.json({ limit: '27mb', inflate: false })
  const productId = (value: string | string[]) => typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : 0
  const offerBody = express.json({ limit: '27mb', inflate: false })
  const offerId = (value: string | string[]) => typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : 0
  function archiveRecords(path: string, archive: (id: string | null, actor: string) => number) {
    router.delete(path, requireSession, (req, res) => {
      if (req.get('X-Admin-Confirm') !== 'archive-all' || Object.keys(req.query).length) {
        return fail(res, 400, 'INVALID_INPUT', 'Confirm removal of all records.')
      }
      res.json({ data: { archived: archive(null, actor) } })
    })
    router.delete(path + '/:id', requireSession, (req, res) => {
      const id = z.uuid().safeParse(req.params.id)
      if (!id.success) return fail(res, 400, 'INVALID_INPUT', 'Use a valid record reference.')
      res.json({ data: { archived: archive(id.data, actor) } })
    })
  }
  router.get('/orders', requireSession, (_req, res) => res.json({ data: payments?.orders() ?? [] }))
  const reportPeriod = z.enum(['7', '30', '90', '365'])
  router.get('/analytics', requireSession, (req, res) => {
    const query = z.strictObject({ days: reportPeriod.optional(), rank: z.enum(['units', 'revenue']).optional() }).safeParse(req.query)
    if (!query.success) return fail(res, 400, 'INVALID_QUERY', 'Choose a supported reporting period.')
    const days = Number(query.data.days ?? '30')
    const firstDay = new Date(reportingDays(days).start).toISOString()
    res.json({ data: { sales: payments?.report(days, query.data.rank ?? 'units') ?? null, inquiryTopics: inbox?.demand(firstDay) ?? [] } })
  })
  router.get('/audit', requireSession, (req, res) => {
    const query = z.strictObject({ days: reportPeriod.optional(), action: z.string().max(40).optional(),
      offset: z.string().regex(/^\d{1,5}$/).optional() }).safeParse(req.query)
    if (!query.success || !inbox) return fail(res, 400, 'INVALID_QUERY', 'Choose valid audit filters.')
    const offset = Number(query.data.offset ?? 0)
    const events = audit.list({ action: query.data.action ?? '', days: Number(query.data.days ?? 30), offset }, Boolean(payments))
    res.json({ data: { events: events.slice(0, 50), nextOffset: events.length > 50 && offset < 99_950 ? offset + 50 : null } })
  })
  if (payments) archiveRecords('/orders', payments.archiveOrders)
  if (inbox) {
    archiveRecords('/inquiries', inbox.archive)
    router.get('/inquiries', requireSession, (_req, res) => res.json({ data: inbox.list() }))
    router.patch('/inquiries/:id', requireSession, express.json({ limit: '1kb', inflate: false }), (req, res) => {
      const id = z.uuid().safeParse(req.params.id)
      const fields = z.strictObject({ status: inquiryStatus }).safeParse(req.body)
      if (!id.success || !fields.success) return fail(res, 400, 'INVALID_INPUT', 'Choose a valid enquiry status.')
      const updated = audit.transaction(() => {
        const previous = inbox.status(id.data)
        const item = inbox.update(id.data, fields.data.status)
        if (item && previous !== fields.data.status) audit.append(actor, 'Enquiry status saved', id.data, previous + ' → ' + fields.data.status)
        return item
      })
      if (!updated) return fail(res, 404, 'INQUIRY_NOT_FOUND', 'Enquiry unavailable.')
      res.json({ data: updated })
    })
  }
  router.get('/offer-media/:id', requireSession, async (req, res) => {
    res.set('Cache-Control', 'private, no-store')
    const id = req.params.id
    const media = typeof id === 'string' && await catalog.specialOffers().media(id, true)
    if (!media) return fail(res, 404, 'NOT_FOUND', 'Offer media unavailable.')
    return sendMedia(req, res, media, 'private, no-store')
  })
  router.get('/offers', requireSession, async (_req, res) => {
    res.json({ data: await catalog.specialOffers().list(true) })
  })
  router.post('/offers', requireSession, offerJson, offerBody, async (req, res) => {
    const fields = await parseSpecialOffer(req.body)
    if (!fields) return fail(res, 400, 'INVALID_INPUT', 'Check the offer details and upload a valid image or video.')
    if (fields.published && !fields.imageData) return fail(res, 400, 'IMAGE_REQUIRED', 'Upload a cover image before publishing this offer.')
    if (sessionStillValid && !sessionStillValid(req)) return fail(res, 401, 'SIGN_IN_REQUIRED', 'Please sign in.')
    if (fields.published && !await storeUploads(res, fields.imageData, fields.videoData)) return
    const offer = await catalog.specialOffers().create(fields, actor)
    if (!offer) return fail(res, 400, 'INVALID_INPUT', 'This offer cannot be published without a cover image.')
    res.status(201).json({ data: offer })
  })
  router.patch('/offers/:id', requireSession, offerJson, offerBody, async (req, res) => {
    const id = offerId(req.params.id)
    if (!id) return fail(res, 400, 'INVALID_INPUT', 'Use a valid offer ID.')
    const fields = await parseSpecialOffer(req.body)
    if (!fields) return fail(res, 400, 'INVALID_INPUT', 'Check the offer details and upload a valid image or video.')
    const store = catalog.specialOffers()
    const previous = await store.get(id)
    if (!previous) return fail(res, 404, 'NOT_FOUND', 'Offer unavailable.')
    const hasImage = fields.imageData === undefined ? Boolean(previous.imageUrl) : fields.imageData !== null
    if (fields.published && !hasImage) return fail(res, 400, 'IMAGE_REQUIRED', 'Upload a cover image before publishing this offer.')
    if (sessionStillValid && !sessionStillValid(req)) return fail(res, 401, 'SIGN_IN_REQUIRED', 'Please sign in.')
    if (fields.published) {
      const retained = async (path: string | null) => {
        const id = path?.match(/^\/api\/v1\/admin\/offer-media\/([a-f0-9]{64})$/)?.[1]
        if (!id || catalog.cloudMedia(id)) return
        const media = await store.media(id, true)
        return media && { mime: media.mime, bytes: Buffer.from(media.bytes) }
      }
      const image = fields.imageData === undefined ? await retained(previous.imageUrl) : fields.imageData
      const video = fields.videoData === undefined ? await retained(previous.videoUrl) : fields.videoData
      if (!await storeUploads(res, image, video)) return
    }
    const offer = await store.update(id, fields, actor)
    if (!offer) return fail(res, 404, 'NOT_FOUND', 'Offer unavailable.')
    res.json({ data: offer })
  })
  router.delete('/offers/:id', requireSession, async (req, res) => {
    const id = offerId(req.params.id)
    if (!id) return fail(res, 400, 'INVALID_INPUT', 'Use a valid offer ID.')
    if (!await catalog.specialOffers().archive(id, actor)) return fail(res, 404, 'NOT_FOUND', 'Offer unavailable.')
    res.sendStatus(204)
  })
  router.post('/products', requireSession, productJson, productBody, async (req, res) => {
    const fields = await productFields(req.body)
    if (!fields) return fail(res, 400, 'INVALID_INPUT', 'Check the product fields. Upload a JPEG, PNG or WebP image up to 2 MB and an MP4 or WebM bestseller video up to 16 MB.')
    const slug = catalogSlug(fields.name)
    if (!fields.description || !(fields.image || fields.upload) || !slug) {
      return fail(res, 400, 'INVALID_INPUT', 'Provide a name, description, category, image and prices.')
    }
    if (sessionStillValid && !sessionStillValid(req)) return fail(res, 401, 'SIGN_IN_REQUIRED', 'Please sign in.')
    if (!await storeUploads(res, fields.upload, fields.videoUpload)) return
    const product = catalog.create(slug, fields, actor)
    if (!product) return fail(res, 409, 'PRODUCT_EXISTS', 'This name would reuse an existing product URL. Choose a different name.')
    res.status(201).json({ data: product })
  })
  router.patch('/products/:id', requireSession, productJson, productBody, async (req, res) => {
    const id = productId(req.params.id)
    if (!id) {
      return fail(res, 400, 'INVALID_INPUT', 'Use a valid product ID.')
    }
    const fields = await productFields(req.body)
    if (!fields) return fail(res, 400, 'INVALID_INPUT', 'Check the product fields. Upload a JPEG, PNG or WebP image up to 2 MB and an MP4 or WebM bestseller video up to 16 MB.')
    if (sessionStillValid && !sessionStillValid(req)) return fail(res, 401, 'SIGN_IN_REQUIRED', 'Please sign in.')
    if (!await storeUploads(res, fields.upload, fields.videoUpload)) return
    const product = catalog.update(id, fields, actor)
    if (!product) return fail(res, 404, 'NOT_FOUND', 'Product unavailable.')
    res.json({ data: product })
  })
  router.delete('/products/:id', requireSession, (req, res) => {
    const id = productId(req.params.id)
    if (!id) return fail(res, 400, 'INVALID_INPUT', 'Use a valid product ID.')
    if (!catalog.archive(id, actor)) return fail(res, 404, 'NOT_FOUND', 'Product unavailable.')
    res.sendStatus(204)
  })
  router.use(handleBodyError)
  return router
}
