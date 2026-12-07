import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { createServer } from 'vite'

let vite
let hero
let categories
let shopping
let announcements
let welcome
let loading
let loaderLine

before(async () => {
  vite = await createServer({
    configFile: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    // Load the router's ESM build, as Node does, so the components and this test share one copy.
    ssr: { resolve: { externalConditions: ['node', 'module-sync'] } },
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: 'custom',
  })
  hero = await vite.ssrLoadModule('/src/components/ui/portal-carousel.tsx')
  categories = await vite.ssrLoadModule('/src/components/ui/card-carousel.tsx')
  shopping = await vite.ssrLoadModule('/src/components/ShoppingOverlays.tsx')
  announcements = await vite.ssrLoadModule('/src/components/AnnouncementBar.tsx')
  welcome = await vite.ssrLoadModule('/src/components/StoreWelcome.tsx')
  loading = await vite.ssrLoadModule('/src/components/StoreLoading.tsx')
  ;({ loaderLine } = await vite.ssrLoadModule('/shared/loaderLine.ts'))
})

after(async () => { await vite?.close() })

const slides = [1, 2, 3].map(n => ({ src: `https://res.cloudinary.com/fixture/image/upload/slide-${n}.webp`, title: `Sweet ${n}`, route: `sweets/${n}` }))

test('the hero slideshow never advances by itself under reduced motion until the visitor presses play', () => {
  assert.equal(hero.autoplays(3, true, null, true), false, 'reduced motion starts paused')
  assert.equal(hero.autoplays(3, true, false, true), true, 'pressing play overrides it')
  assert.equal(hero.autoplays(3, true, null, false), true)
  assert.equal(hero.autoplays(3, true, true, false), false, 'pause stops it')
  assert.equal(hero.autoplays(3, false, null, false), false, 'off screen')
  assert.equal(hero.autoplays(1, true, null, false), false, 'a single slide')
})

test('the hero has a pause control and stays quiet for screen readers while it autoplays', () => {
  const html = renderToString(createElement(hero.default, { images: slides }))
  assert.match(html, /<button type="button" class="portal-carousel__toggle" aria-label="Pause slideshow">/)
  assert.match(html, /<p class="sr-only" aria-live="off">Product 1 of 3: Sweet 1<\/p>/)
})

test('the category carousel loop copies are hidden from screen readers and the Tab order', () => {
  const html = renderToString(createElement(categories.default, { images: slides, onSelect: () => {} }))
  assert.equal(html.match(/class="category-carousel__image-button"/g).length, 9, 'three copies render for the loop')
  assert.equal(html.match(/class="category-carousel__slide" aria-hidden="true"/g).length, 6)
  assert.equal(html.match(/tabindex="-1"/g).length, 6)
  const reachable = html.split('class="category-carousel__slide"').slice(1).filter(slide => !slide.startsWith(' aria-hidden'))
  assert.deepEqual(reachable.map(slide => slide.match(/aria-label="([^"]+)"/)[1]), ['Select Sweet 1', 'Select Sweet 2', 'Select Sweet 3'])
})

test('cart quantity changes are announced with the new quantity and subtotal', () => {
  const product = { id: 7, name: 'Mysore Pak', prices: { '250g': 180 } }
  const cart = [{ product, weight: '250g', quantity: 2 }]
  const changed = { id: 7, weight: '250g', name: 'Mysore Pak' }
  assert.equal(shopping.cartStatusText(cart, null, 360), '', 'nothing before the first change')
  assert.match(shopping.cartStatusText(cart, changed, 360), /^Mysore Pak, quantity 2\. Subtotal .*360.*\.$/)
  assert.match(shopping.cartStatusText([], changed, 0), /^Mysore Pak removed\. Subtotal /)
  const html = renderToString(createElement(MemoryRouter, null, createElement(shopping.CartDrawer, {
    standalone: true, cart, cartCount: 2, cartTotal: 360, onClose: () => {}, onUpdateQuantity: () => {}, onBrowse: () => {},
  })))
  assert.match(html, /<p class="sr-only" role="status"><\/p>/, 'the live region is present before any change')
})

test('a focused control is scrolled clear of the sticky header and the welcome panel', () => {
  const header = 145, panelTop = 600
  assert.equal(welcome.focusLift(300, 400, panelTop, header), 0, 'already clear')
  assert.equal(welcome.focusLift(550, 640, panelTop, header), 48, 'lifted 8px above the panel')
  assert.equal(welcome.focusLift(90, 200, panelTop, header), -55, 'brought down from under the header')
  assert.equal(welcome.focusLift(200, 900, panelTop, header), 55, 'too tall to fit: stops with its top at the header')
  assert.equal(welcome.focusLift(90, 900, panelTop, header), -55, 'too tall, under both: its top shows first')
})

test('the announcement marquee has a pause control and keeps its text for screen readers', () => {
  const html = renderToString(createElement(announcements.AnnouncementBar, { messages: ['Fresh daily', 'Gift boxes'] }))
  assert.match(html, /aria-label="Pause announcements"/)
  assert.match(html, /<p class="sr-only">Fresh daily • Gift boxes<\/p>/)
})

test('the page loader names the page it opens, and a browser reload only asks the visitor to wait', () => {
  assert.equal(loaderLine('/'), 'Welcome to Kanagadhara Sweets')
  assert.equal(loaderLine('home'), 'Welcome to Kanagadhara Sweets')
  assert.equal(loaderLine('shop-all'), 'Fresh sweets for every celebration')
  assert.equal(loaderLine('/sweets/laddu/motichoor-laddu'), 'Fresh sweets for every celebration')
  assert.equal(loaderLine('special-offers'), "Today's sweet offers")
  assert.equal(loaderLine('our-story#our-values'), 'Some recipes carry memories.')
  assert.equal(loaderLine('/about'), 'Some recipes carry memories.')
  for (const path of ['contact', 'track-order', '/shipping', '/policies/terms', 'bulk-orders', 'festival/diwali']) assert.equal(loaderLine(path), 'We are here to help.', path)
  assert.equal(loaderLine('account'), 'Opening your account')
  assert.equal(loaderLine('/account/wishlist'), 'Fresh sweets for every celebration')
  assert.equal(loaderLine('/unknown-page'), 'Welcome to Kanagadhara Sweets')
  assert.equal(loaderLine('our-story', true), 'Please wait')
})

test('the page loader is a polite status with the logo and its line, and never takes focus', () => {
  const html = renderToString(createElement(loading.default, { line: 'Some recipes carry memories.' }))
  assert.match(html, /role="status"/)
  assert.match(html, /aria-live="polite"/)
  assert.match(html, /<img[^>]+alt=""/)
  assert.match(html, /Some recipes carry memories./)
  assert.doesNotMatch(html, /tabindex|<button|<a /i)
  assert.doesNotMatch(html, /Please wait…/, 'the slow line waits 2 s')
})
