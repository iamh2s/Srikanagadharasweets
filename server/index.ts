
import { redisRateLimitStore } from './infrastructure/redisRateLimitStore.js'
import { isIP } from 'node:net'
import { createApp } from './app.js'
import { adminManagement } from './adminSession.js'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { catalogDatabase } from './catalogDatabase.js'
import { paymentModeOf, readEnvironment } from './config/environment.js'
import { createFoundation } from './infrastructure/foundation.js'
import { foundationSpecialOfferStore } from './infrastructure/foundationSpecialOffers.js'
import { getAuth } from 'firebase-admin/auth'
import { firebaseAdminApp, firebaseGoogleDirectory, firebaseIdentity } from './infrastructure/firebaseIdentity.js'
import { customerErasureRoutes, erasureStartup, erasureSweep } from './infrastructure/customerErasure.js'
import { identityRoutes } from './security/identity.js'
import { turnstile } from './security/turnstile.js'
import { postgresAdminRoutes } from './infrastructure/postgresAdmin.js'
import { postgresEnquiries } from './infrastructure/postgresEnquiries.js'
import { announcementStore } from './infrastructure/announcements.js'
import { giftRoutes, receiptRoutes } from './infrastructure/couponStore.js'
import { deliveryZoneStore } from './infrastructure/deliveryZoneStore.js'
import { postgresCatalog } from './infrastructure/postgresCatalog.js'
import { customerOrderRoutes } from './infrastructure/customerOrders.js'
import { commercePaymentRoutes } from './infrastructure/commercePayments.js'
import { startReferenceNotifications } from './referenceNotifications.js'
import { originLock } from './security/originLock.js'
import { customerEmailSender, readCustomerMail } from './infrastructure/customerEmail.js'
import { enquiryEmailSender, receiptSender } from './infrastructure/enquiryEmail.js'
import { messageRound, orderEmailSender, readOrderEmail } from './infrastructure/orderEmail.js'
import { readQuoteMessages, readWhatsAppConfig, startWhatsAppLoop, whatsAppSender } from './infrastructure/whatsapp.js'
import { codesToday, formWhatsAppCodes, readVerifyLimits, verifiedWhatsApp, whatsappVerifyRoutes } from './infrastructure/whatsappVerify.js'

// ======================================================
// ENVIRONMENT CONFIGURATION
// ======================================================

const env = readEnvironment()

const isProduction = env.NODE_ENV === 'production'
const isFoundation = env.APP_MODE === 'foundation'

const isLocalDevelopment =
  env.NODE_ENV === 'development' &&
  env.HOST === '127.0.0.1'

const enableTestDelivery =
  isLocalDevelopment &&
  process.env.COMMERCE_TEST_DATA === '1'

const enableTestOrders =
  isLocalDevelopment &&
  env.ORDER_TEST_DATA === '1'

const enableTestPayments =
  isLocalDevelopment &&
  env.PAYMENT_TEST_DATA === '1'

const enableLocalAdmin =
  env.LOCAL_FIREBASE_ADMIN === '1'

// CHECKOUT_MODE (payments-golive-spec §3): staging, live and closing run Razorpay on the VPS; off leaves only the
// loopback flags. closing takes no new orders, quotes or attempts, while payments in flight still settle.
const checkoutOn = env.CHECKOUT_MODE !== 'off'
const closing = env.CHECKOUT_MODE === 'closing'
const paymentMode = enableTestPayments ? 'test' : paymentModeOf(env)
if (checkoutOn) console.log('checkout mode=' + env.CHECKOUT_MODE)

// ======================================================
// POSTGRESQL AND REDIS
// ======================================================

const foundation = isFoundation
  ? createFoundation(
      env.DATABASE_URL!,
      env.REDIS_URL!,
      env.POSTGRES_ADMIN_ENABLED === '1',
    )
  : undefined

// ======================================================
// CATALOG DATABASE
// ======================================================

const databasePath = resolve(
  process.env.CATALOG_DB_PATH ||
    'server/data/catalog.sqlite',
)

const useLocalStore =
  !foundation || enableLocalAdmin

if (useLocalStore) {
  mkdirSync(dirname(databasePath), {
    recursive: true,
  })
}

const catalog = catalogDatabase(
  useLocalStore ? databasePath : ':memory:',
  foundation ? foundationSpecialOfferStore(foundation.prisma) : undefined,
)

// ======================================================
// APPLICATION READINESS
// ======================================================

let stopping = false

const ready = foundation
  ? () =>
      stopping
        ? Promise.resolve(false)
        : foundation.readiness()
  : undefined

