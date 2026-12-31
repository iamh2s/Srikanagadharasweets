
import express, {
  type ErrorRequestHandler,
  type Request,
  type Response,
} from 'express'

import helmet from 'helmet'
import { sendMedia } from './mediaResponse.js'
import { staticSite } from './staticSite.js'
import { logRequest } from './security/requestLog.js'
import { diagnosticErrorCode, logAuthSessionFailure } from './security/authDiagnostics.js'
import { isDependencyUnavailable } from './infrastructure/dependencyUnavailable.js'
import { rateLimit, type Store } from 'express-rate-limit'
import type { LimitStores } from './security/writeLimits.js'
import { randomUUID } from 'node:crypto'

import { adminSessions } from './adminSession.js'
import { categories } from '../shared/catalog.js'
import { catalogDatabase, imageIdPattern } from './catalogDatabase.js'
import { deliveryLookupRoutes, deliveryRoutes, type ZoneSource } from './delivery.js'
import { guestCartRoutes } from './guestCart.js'
import { razorpayTestPayments } from './razorpayTest.js'
import type { postgresAdminRoutes } from './infrastructure/postgresAdmin.js'
import { publicAnnouncements, type AnnouncementSource } from './infrastructure/announcements.js'
import type { postgresEnquiries } from './infrastructure/postgresEnquiries.js'
import type { formWhatsAppCodes } from './infrastructure/whatsappVerify.js'
import type { postgresCatalog } from './infrastructure/postgresCatalog.js'
import type { originLock } from './security/originLock.js'
import { inquiryRoutes } from './inquiries.js'
import { locationRoutes } from './locations.js'
import { catalogSlug as slug } from '../shared/catalogSlug.js'
import { optimizedCloudinaryImage } from '../shared/cloudinaryMedia.js'

// ======================================================
// CATEGORY CONFIGURATION
// ======================================================

const categoryList = categories.map((category) => ({
  ...category,
  slug: slug(category.name),
}))

const categorySlugs = new Set(
  categoryList.map((category) => category.slug),
)

// ======================================================
// ERROR RESPONSE
// ======================================================

// The public lists the home page reads (products, categories, offers): browsers may reuse them for a minute, and Vercel's
// CDN may serve its last copy while it refreshes or while Render sleeps. These handlers never read or set the session.
// Set only once the data is ready; until then the handler's no-store stands, so errors are never cached.
const publicList = {
  'Cache-Control': 'public, max-age=60',
  'CDN-Cache-Control': 'public, max-age=60, stale-while-revalidate=86400, stale-if-error=86400',
}

function respondError(
  res: Response,
  status: number,
  code: string,
  message: string,
) {
  res.status(status).json({
    error: {
      code,
      message,
    },
    requestId: res.locals.requestId,
  })
}

// ======================================================
// QUERY VALIDATION
// ======================================================

function validQuery(
  req: Request,
  allowed: string[],
) {
  return Object.entries(req.query).every(
    ([key, value]) =>
      allowed.includes(key) &&
      typeof value === 'string',
  )
}

// ======================================================
// EXPRESS APPLICATION
// ======================================================

