import { z } from 'zod'

function isExactOrigin(value: string) {
  try { return new URL(value).origin === value } catch { return false }
}

// The plan's staging hosts are <shop-label>-staging.<zone>; the label decides which Razorpay key a shop may hold.
function isStagingHost(origin: string) {
  try { return new URL(origin).hostname.split('.')[0].endsWith('-staging') } catch { return false }
}

// The Razorpay mode a checkout uses; closing keeps the mode of its host. undefined while checkout is off.
export function paymentModeOf(env: { CHECKOUT_MODE: string, AUTH_ORIGIN?: string }): 'test' | 'live' | undefined {
  if (env.CHECKOUT_MODE === 'off') return undefined
  return env.CHECKOUT_MODE === 'staging' || (env.CHECKOUT_MODE === 'closing' && isStagingHost(env.AUTH_ORIGIN ?? '')) ? 'test' : 'live'
}

const settings = z.object({
  APP_MODE: z.enum(['preview', 'foundation']).default('preview'),
  CATALOG_SOURCE: z.enum(['bundled', 'postgres']).default('bundled'),
  LOCAL_FIREBASE_ADMIN: z.enum(['0', '1']).default('0'),
  POSTGRES_ADMIN_ENABLED: z.enum(['0', '1']).default('0'),
  ORDER_TEST_DATA: z.enum(['0', '1']).default('0'),
  PAYMENT_TEST_DATA: z.enum(['0', '1']).default('0'),
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
  // off: no payments. staging/live: payments on the VPS. closing: no new orders, but payments in flight still settle.
  CHECKOUT_MODE: z.enum(['off', 'staging', 'live', 'closing']).default('off'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().trim().min(1).default('127.0.0.1'),
  PORT: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(65535)).prefault('3001'),
  DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/ }).optional(),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }).optional(),
  FIREBASE_PROJECT_ID: z.string().trim().min(1).optional(),
  SUPER_ADMIN_UID: z.string().trim().min(1).max(128).optional(),
  // Read only by the startup owner check, which replaces a mismatched owner UID when this equals SUPER_ADMIN_UID.
  OWNER_UID_REPAIR: z.string().trim().min(1).max(128).optional(),
  AUTH_ORIGIN: z.url({ protocol: /^https?$/ }).optional(),
  TURNSTILE_SITE_KEY: z.string().trim().min(1).optional(),
  TURNSTILE_SECRET_KEY: z.string().trim().min(1).optional(),
  FIREBASE_AUTH_EMULATOR_HOST: z.string().optional(),
  // Letters and digits only, 40 or more; report-only is exactly '1' when set. Anything else stops the start.
  ORIGIN_LOCK_SECRET: z.string().regex(/^[A-Za-z0-9]{40,}$/).optional(),
  ORIGIN_LOCK_REPORT_ONLY: z.literal('1').optional(),
  // Which edge signs requests and names the client. Required in production: a wrong guess trusts a header the visitor sets.
  ORIGIN_LOCK_EDGE: z.enum(['vercel', 'cloudflare']).optional(),
  TRUSTED_PROXY_IPS: z.string().optional(),
}).superRefine((value, ctx) => {
  if (value.NODE_ENV === 'production') {
    const refuse = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message })
    if (!value.ORIGIN_LOCK_EDGE) refuse('ORIGIN_LOCK_EDGE', 'Production requires ORIGIN_LOCK_EDGE (vercel or cloudflare).')
    // Without the secret the lock is off and per-client limits fall back to one shared address.
    if (!value.ORIGIN_LOCK_SECRET) refuse('ORIGIN_LOCK_SECRET', 'Production requires the origin lock secret.')
  }
  // The Cloudflare edge is the only way in, so it fails closed: enforced, and no proxy trusted. Report-only stays the
  // storefront edge's rollback lever.
  if (value.NODE_ENV === 'production' && value.ORIGIN_LOCK_EDGE === 'cloudflare') {
    const refuse = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message })
    if (value.ORIGIN_LOCK_REPORT_ONLY) refuse('ORIGIN_LOCK_REPORT_ONLY', 'The Cloudflare edge enforces the origin lock.')
    if ((value.TRUSTED_PROXY_IPS ?? '').split(',').some(entry => entry.trim())) refuse('TRUSTED_PROXY_IPS', 'The Cloudflare edge trusts no proxy.')
  }
  if (value.CHECKOUT_MODE !== 'off') {
    const refuse = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message })
    if (value.NODE_ENV !== 'production') refuse('CHECKOUT_MODE', 'Checkout modes run only in production; use the loopback flags locally.')
    if (value.APP_MODE !== 'foundation' || value.CATALOG_SOURCE !== 'postgres') refuse('CATALOG_SOURCE', 'Checkout needs the PostgreSQL foundation.')
    if (!value.FIREBASE_PROJECT_ID) refuse('FIREBASE_PROJECT_ID', 'Checkout needs Firebase.')
    if (value.ORIGIN_LOCK_EDGE !== 'cloudflare') refuse('ORIGIN_LOCK_EDGE', 'Checkout runs only behind the Cloudflare edge.')
    if (value.ORDER_TEST_DATA === '1') refuse('ORDER_TEST_DATA', 'Test orders are for loopback development.')
    if (value.PAYMENT_TEST_DATA === '1') refuse('PAYMENT_TEST_DATA', 'Test payments are for loopback development.')
    const staging = value.AUTH_ORIGIN !== undefined && isStagingHost(value.AUTH_ORIGIN)
    if (!value.AUTH_ORIGIN || (value.CHECKOUT_MODE === 'staging' && !staging) || (value.CHECKOUT_MODE === 'live' && staging)) {
      refuse('AUTH_ORIGIN', 'The checkout mode does not match this host.')
    }
    const prefix = 'rzp_' + paymentModeOf(value) + '_'
    if (!new RegExp('^' + prefix + '[A-Za-z0-9]{8,40}$').test(value.RAZORPAY_KEY_ID ?? '')) {
      refuse('RAZORPAY_KEY_ID', 'The Razorpay key does not match the checkout mode.')
    }
    // The same shape the server's settings manifest accepts, so a value that passes one passes both.
    if (!/^[A-Za-z0-9]{10,60}$/.test(value.RAZORPAY_KEY_SECRET ?? '')) refuse('RAZORPAY_KEY_SECRET', 'Configure the key secret.')
    if (!/^[A-Za-z0-9]{32,}$/.test(value.RAZORPAY_WEBHOOK_SECRET ?? '')) {
      refuse('RAZORPAY_WEBHOOK_SECRET', 'Configure a webhook secret of 32 or more letters and digits.')
    }
  } else if (value.NODE_ENV === 'production') {
    // off unmounts the webhook, so open payment links could charge with no order recorded: pause through closing.
    // The generated webhook secret alone can only check signatures, so it may stay.
    for (const key of ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET'] as const) {
      if (value[key] !== undefined) ctx.addIssue({ code: 'custom', path: [key], message: 'Remove Razorpay keys while checkout is off.' })
    }
  }
  if (value.APP_MODE === 'preview' && value.NODE_ENV === 'production') {
    ctx.addIssue({ code: 'custom', path: ['APP_MODE'], message: 'Preview mode cannot run in production.' })
  }
  if (value.CATALOG_SOURCE === 'postgres' && value.APP_MODE !== 'foundation') {
    ctx.addIssue({ code: 'custom', path: ['CATALOG_SOURCE'], message: 'PostgreSQL catalog requires foundation mode.' })
  }
  if (value.LOCAL_FIREBASE_ADMIN === '1' && (value.APP_MODE !== 'foundation' || value.NODE_ENV !== 'development' ||
      value.HOST !== '127.0.0.1' || value.CATALOG_SOURCE !== 'bundled' || !value.FIREBASE_PROJECT_ID || value.ORDER_TEST_DATA === '1')) {
    ctx.addIssue({ code: 'custom', path: ['LOCAL_FIREBASE_ADMIN'], message: 'The local Firebase workspace requires loopback development and the local store catalog.' })
  }
  if (value.POSTGRES_ADMIN_ENABLED === '1' && (value.APP_MODE !== 'foundation' || value.LOCAL_FIREBASE_ADMIN === '1' ||
      !value.FIREBASE_PROJECT_ID || !value.SUPER_ADMIN_UID || !value.AUTH_ORIGIN || !value.TURNSTILE_SITE_KEY || !value.TURNSTILE_SECRET_KEY)) {
    ctx.addIssue({ code: 'custom', path: ['POSTGRES_ADMIN_ENABLED'], message: 'Persistent administrator management requires Firebase and CAPTCHA in foundation mode.' })
  }
  if (value.ORDER_TEST_DATA === '1' && (value.APP_MODE !== 'foundation' || value.CATALOG_SOURCE !== 'postgres' ||
      value.NODE_ENV === 'production' || value.HOST !== '127.0.0.1' || !value.FIREBASE_PROJECT_ID)) {
    ctx.addIssue({ code: 'custom', path: ['ORDER_TEST_DATA'], message: 'Test orders require a loopback PostgreSQL foundation with Firebase configured.' })
  }
  if (value.PAYMENT_TEST_DATA === '1') {
    if (value.ORDER_TEST_DATA !== '1') ctx.addIssue({ code: 'custom', path: ['PAYMENT_TEST_DATA'], message: 'Enable the local order pilot first.' })
    if (!/^rzp_test_[A-Za-z0-9]+$/.test(value.RAZORPAY_KEY_ID ?? '')) {
      ctx.addIssue({ code: 'custom', path: ['RAZORPAY_KEY_ID'], message: 'Use a Razorpay test key.' })
    }
    if (!value.RAZORPAY_KEY_SECRET?.trim() || /^\*+$/.test(value.RAZORPAY_KEY_SECRET.trim())) {
      ctx.addIssue({ code: 'custom', path: ['RAZORPAY_KEY_SECRET'], message: 'Configure the test key secret.' })
    }
    if (value.RAZORPAY_WEBHOOK_SECRET !== undefined && (!value.RAZORPAY_WEBHOOK_SECRET.trim() ||
        /^\*+$/.test(value.RAZORPAY_WEBHOOK_SECRET.trim()))) {
      ctx.addIssue({ code: 'custom', path: ['RAZORPAY_WEBHOOK_SECRET'], message: 'Configure a real webhook secret or leave it unset.' })
    }
  }
  if (value.APP_MODE === 'foundation') {
    for (const key of ['DATABASE_URL', 'REDIS_URL'] as const) {
      if (!value[key]) ctx.addIssue({ code: 'custom', path: [key], message: 'Required in foundation mode.' })
    }
  }
  const identityKeys = ['FIREBASE_PROJECT_ID', 'SUPER_ADMIN_UID', 'AUTH_ORIGIN'] as const
  // Production always has the CAPTCHA: without it the public forms would take sends unchecked.
  if (value.TURNSTILE_SITE_KEY || value.TURNSTILE_SECRET_KEY || value.NODE_ENV === 'production') {
    for (const key of ['TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY', 'AUTH_ORIGIN'] as const) {
      if (!value[key]) ctx.addIssue({ code: 'custom', path: [key], message: 'Required for the CAPTCHA.' })
    }
  }
  if (identityKeys.some(key => value[key])) {
    for (const key of identityKeys) {
      if (!value[key]) ctx.addIssue({ code: 'custom', path: [key], message: 'Required for Firebase identity.' })
    }
    if (value.APP_MODE !== 'foundation') ctx.addIssue({ code: 'custom', path: ['APP_MODE'], message: 'Firebase identity uses the foundation mode.' })
    if (value.AUTH_ORIGIN && (!isExactOrigin(value.AUTH_ORIGIN) ||
      (value.NODE_ENV === 'production' && !value.AUTH_ORIGIN.startsWith('https://')))) {
      ctx.addIssue({ code: 'custom', path: ['AUTH_ORIGIN'], message: 'Use an exact origin.' })
    }
  }
  if (value.NODE_ENV === 'production' && value.FIREBASE_AUTH_EMULATOR_HOST) {
    ctx.addIssue({ code: 'custom', path: ['FIREBASE_AUTH_EMULATOR_HOST'], message: 'Emulators are for testing.' })
  }
})

export function readEnvironment(source = process.env) {
  const result = settings.safeParse(source)
  if (!result.success) {
    const names = [...new Set(result.error.issues.map(issue => issue.path.join('.')))]
    throw new Error('Invalid server configuration: ' + names.join(', '))
  }
  return result.data
}