// ======================================================
// WHATSAPP ORDER CONFIRMATION (off unless fully configured)
// ======================================================

const whatsapp = foundation ? readWhatsAppConfig() : undefined
// R16's quote-order messages and shop alert (docs/delivery-quotes-spec.md §7) ride on the same switch and credentials.
const quoteMessages = whatsapp ? readQuoteMessages() : undefined
const otpTemplate = /^[a-z0-9_]{1,512}$/.test(process.env.WHATSAPP_OTP_TEMPLATE ?? '') ? process.env.WHATSAPP_OTP_TEMPLATE! : 'sks_otp_for_whatsapp_confirmation'
// The shop's own email for each paid order: off without RESEND_API_KEY, independent of WhatsApp.
const orderMail = foundation ? readOrderEmail() : undefined
// The customers' order emails: on with the same key, while the checkout says which shop this is.
const customerMail = readCustomerMail(orderMail)
// Started after the erasure ledger sync (below), like every background loop.
let stopWhatsApp: ReturnType<typeof startWhatsAppLoop> | undefined

// ======================================================
// FIREBASE AUTHENTICATION
// ======================================================

// One shared store per limiter prefix (Redis in production; in memory elsewhere).
const rateLimitStore = (prefix: string) => isProduction && foundation
  ? redisRateLimitStore(foundation.redis, prefix)
  : undefined

const captcha = env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY && env.AUTH_ORIGIN
  ? turnstile(env.TURNSTILE_SITE_KEY, env.TURNSTILE_SECRET_KEY, new URL(env.AUTH_ORIGIN).hostname)
  : undefined

const googleDirectory = env.FIREBASE_PROJECT_ID ? firebaseGoogleDirectory(env.FIREBASE_PROJECT_ID) : undefined

const identity =
  foundation &&
  env.FIREBASE_PROJECT_ID &&
  env.SUPER_ADMIN_UID &&
  env.AUTH_ORIGIN
    ? identityRoutes(
        firebaseIdentity(
          foundation.prisma,
          foundation.redis,
          env.FIREBASE_PROJECT_ID,
          googleDirectory,
          env.POSTGRES_ADMIN_ENABLED === '1',
        ),
        {
          authOrigin: env.AUTH_ORIGIN,
          captcha,
          secure: isProduction,
          whatsappOrderMessages: Boolean(whatsapp),
          limitStores: rateLimitStore,
        },
        (event, requestId, reason) => console.info(JSON.stringify({ event, requestId, reason })),
      )
    : undefined

// ======================================================
// PUBLIC PRODUCT CATALOG
// ======================================================

const publicCatalog =
  foundation &&
  env.CATALOG_SOURCE === 'postgres'
    ? postgresCatalog(foundation.prisma)
    : undefined

// ======================================================
// CUSTOMER ORDERS
// ======================================================

const orders =
  foundation &&
  identity
    ? customerOrderRoutes(
        foundation.prisma,
        identity.customerOnly,
        Date.now,
        enableTestOrders || checkoutOn,
        enableLocalAdmin ? catalog.testPayments().customerHistory : undefined,
        Boolean(whatsapp),
        Boolean(quoteMessages?.shopAlert),
        rateLimitStore('sks:rate:coupons:'),
        closing,
        whatsapp ? verifiedWhatsApp(foundation.redis) : undefined, // on: only a checked number can order
      )
    : undefined

// ======================================================
// RAZORPAY TEST PAYMENTS
// ======================================================

const payments =
  foundation &&
  identity &&
  (enableTestPayments || checkoutOn)
    ? commercePaymentRoutes(
        foundation.prisma,
        identity.customerOnly,
        {
          keyId: env.RAZORPAY_KEY_ID!,
          keySecret: env.RAZORPAY_KEY_SECRET!,
          webhookSecret:
            env.RAZORPAY_WEBHOOK_SECRET,
          mode: paymentMode,
        },
        fetch,
        Date.now,
        identity.adminOnly,
        closing,
        Boolean(customerMail),
      )
    : undefined

// The delivery-quote sweep runs every 5 minutes, only where the quote routes mount (docs/delivery-quotes-spec.md §4, §13).
let stopQuoteSweep: ReturnType<typeof startWhatsAppLoop> | undefined
let stopErasureSweep: ReturnType<typeof startWhatsAppLoop> | undefined
const firebaseAccounts = env.FIREBASE_PROJECT_ID ? getAuth(firebaseAdminApp(env.FIREBASE_PROJECT_ID)) : undefined

