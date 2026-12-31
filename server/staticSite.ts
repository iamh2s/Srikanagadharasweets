import express from 'express'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { liveSeo, type LiveCatalog } from './liveSeo.js'

// The built shop served on the API's origin, with the same headers and routes as vercel.json.
const headers = {
  'Content-Security-Policy': "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; script-src https://challenges.cloudflare.com 'self' https://apis.google.com https://www.gstatic.com https://www.google.com https://www.recaptcha.net https://www.googletagmanager.com https://checkout.razorpay.com https://*.clarity.ms; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https:; media-src 'self' blob: https:; connect-src https://challenges.cloudflare.com 'self' https://apis.google.com https://www.google.com/images/cleardot.gif https://*.googleapis.com https://*.firebaseapp.com https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com https://*.razorpay.com https://*.clarity.ms https://c.bing.com; frame-src https://challenges.cloudflare.com https://*.firebaseapp.com https://www.google.com https://www.recaptcha.net https://*.razorpay.com",
  'X-Frame-Options': 'DENY',
  // Firebase sign-in needs to keep a handle on its popup window.
  'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
  'X-Content-Type-Options': 'nosniff',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), usb=()',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
}

// shortcut: copied from vercel.json; change both until the Hostinger switch deletes vercel.json.
const rewrites: [RegExp, string][] = [
  [/^\/(?:adminofkanagadhara(?:\/.*)?|account(?:\/(?:orders(?:\/[^/]+)?|addresses|wishlist))?|cart|checkout|payment\/status|order-status|track-order|orders\/[^/]+\/confirmation|search|my-code|received|maintenance|500)\/?$/, 'private.html'],
  [/^\/(?:products\/[a-z0-9-]+|sweets\/[a-z0-9-]+(?:\/[a-z0-9-]+)?)\/?$/, 'private.html'],
  [/^\/festival\/[^/]+\/?$/, 'festival-preorders/index.html'],
]

export function staticSite(directory: string, catalog?: LiveCatalog) {
  const root = resolve(directory)
  // Stop at startup, not at the first visitor, when the build is missing.
  for (const file of ['index.html', 'private.html', '404.html', 'festival-preorders/index.html']) statSync(join(root, file))
  // Prerendered pages answer at /shop-all as well as /shop-all/, without a redirect.
  const pages = new Set(readdirSync(root, { recursive: true, encoding: 'utf8' })
    .map(file => file.replaceAll(sep, '/'))
    .filter(file => file.endsWith('/index.html'))
    .map(file => '/' + file.slice(0, -'/index.html'.length)))
  const assets = join(root, 'assets') + sep
  const read = (file: string) => readFileSync(join(root, file), 'utf8')
  const live = catalog && liveSeo(catalog, { index: read('index.html'), private: read('private.html'), sitemap: read('sitemap.xml'), pages })
  const festival = read('festival-preorders/index.html')
  // With root, send checks dotfiles only below the build, so a deploy path like /srv/.builds/shop still works.
  const send = (res: express.Response, file: string, status = 200) => res.status(status).sendFile(file, { root })

  return express.Router()
    .use((req, res, next) => {
      if ((req.method !== 'GET' && req.method !== 'HEAD') || /^\/api(?:\/|$)/.test(req.path)) return next('router')
      res.set(headers).set('Cache-Control', 'no-cache')
      if (['q', 'sort', 'wishlist'].some(key => key in req.query)) res.set('X-Robots-Tag', 'noindex, follow')
      next()
    })
    // Nobody can visit the shop (owner, 30 Dec 2026), so its old page moved to Contact for good.
    .get('/stores', (_req, res) => res.redirect(301, '/contact'))
    // Before the files: a built page of a removed sweet is still on the disk.
    .use(async (req, res, next) => {
      if (!live) return next()
      if (req.path === '/sitemap.xml') {
        const sitemap = await live.sitemap()
        return sitemap ? res.type('application/xml').send(sitemap) : next()
      }
      const page = await live.page(req.path)
      if (page === 404) return send(res, '404.html', 404)
      if (page?.noindex) res.set('X-Robots-Tag', 'noindex, follow')
      return page?.html ? res.type('html').send(page.html) : next()
    })
    // An answer with an end date leaves the built page by itself when its time is over.
    .get(/^\/festival(?:-preorders(?:\/index\.html)?|\/[^/]+)\/?$/, (_req, res) => res.type('html').send(
      festival.replace(/<section data-until="([^"]+)">[\s\S]*?<\/section>/g, (section, until) => Date.now() < Date.parse(until) ? section : '')))
    .use(express.static(root, {
      redirect: false,
      // Vite puts a content hash in every file name under assets/.
      setHeaders: (res, path) => { if (path.startsWith(assets)) res.set('Cache-Control', 'public, max-age=31536000, immutable') },
    }))
    .use((req, res) => {
      if (pages.has(req.path)) return send(res, req.path.slice(1) + '/index.html')
      const rewrite = rewrites.find(([pattern]) => pattern.test(req.path))
      return rewrite ? send(res, rewrite[1]) : send(res, '404.html', 404)
    })
}
