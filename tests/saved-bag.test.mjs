import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createServer } from 'vite'

let vite
let storage
let previousWindow
const saved = new Map()

before(async () => {
  vite = await createServer({
    configFile: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: 'custom',
  })
  storage = await vite.ssrLoadModule('/src/data/shoppingStorage.ts')
  previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      localStorage: {
        getItem: key => saved.get(key) ?? null,
        setItem: (key, value) => saved.set(key, value),
      },
    },
  })
})

after(async () => {
  if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
  else delete globalThis.window
  await vite?.close()
})

test('legacy bags restore distinct weights and flag reused IDs for review', () => {
  saved.clear()
  const oldLines = [
    { productId: 1, weight: '250g', quantity: 2 },
    { productId: 1, weight: '500g', quantity: 1 },
    { productId: 7, weight: '1kg', quantity: 3 },
  ]
  saved.set('kanagadhara.cart.v1', JSON.stringify(oldLines))
  const cart = storage.loadCart()
  assert.deepEqual(cart.map(({ product }) => product.name), ['Mysore Pak', 'Mysore Pak'])
  assert.equal(storage.needsSavedItemsReview(), true)
  for (const { product, weight } of cart) assert.ok(product.prices[weight] > 0)
  storage.saveCart(cart)
  assert.deepEqual(JSON.parse(saved.get('kanagadhara.cart.v1')), oldLines)
  assert.deepEqual(JSON.parse(saved.get('kanagadhara.cart.v2')), oldLines.slice(0, 2))
  storage.acknowledgeSavedItemsReview()
  assert.equal(storage.needsSavedItemsReview(), false)
})

test('stale product and weight references are skipped without losing a valid saved line', () => {
  saved.clear()
  saved.set('kanagadhara.cart.v1', JSON.stringify([
    { productId: 999, weight: '250g', quantity: 2 },
    { productId: 1, weight: '4kg', quantity: 1 },
    { productId: 2, weight: '500g', quantity: 1 },
  ]))
  const cart = storage.loadCart()
  assert.equal(cart.length, 1)
  assert.equal(cart[0].product.name, 'Kaju Katli')
})

test('legacy wishlists exclude ambiguous IDs and current wishlists can save them', () => {
  saved.clear()
  saved.set('kanagadhara.wishlist.v1', '[1,7,999]')
  assert.deepEqual(storage.loadWishlist(), [1])
  assert.equal(storage.needsSavedItemsReview(), true)
  storage.saveWishlist([1, 7])
  assert.deepEqual(storage.loadWishlist(), [1, 7])
})

test('current bags resolve and retain products with previously reused IDs', () => {
  saved.clear()
  saved.set('kanagadhara.cart.v2', '[{"productId":7,"weight":"250g","quantity":2}]')
  const cart = storage.loadCart()
  assert.equal(cart[0].product.name, 'Khoya Samosa')
  storage.saveCart(cart)
  assert.deepEqual(storage.loadCart(), cart)
  assert.equal(storage.needsSavedItemsReview(), false)
})

test('a product added through the live catalog survives the initial bundled catalog fallback', () => {
  saved.clear()
  saved.set('kanagadhara.cart.v2', '[{"productId":17,"weight":"250g","quantity":2}]')
  assert.deepEqual(storage.loadCart(), [])
  storage.saveCart([], true)
  const product = { id: 17, name: 'New catalog sweet' }
  assert.deepEqual(storage.loadCart([product]), [{ product, weight: '250g', quantity: 2 }])
  storage.saveCart([])
  assert.deepEqual(storage.loadCart([product]), [])
})