// docs/customer-data-deletion-spec.md §9: the API serves nothing (503) and no loop starts until the erasure ledger and
// the database are in sync, so a restored database never messages or shows an erased person.
const startup = foundation
  ? erasureStartup(foundation.prisma, foundation.redis, () => {
    if (stopping) return
    if (whatsapp || orderMail) {
      const sender = whatsapp && whatsAppSender(foundation.prisma, whatsapp, fetch, quoteMessages)
      const email = orderMail && orderEmailSender(foundation.prisma, orderMail)
      const customers = customerMail && customerEmailSender(foundation.prisma, customerMail, fetch, payments?.stillFailed)
      const enquiries = orderMail && enquiryEmailSender(foundation.prisma, orderMail)
      const receipts = customerMail && receiptSender(foundation.prisma, customerMail)
      stopWhatsApp = startWhatsAppLoop(() => messageRound(sender, email, customers, enquiries, receipts))
    }
    if (payments) {
      stopQuoteSweep = startWhatsAppLoop(async () => {
        const counts = await payments.sweep()
        if (Object.values(counts).some(Boolean)) console.log(JSON.stringify({ event: 'delivery_quote_sweep', ...counts }))
      }, 5 * 60_000, 'delivery_quote_sweep_unavailable')
    }
    if (firebaseAccounts) {
      stopErasureSweep = startWhatsAppLoop(() => erasureSweep(foundation.prisma, foundation.redis, firebaseAccounts), 15 * 60_000,
        'customer_erasure_sweep_unavailable')
    }
  })
  : undefined

// ======================================================
// ADMIN MANAGEMENT
// ======================================================

const inbox =
  identity && enableLocalAdmin
    ? catalog.inquiries()
    : undefined

const localAdmin =
  identity && inbox
    ? {
        inbox,

        routes: adminManagement(
          catalog,
          'Super Admin',
          identity.adminOnly,
          catalog.testPayments(),
          inbox,
        ),
      }
    : undefined

// ======================================================
// CREATE EXPRESS APPLICATION
// ======================================================

// Trust only controlled proxies that normalize forwarding headers.
const trustedProxies = (process.env.TRUSTED_PROXY_IPS ?? '').split(',').map(value => value.trim()).filter(Boolean)
if (trustedProxies.some(address => !isIP(address))) throw new Error('TRUSTED_PROXY_IPS requires explicit IP addresses.')
// Production always names its edge (environment.ts); outside production the storefront edge is the default.
const lockEdge = env.ORIGIN_LOCK_EDGE ?? 'vercel'
const lock = env.ORIGIN_LOCK_SECRET
  ? originLock({ secret: env.ORIGIN_LOCK_SECRET, reportOnly: env.ORIGIN_LOCK_REPORT_ONLY === '1', edge: lockEdge })
  : undefined
if (lock) setInterval(lock.flush, 15 * 60_000).unref()

const persistentManagement = foundation && identity && env.POSTGRES_ADMIN_ENABLED === '1' && env.AUTH_ORIGIN
  ? { admin: postgresAdminRoutes(foundation.prisma, catalog.specialOffers(), identity.adminOnly, undefined, googleDirectory, {
        catalogSource: env.CATALOG_SOURCE, checkoutMode: enableTestPayments || env.CHECKOUT_MODE === 'staging' ? 'razorpay_test'
          : env.CHECKOUT_MODE === 'live' ? 'razorpay_live' : closing ? 'closing' : 'disabled',
      }, firebaseAccounts && customerErasureRoutes(foundation.prisma, foundation.redis, firebaseAccounts, identity.adminOnly, rateLimitStore), Date.now,
        Boolean(whatsapp && quoteMessages), whatsapp && codesToday(foundation.redis, readVerifyLimits().perDay), Boolean(customerMail), payments?.askCharges, payments?.stillFailed, customerMail),
      enquiries: postgresEnquiries(foundation.prisma, Boolean(whatsapp && quoteMessages), Boolean(customerMail)), origin: env.AUTH_ORIGIN, customerUid: identity.customerUid,
      gift: giftRoutes(foundation.prisma, rateLimitStore), receipt: googleDirectory && receiptRoutes(foundation.prisma, identity.customerOnly, googleDirectory, rateLimitStore),
      ...(whatsapp && quoteMessages && { whatsappCodes: formWhatsAppCodes(foundation.redis, whatsapp, otpTemplate, readVerifyLimits(), fetch, identity.customerUid) }) }
  : undefined