export function createApp(
  requestsPerMinute = 240,

  catalog = catalogDatabase(),

  testDelivery =
    process.env.NODE_ENV === 'development' &&
    process.env.HOST === '127.0.0.1' &&
    process.env.COMMERCE_TEST_DATA === '1',

  paymentRequest = fetch,

  foundationReadiness?: () => Promise<boolean>,

  identityRouter?: express.Router,

  publicCatalog?: ReturnType<typeof postgresCatalog>,

  orderRouter?: express.Router,

  postgresPayments?: express.Router,

  localAdmin?: {
    routes: express.Router
    inbox: ReturnType<typeof catalog.inquiries>
  },

  enableLegacyAdmin = false,
  customerOnly?: express.RequestHandler,
  rateLimits?: { store?: Store; trustedProxies?: string[]; originLock?: ReturnType<typeof originLock> },
  orderCheckoutEnabled = true,
  inquiryProtection?: { captcha?: Parameters<typeof inquiryRoutes>[2]; stores?: LimitStores },
  persistentManagement?: { admin: ReturnType<typeof postgresAdminRoutes>; enquiries: ReturnType<typeof postgresEnquiries>; origin: string,
    whatsappCodes?: ReturnType<typeof formWhatsAppCodes>; gift?: express.Router; receipt?: express.Router; customerUid?: Parameters<typeof inquiryRoutes>[6] },
  announcements?: AnnouncementSource,
  // The real checkout's delivery zones (index.ts passes them whenever it has a database, as orders need one too).
  deliveryZones?: ZoneSource,
  // True until the erasure ledger sync ends (docs/customer-data-deletion-spec.md §9): /api and /health/ready answer 503.
  starting?: () => boolean,
  // Public, cacheable for a minute: whether the storefront may take orders, and whether the shop is closing (§3.2).
  checkoutStatus?: { open: boolean, closing: boolean },
  whatsappVerify?: express.RequestHandler,
) {
  const app = express()

  // ====================================================
  // SECURITY CONFIGURATION
  // ====================================================

  app.disable('x-powered-by')
  app.set('trust proxy', rateLimits?.trustedProxies ?? false)

  app.set('query parser', 'simple')
  if (rateLimits?.originLock) app.use(rateLimits.originLock.read)
  app.use((req, _res, next) => {
    // The lock header never reaches handlers, logs or responses, even with the lock off.
    delete req.headers['x-sks-origin-lock']
    // Express uses X-Forwarded-For from explicitly trusted hops only.
    delete req.headers.forwarded
    const trust = app.get('trust proxy fn') as (address: string, hop: number) => boolean
    if (!req.socket.remoteAddress || !trust(req.socket.remoteAddress, 0)) {
      delete req.headers['x-forwarded-for']
      delete req.headers['x-forwarded-host']
      delete req.headers['x-forwarded-proto']
    }
    next()
  })

  app.use(
    helmet({
      strictTransportSecurity:
        process.env.NODE_ENV === 'production'
          ? undefined
          : false,
    }),
  )

  // ====================================================
  // REQUEST IDENTIFICATION
  // ====================================================

  app.use((req, res, next) => {
    res.locals.requestId = randomUUID()
    if (process.env.NODE_ENV === 'production') logRequest(req, res)

    res.set(
      'X-Request-Id',
      res.locals.requestId,
    )

    res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), usb=()')

    next()
  })

  // Requests the lock refuses stop here, before the busy cap, rate limits and routes.
  if (rateLimits?.originLock) app.use(rateLimits.originLock.enforce(respondError))

  // ====================================================
  // API RATE LIMITING
  // ====================================================

  if (starting) {
    app.use('/api', (_req, res, next) => starting()
      ? respondError(res.set('Retry-After', '5'), 503, 'STARTING', 'The store is starting. Please try again shortly.') : next())
  }

  // Bound concurrent API work before contacting rate-limit storage or reading bodies.
  let activeRequests = 0
  app.use('/api', (_req, res, next) => {
    if (activeRequests >= 64) {
      res.set('Retry-After', '2')
      return respondError(res, 503, 'API_BUSY', 'The store is busy. Please try again shortly.')
    }
    activeRequests++
    res.once('close', () => { activeRequests-- })
    next()
  })

  app.use(
    '/api',
    rateLimit({
      windowMs: 60_000,
      store: rateLimits?.store,
      passOnStoreError: false,

      limit: requestsPerMinute,

      standardHeaders: 'draft-8',

      legacyHeaders: false,

      handler: (_req, res) =>
        respondError(
          res,
          429,
          'RATE_LIMITED',
          'Please try again later.',
        ),
    }),
  )

  // ====================================================
  // HEALTH CHECKS
  // ====================================================

  app.get('/health/live', (_req, res) => {
    res
      .set('Cache-Control', 'no-store')
      .json({
        status: 'ok',
      })
  })

  app.get('/health/ready', async (_req, res) => {
    const ready = !starting?.() && (
      !foundationReadiness ||
      await foundationReadiness().catch(() => false))

    res
      .status(ready ? 200 : 503)
      .set('Cache-Control', 'no-store')
      .json({
        status: ready
          ? 'ready'
          : 'unavailable',
      })
  })

  // ====================================================
  // LOCATION ROUTES
  // ====================================================

  app.use(
    '/api/v1/locations',
    locationRoutes(),
  )

  // ====================================================
  // LOCAL PAYMENT STORE
  // ====================================================

  const paymentStore =
    testDelivery && (!foundationReadiness || localAdmin)
      ? catalog.testPayments()
      : undefined

  // ====================================================
  // LEGACY ADMIN AND INQUIRIES
  // ====================================================

  if (!foundationReadiness) {
    const inbox = catalog.inquiries()

    if (enableLegacyAdmin) {
      app.use(
        '/api/v1/admin',
        adminSessions(
          catalog,
          paymentStore,
          inbox,
        ),
      )
    }

    app.use(
      '/api/v1/inquiries',
      inquiryRoutes(inbox, respondError, inquiryProtection?.captcha, inquiryProtection?.stores),
    )
  }

  // ====================================================
  // FIREBASE LOCAL ADMIN
  // ====================================================

  if (persistentManagement) {
    app.use('/api/v1/admin', persistentManagement.admin)
    if (persistentManagement.gift) app.use('/api/v1/gift', persistentManagement.gift)
    if (persistentManagement.receipt) app.use('/api/v1/receipt', persistentManagement.receipt)
    app.use('/api/v1/inquiries', inquiryRoutes(
      persistentManagement.enquiries, respondError, inquiryProtection?.captcha, inquiryProtection?.stores, persistentManagement.origin,
      persistentManagement.whatsappCodes, persistentManagement.customerUid,
    ))
  }
  if (localAdmin) {
    app.use(
      '/api/v1/admin',
      localAdmin.routes,
    )

    app.use(
      '/api/v1/inquiries',
      inquiryRoutes(
        localAdmin.inbox,
        respondError,
        inquiryProtection?.captcha,
        inquiryProtection?.stores,
      ),
    )
  }

  // ====================================================
  // FIREBASE AUTHENTICATION
  // ====================================================

  if (identityRouter) {
    app.use(
      '/api/v1/auth',
      identityRouter,
    )
  }

  // ====================================================
  // CUSTOMER ORDER ROUTES
  // ====================================================

  if (checkoutStatus) {
    app.get('/api/v1/checkout/status', (_req, res) => {
      res.set('Cache-Control', 'public, max-age=60').json({ data: checkoutStatus })
    })
  }

  // The checkout WhatsApp number check (21 Dec): signed-in customers only, inside the router.
  if (whatsappVerify) app.use('/api/v1/whatsapp/verify', whatsappVerify)

  if (orderRouter) {
    app.use(
      '/api/v1/orders',
      orderRouter,
    )
  }

  // ====================================================
  // LOCAL DELIVERY LOOKUP — PINCODE 404 FIX
  // ====================================================

  if (orderRouter && orderCheckoutEnabled && deliveryZones) {
    app.use(
      '/api/v1',
      deliveryLookupRoutes(
        deliveryZones,
        respondError,
        validQuery,
      ),
    )
  }

  // ====================================================
  // POSTGRESQL PAYMENT ROUTES
  // ====================================================

  if (postgresPayments) {
    app.use(
      '/api/v1',
      postgresPayments,
    )
  }

  // ====================================================
  // LEGACY RAZORPAY TEST PAYMENT ROUTES
  // ====================================================

  if (paymentStore) {
    app.post('/api/v1/payments/attempts', customerOnly ?? ((_req, res) =>
      respondError(res, 401, 'SIGN_IN_REQUIRED', 'Sign in as a customer before paying.')))
    const payments = razorpayTestPayments(
      paymentStore,
      respondError,
      paymentRequest,
    )

    app.use(
      '/api/v1',
      deliveryRoutes(
        catalog,
        respondError,
        validQuery,
        payments.begin,
      ),
    )

    app.use(
      '/api/v1',
      payments.router,
    )

    app.use(
      '/api/v1/cart',
      guestCartRoutes(
        catalog,
        respondError,
      ),
    )
  }

  // ====================================================
  // PRODUCT CATEGORIES
  // ====================================================

  app.get('/api/v1/categories', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    if (!validQuery(req, [])) {
      return respondError(
        res,
        400,
        'INVALID_QUERY',
        'Unexpected query parameters.',
      )
    }

    const data = publicCatalog
      ? await publicCatalog.categories()
      : categoryList

    res.set(publicList).json({ data })
  })

  // ====================================================
  // PRODUCT LISTING
  // ====================================================

  app.get('/api/v1/products', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    if (
      !validQuery(req, [
        'q',
        'category',
        'limit',
        'cursor',
      ])
    ) {
      return respondError(
        res,
        400,
        'INVALID_QUERY',
        'Unknown or repeated query parameter.',
      )
    }

    const {
      q = '',
      category,
      limit = '20',
      cursor,
    } = req.query as Record<
      string,
      string | undefined
    >

    if (
      q.length > 100 ||
      (
        category !== undefined &&
        (
          category.length > 120 ||
          !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(category)
        )
      )
    ) {
      return respondError(
        res,
        400,
        'INVALID_QUERY',
        'Use a known category and a search term of up to 100 characters.',
      )
    }

    if (
      !/^[1-9]\d?$/.test(limit) ||
      Number(limit) > 50
    ) {
      return respondError(
        res,
        400,
        'INVALID_QUERY',
        'Limit must be an integer between 1 and 50.',
      )
    }

    if (
      cursor !== undefined &&
      (
        !/^[1-9]\d{0,15}$/.test(cursor) ||
        !Number.isSafeInteger(Number(cursor))
      )
    ) {
      return respondError(
        res,
        400,
        'INVALID_QUERY',
        'Invalid product cursor.',
      )
    }

    const query = q.trim().toLowerCase()

    const knownCategory =
      category === undefined ||
      (
        publicCatalog
          ? (await publicCatalog.categories()).some(
              item => item.slug === category,
            )
          : categorySlugs.has(category)
      )

    if (!knownCategory) {
      return respondError(
        res,
        400,
        'INVALID_QUERY',
        'Use a known category.',
      )
    }

    // PostgreSQL product catalogue

    if (publicCatalog) {
      const page = await publicCatalog.page(
        query,
        category,
        Number(cursor ?? 0),
        Number(limit),
      )

      return res.set(publicList).json(page)
    }

    // Bundled / local product catalogue

    const results = catalog.list().filter(
      (item) =>
        item.id > Number(cursor ?? 0) &&
        (
          !category ||
          item.categorySlug === category
        ) &&
        `${item.name} ${item.description} ${item.category}`
          .toLowerCase()
          .includes(query),
    )

    const data = results.slice(
      0,
      Number(limit),
    )

    res.set(publicList).json({
      data,

      nextCursor:
        results.length > data.length
          ? String(data[data.length - 1].id)
          : null,
    })
  })

  // ====================================================
  // INDIVIDUAL PRODUCT DETAILS
  // ====================================================

  app.get('/api/v1/products/:slug', async (req, res) => {
    if (!validQuery(req, [])) {
      return respondError(
        res,
        400,
        'INVALID_QUERY',
        'Unexpected query parameters.',
      )
    }

    const product = publicCatalog
      ? await publicCatalog.product(req.params.slug)
      : catalog.list().find(
          (item) => item.slug === req.params.slug,
        )

    if (!product) {
      return respondError(
        res,
        404,
        'NOT_FOUND',
        'Product unavailable.',
      )
    }

    res.set('Cache-Control', 'no-store').json({
      data: product,
    })
  })

  // The bar above the storefront nav: the saved messages, or the shared defaults without a database.
  app.get('/api/v1/announcements', publicAnnouncements(announcements))

  // ====================================================
  // SPECIAL AND COMBO OFFERS
  // ====================================================

  app.get('/api/v1/special-offers', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    if (!validQuery(req, [])) {
      return respondError(res, 400, 'INVALID_QUERY', 'Unexpected query parameters.')
    }
    const data = await catalog.specialOffers().list()
    res.set(publicList).json({ data })
  })

  app.get('/api/v1/special-offers/:id', async (req, res) => {
    if (!validQuery(req, []) || !/^[1-9]\d*$/.test(req.params.id)) {
      return respondError(res, 400, 'INVALID_QUERY', 'Use a valid offer reference.')
    }
    const id = Number(req.params.id)
    const offer = Number.isSafeInteger(id) && id <= 2_147_483_647 ? await catalog.specialOffers().get(id) : undefined
    if (!offer?.published) return respondError(res, 404, 'NOT_FOUND', 'Offer unavailable.')
    res.set('Cache-Control', 'no-store').json({ data: offer })
  })

  app.get('/api/v1/special-offer-media/:id', async (req, res) => {
    const store = catalog.specialOffers()
    const cloudUrl = await store.publishedCloudUrl?.(req.params.id)
    if (cloudUrl) return res.set('Cache-Control', 'no-store').redirect(302, optimizedCloudinaryImage(cloudUrl, 1200))
    const url = imageIdPattern.test(req.params.id) && catalog.cloudMedia(req.params.id)
    if (url) {
      if (!await store.hasPublishedMedia(req.params.id)) return respondError(res, 404, 'NOT_FOUND', 'Offer media unavailable.')
      return res.set('Cache-Control', 'no-store').redirect(302, optimizedCloudinaryImage(url, 1200))
    }
    const media = await store.media(req.params.id)
    if (!media) return respondError(res, 404, 'NOT_FOUND', 'Offer media unavailable.')
    return sendMedia(req, res, media, 'public, no-cache')
  })

  // ====================================================
  // PRODUCT IMAGES
  // ====================================================

  app.get('/api/v1/catalog-images/:id', (req, res) => {
    const url = imageIdPattern.test(req.params.id) && catalog.cloudMedia(req.params.id)
    if (url && catalog.hasProductMedia(req.params.id, 'image')) return res.redirect(302, url)
    const image = imageIdPattern.test(req.params.id)
      ? catalog.image(req.params.id)
      : undefined

    if (!image) {
      return respondError(
        res,
        404,
        'NOT_FOUND',
        'Image unavailable.',
      )
    }

    res.set(
      'Cache-Control',
      'public, max-age=31536000, immutable',
    )

    res
      .type(image.mime)
      .send(Buffer.from(image.bytes))
  })

  app.get('/api/v1/catalog-videos/:id', (req, res) => {
    const url = imageIdPattern.test(req.params.id) && catalog.cloudMedia(req.params.id)
    if (url && catalog.hasProductMedia(req.params.id, 'video')) return res.redirect(302, url)
    const video = imageIdPattern.test(req.params.id)
      ? catalog.video(req.params.id)
      : undefined
    if (!video) return respondError(res, 404, 'NOT_FOUND', 'Product video unavailable.')

    return sendMedia(req, res, video, 'public, max-age=31536000, immutable')
  })

  if (process.env.STOREFRONT_DIST) app.use(staticSite(process.env.STOREFRONT_DIST, publicCatalog))

  // ====================================================
  // 404 FALLBACK
  // ====================================================

  app.use((_req, res) =>
    respondError(
      res,
      404,
      'NOT_FOUND',
      'Resource unavailable.',
    ),
  )

  // ====================================================
  // GLOBAL ERROR HANDLER
  // ====================================================

  const handleError: ErrorRequestHandler = (
    error,
    _req,
    res,
    next,
  ) => {
    const dependencyUnavailable = isDependencyUnavailable(error)
    const stage = res.locals.authSessionStage
    if (stage) {
      logAuthSessionFailure(res.locals.requestId, stage, dependencyUnavailable ? 503 : 500, error)
    } else if (!(error instanceof URIError)) {
      console.warn(JSON.stringify({
        event: dependencyUnavailable ? 'request_dependency_unavailable' : 'request_failed',
        requestId: res.locals.requestId,
        code: diagnosticErrorCode(error),
      }))
    }
    if (res.headersSent) return next(new Error('Response failed after headers were sent.'))
    if (dependencyUnavailable) {
      res.set('Retry-After', '3').set('Cache-Control', 'no-store')
      respondError(res, 503, 'DEPENDENCY_UNAVAILABLE', 'The service is temporarily unavailable. Please try again.')
      return
    }

    if (error instanceof URIError) {
      respondError(
        res,
        400,
        'INVALID_PATH',
        'Invalid URL encoding.',
      )

      return
    }

    respondError(
      res,
      500,
      'INTERNAL_ERROR',
      'Request could not be completed.',
    )
  }

  app.use(handleError)

  return app
}
