// Reference implementation for blocker B3 in docs/HOSTINGER_DEPLOYMENT.md (owner: Backend).
// On Hostinger, the Node process serves the built storefront (dist/) from the same origin as
// the API. It reproduces the routing, headers and caching of the old Vercel setup.
// Contract test: scripts/hostinger/check-site.sh.
//
// Wiring in server/app.ts:
//   app.use(helmet(helmetOptions)); app.use(contentSecurityPolicy)  // replaces the current helmet({...}) call
//   ...API and /health routes...
//   app.use(storefront(process.env.STOREFRONT_DIST ?? fileURLToPath(new URL("../../../dist", import.meta.url))))
//     after the last API route and before the JSON 404 fallback, which still answers unknown /api/*.
//     Resolve dist/ from the compiled file (server/dist/server/), not from the working directory.
import express from 'express'
import { existsSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

// Copied verbatim from vercel.json. Keep this as the single source after vercel.json is retired.
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "script-src https://challenges.cloudflare.com 'self' https://apis.google.com https://www.gstatic.com https://www.google.com https://www.recaptcha.net https://www.googletagmanager.com https://checkout.razorpay.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob: https:",
  "connect-src https://challenges.cloudflare.com 'self' https://apis.google.com https://www.google.com/images/cleardot.gif https://*.googleapis.com https://*.firebaseapp.com https://*.google-analytics.com https://www.googletagmanager.com https://*.razorpay.com",
  "frame-src https://challenges.cloudflare.com https://*.firebaseapp.com https://www.google.com https://www.recaptcha.net https://*.razorpay.com",
].join('; ')

export const helmetOptions = {
  contentSecurityPolicy: false, // sent verbatim by contentSecurityPolicy below
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' }, // Firebase popup sign-in
  frameguard: { action: 'deny' },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  strictTransportSecurity: process.env.NODE_ENV === 'production' ? undefined : false,
}

export function contentSecurityPolicy(_req, res, next) {
  res.set('Content-Security-Policy', CONTENT_SECURITY_POLICY)
  next()
}

const privateRoute = /^\/(?:adminofkanagadhara(?:\/.*)?|account(?:\/(?:orders(?:\/[^/]+)?|addresses|wishlist))?|cart|checkout|payment\/status|order-status|track-order|orders\/[^/]+\/confirmation|search|maintenance|500|products\/[a-z0-9-]+|sweets\/[a-z0-9-]+(?:\/[a-z0-9-]+)?)\/?$/
const festivalRoute = /^\/festival\/[^/]+\/?$/

export function storefront(dist) {
  const root = resolve(dist)
  const router = express.Router()
  const page = (res, file, status = 200) =>
    res.status(status).set('Cache-Control', 'no-cache').sendFile(file, { root })

  router.use((req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || req.path === '/api' || req.path.startsWith('/api/')) return next('router')
    // Vercel sent no CORP for storefront files, which other origins may embed (link previews, checkout logos).
    res.set('Cross-Origin-Resource-Policy', 'cross-origin')
    if (['q', 'sort', 'wishlist'].some(key => key in req.query)) res.set('X-Robots-Tag', 'noindex, follow')
    next()
  })
  router.use('/assets', express.static(join(root, 'assets'), { index: false, redirect: false, immutable: true, maxAge: '1y' }))
  router.use(express.static(root, { index: false, redirect: false, setHeaders: res => res.set('Cache-Control', 'no-cache') }))
  router.use((req, res) => {
    // Prerendered pages: /shop-all serves shop-all/index.html with 200 and no trailing-slash redirect.
    const dir = resolve(root, '.' + req.path)
    if ((dir === root || dir.startsWith(root + sep)) && existsSync(join(dir, 'index.html'))) {
      return page(res, relative(root, join(dir, 'index.html')))
    }
    if (privateRoute.test(req.path)) return page(res, 'private.html')
    if (festivalRoute.test(req.path)) return page(res, join('festival-preorders', 'index.html'))
    return page(res, '404.html', 404)
  })
  return router
}