const app = createApp(
  undefined,
  catalog,
  enableTestDelivery,
  undefined,
  ready,
  identity?.router,
  publicCatalog,
  orders,
  payments,
  localAdmin,
  false,
  identity?.customerOnly,
  { store: rateLimitStore('sks:rate:api:'), trustedProxies, originLock: lock },
  enableTestOrders || checkoutOn,
  { captcha, stores: rateLimitStore },
  persistentManagement,
  foundation ? announcementStore(foundation.prisma) : undefined,
  foundation ? deliveryZoneStore(foundation.prisma).find : undefined,
  startup?.starting,
  { open: enableTestOrders || env.CHECKOUT_MODE === 'staging' || env.CHECKOUT_MODE === 'live', closing },
  foundation && identity && whatsapp ? whatsappVerifyRoutes(foundation.redis, identity.customerOnly, whatsapp,
    otpTemplate, rateLimitStore,
    readVerifyLimits(), fetch, captcha) : undefined,
)

// ======================================================
// START HTTP SERVER
// ======================================================

const server = app.listen(
  env.PORT,
  env.HOST,
  () => {
    console.log(
      JSON.stringify({
        event: 'api_listening',
        mode: env.APP_MODE,
        port: env.PORT,
      }),
    )

    console.log('\n========================================')
    console.log(' SRI KANAGADHARA SWEETS — API SERVER')
    console.log('========================================')

    console.log(
      `API: http://${env.HOST}:${env.PORT}`,
    )

    console.log(`Mode: ${env.APP_MODE}`)
    console.log(`Environment: ${env.NODE_ENV}`)

    console.log(
      `PostgreSQL / Redis: ${
        foundation ? 'Configured' : 'Disabled'
      }`,
    )

    console.log(
      `Firebase Auth: ${
        identity ? 'Enabled' : 'Disabled'
      }`,
    )

    console.log(
      `Test Delivery Flag: ${
        enableTestDelivery ? 'Enabled' : 'Disabled'
      }`,
    )

    console.log(
      `Customer Orders: ${
        orders ? 'Enabled' : 'Disabled'
      }`,
    )

    console.log(
      `Delivery Routes: ${
        (orders && enableTestOrders) || (enableTestDelivery && (!foundation || localAdmin))
          ? 'Expected enabled'
          : 'Disabled'
      }`,
    )

    console.log(
      `Razorpay Test Payments: ${
        payments ? 'PostgreSQL test checkout' : enableTestDelivery && (!foundation || localAdmin) ? 'Local test checkout (see /api/v1/payments/test/status)' : 'Disabled'
      }`,
    )

    console.log(
      `Local Admin: ${
        localAdmin ? 'Enabled' : 'Disabled'
      }`,
    )

    console.log('========================================\n')
    // Never log the secret.
    console.log(lock ? 'origin_lock ' + (env.ORIGIN_LOCK_REPORT_ONLY ? 'report_only' : 'enabled') + ' edge=' + lockEdge : 'origin_lock disabled: no secret')

    if (
      isFoundation &&
      enableTestDelivery &&
      !(orders && enableTestOrders) && !localAdmin
    ) {
      console.warn(
        '[DELIVERY] Order router is disabled. ' +
        'Check ORDER_TEST_DATA and Firebase identity.',
      )
    }
  },
)

server.on('error', (error) => {
  const code = (error as NodeJS.ErrnoException).code
  console.error(JSON.stringify({ event: 'api_listener_error', code }))
  process.exitCode = 1
  void shutdown('SERVER_ERROR')
})

// ======================================================
// REFERENCE NOTIFICATIONS
// ======================================================

const stopNotifications =
  !foundation &&
  process.env.REFERENCE_NOTIFICATIONS === '1'
    ? startReferenceNotifications(
        catalog.referenceNotifications(),
      )
    : undefined

// ======================================================
// GRACEFUL SHUTDOWN
// ======================================================

async function shutdown(signal: string) {
  if (stopping) return

  stopping = true
  // A restart or sleep would otherwise drop the counts gathered since the last report.
  lock?.flush()

  console.log(`\n[API] Shutdown requested: ${signal}`)

  const deadline = setTimeout(
    () => {
      console.error('[API] Shutdown timed out.')
      process.exit(1)
    },
    stopNotifications ? 60_000 : 10_000,
  )

  deadline.unref()

  try {
    if (server.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error)
          else resolve()
        })
      })
    }
  } catch {
    process.exitCode = 1
  }

  try {
    await stopNotifications?.()
    await stopWhatsApp?.()
    await stopQuoteSweep?.()
    await stopErasureSweep?.()
  } catch {
    process.exitCode = 1
  }

  try {
    catalog.close()
  } catch {
    process.exitCode = 1
  }

  try {
    await foundation?.close()
  } catch {
    process.exitCode = 1
  } finally {
    clearTimeout(deadline)
  }

  console.log('[API] Shutdown completed.')
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void shutdown(signal)
  })
}
