import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test } from 'node:test'
import express from 'express'
import sharp from 'sharp'
import { PrismaPg } from '@prisma/adapter-pg'
import { createClient } from 'redis'
import { PrismaClient } from './dist/server/generated/prisma/client.js'
import { createApp } from './dist/server/app.js'
import { catalogDatabase } from './dist/server/catalogDatabase.js'
import { adminMedia, approvedCloudinaryUrl, publicImageDestination } from './dist/server/infrastructure/adminMedia.js'
import { firebaseIdentity } from './dist/server/infrastructure/firebaseIdentity.js'
import { foundationSpecialOfferStore } from './dist/server/infrastructure/foundationSpecialOffers.js'
import { postgresAdminRoutes } from './dist/server/infrastructure/postgresAdmin.js'
import { postgresCatalog } from './dist/server/infrastructure/postgresCatalog.js'
import { postgresEnquiries } from './dist/server/infrastructure/postgresEnquiries.js'
import { reconcileCatalog } from './dist/server/reconcileCatalog.js'
import { identityRoutes } from './dist/server/security/identity.js'
import { announcementStore } from './dist/server/infrastructure/announcements.js'
import { defaultAnnouncements } from './dist/shared/announcements.js'
import { catalogProducts } from './dist/shared/catalog.js'
import { catalogSlug } from './dist/shared/catalogSlug.js'

test('media policy rejects private and reserved destinations and reuses owned Cloudinary assets', async () => {
  for (const ip of ['127.0.0.1', '169.254.169.254', '10.0.0.1', '100.64.0.1', '192.168.0.1', '::1', '::ffff:127.0.0.1', '224.0.0.1']) {
    assert.equal(publicImageDestination(ip), false)
  }
  assert.equal(publicImageDestination('8.8.8.8'), true)
  assert.equal(approvedCloudinaryUrl('https://res.cloudinary.com/fixture/image/upload/logo.webp', 'image', 'fixture'),
    'https://res.cloudinary.com/fixture/image/upload/logo.webp')
  assert.equal(approvedCloudinaryUrl('https://res.cloudinary.com/other/image/upload/logo.webp', 'image', 'fixture'), undefined)
  await assert.rejects(adminMedia().image(undefined, 'https://127.0.0.1/a.webp'), { kind: 'invalid' })
  const previousCloud = process.env.CLOUDINARY_CLOUD_NAME
  process.env.CLOUDINARY_CLOUD_NAME = 'fixture'
  try {
    await assert.rejects(adminMedia(undefined, undefined, async () => false).image(undefined,
      'https://res.cloudinary.com/fixture/image/upload/missing.webp'), { kind: 'invalid' })
  } finally {
    if (previousCloud === undefined) delete process.env.CLOUDINARY_CLOUD_NAME
    else process.env.CLOUDINARY_CLOUD_NAME = previousCloud
  }
})

test('persistent admin enforces production identity and edits only PostgreSQL records', async t => {
  const connectionString = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
  assert.equal(connectionString.hostname, '127.0.0.1')
  assert.match(connectionString.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const redisUrl = new URL(process.env.SKS_RATE_LIMIT_TEST_REDIS_URL)
  assert.equal(redisUrl.hostname, '127.0.0.1')
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: connectionString.href }) })
  const redis = createClient({ url: redisUrl.href })
  const owner = 'admin-fixture-' + randomUUID()
  const shopper = 'customer-fixture-' + randomUUID()
  const store = foundationSpecialOfferStore(db)
  const catalog = catalogDatabase(':memory:', store)
  t.after(async () => { if (redis.isOpen) redis.destroy(); await db.$disconnect(); catalog.close() })
  const priorCloud = process.env.CLOUDINARY_CLOUD_NAME
  process.env.CLOUDINARY_CLOUD_NAME = 'fixture'
  t.after(() => { if (priorCloud === undefined) delete process.env.CLOUDINARY_CLOUD_NAME; else process.env.CLOUDINARY_CLOUD_NAME = priorCloud })
  await redis.connect()
  await db.administrator.create({ data: { firebaseUid: owner } })
  const origin = 'https://store.example.invalid'
  const services = firebaseIdentity(db, redis, 'fixture-admin', undefined, true)
  const session = identityRoutes({ ...services,
    async verify(token) {
      const uid = token === 'known-admin-token-fixture' ? owner : token === 'known-customer-token-fixture' ? shopper : null
      return uid && { uid, provider: 'google.com', authTime: Math.floor(Date.now() / 1000), emailVerified: true, mfa: false }
    },
    async account() { return { disabled: false, validAfter: 0 } },
  }, { authOrigin: origin, secure: true, captcha: { siteKey: 'fixture', async verify(token) { return token === 'fixture' } } })
  const uploads = []
  let cloudOffline = false
  let revokeDuringUpload = false
  const fixtureImage = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#ffe000' } }).png().toBuffer()
  const media = adminMedia(async file => {
    if (cloudOffline) throw new Error('provider failure')
    uploads.push(file)
    if (revokeDuringUpload) await db.administrator.update({ where: { firebaseUid: owner }, data: { revokedAt: new Date() } })
    return { id: String(uploads.length), url: 'https://res.cloudinary.com/fixture/image/upload/fixture-' + uploads.length + '.webp' }
  }, async source => {
    assert.equal(source, 'https://images.example.invalid/product.png')
    return { mime: 'image/webp', bytes: fixtureImage }
  }, async () => true)
  const server = createApp(240, catalog, false, undefined, async () => true, session.router, postgresCatalog(db),
    undefined, undefined, undefined, false, session.customerOnly, undefined, false,
    { captcha: { siteKey: 'fixture', async verify(token, action) { return token === 'inquiry-fixture' && action === 'inquiry' } } },
    { admin: postgresAdminRoutes(db, store, session.adminOnly, media), enquiries: postgresEnquiries(db), origin }).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  async function signIn(intent) {
    const r = await fetch(base + '/auth/session', { method: 'POST', headers: { Origin: origin, 'X-SKS-Auth': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ intent, idToken: 'known-' + intent + '-token-fixture', captchaToken: 'fixture' }) })
    assert.equal(r.status, 200)
    const cookie = r.headers.get('set-cookie')
    assert.match(cookie, intent === 'admin' ? /HttpOnly; Secure; SameSite=Strict/ : /HttpOnly; Secure; SameSite=Lax/)
    return { Cookie: cookie.split(';')[0], 'X-CSRF-Token': (await r.json()).data.csrfToken, Origin: origin, 'X-SKS-Auth': '1' }
  }
  const customer = await signIn('customer')
  const staff = await signIn('admin')
  const get = (path, headers = staff) => fetch(base + path, { headers, redirect: 'manual' })
  const change = (method, path, data, headers = staff) => fetch(base + path, { method, headers: {
    ...headers, ...(data !== undefined && { 'Content-Type': 'application/json' }),
  }, body: data === undefined ? undefined : JSON.stringify(data) })
  const data = async r => (await r.json()).data
  assert.equal((await get('/admin/products', {})).status, 403)
  assert.equal((await get('/admin/workspace', customer)).status, 403)
  assert.deepEqual(await data(await get('/admin/workspace')), {
    source: 'postgres', catalogSource: 'bundled', checkoutMode: 'disabled',
  })
  assert.equal(await db.adminAuditEvent.count({ where: { actor: shopper } }), 0)
  assert.equal(await db.adminAuditEvent.count({ where: { action: 'Signed in', actor: owner } }), 1)
  const extraSession = await signIn('admin')
  assert.equal((await change('POST', '/auth/logout?intent=admin', undefined, { ...extraSession, 'X-CSRF-Token': 'bad' })).status, 403)
  assert.equal(await db.adminAuditEvent.count({ where: { action: 'Signed out' } }), 0)
  assert.equal((await change('POST', '/auth/logout?intent=admin', undefined, extraSession)).status, 204)
  assert.equal(await db.adminAuditEvent.count({ where: { action: 'Signed out', actor: owner } }), 1)
  Object.assign(staff, await signIn('admin'))
  const category = { name: 'Fixture sweets' }
  assert.equal((await change('POST', '/admin/categories', category, customer)).status, 403)
  assert.equal((await change('POST', '/admin/categories', category)).status, 201)
  assert.equal((await change('POST', '/admin/categories', { name: 'fixture sweets' })).status, 409)
  const product = { name: 'Fixture Laddu', category: 'Fixture sweets', description: 'Fixture only', bestSeller: true, inStock: true,
    pricePaise: { '250g': 18000, '500g': 35000, '1kg': 65000 }, image: 'https://res.cloudinary.com/fixture/image/upload/logo.webp' }
  assert.equal((await change('POST', '/admin/products', product, { ...staff, 'X-CSRF-Token': 'invalid' })).status, 403)
  assert.equal((await change('POST', '/admin/products', product, { ...staff, Origin: 'https://other.example.invalid' })).status, 403)
  const created = await change('POST', '/admin/products', product)
  assert.equal(created.status, 201)
  const row = await data(created)
  assert.equal(uploads.length, 0)
  assert.equal(row.variants.length, 3)
  assert.equal((await change('POST', '/admin/products', product)).status, 409)
  const uploaded = await change('PATCH', '/admin/products/' + row.id, {
    ...product, image: undefined, imageData: 'data:image/png;base64,' + fixtureImage.toString('base64'),
    pricePaise: { ...product.pricePaise, '250g': 19500 },
  })
  assert.equal(uploaded.status, 200)
  assert.equal(uploads[0].mime, 'image/webp')
  assert.equal((await data(uploaded)).variants[0].sku, row.variants[0].sku)
  const repriced = await data(await get('/products/' + row.slug, {}))
  assert.equal(repriced.variants[0].pricePaise, 19500)
  // Each weight has a tick: out of stock only while the admin marks it (sweets are made fresh, no counts).
  const [, half] = row.variants
  assert.deepEqual([typeof half.id, half.outOfStock, repriced.variants[1].outOfStock], ['number', false, false])
  const tick = (body, headers) => change('PATCH', '/admin/variants/' + half.id + '/out-of-stock', body, headers)
  assert.equal((await tick({ outOfStock: true }, customer)).status, 403)
  assert.equal((await tick({ outOfStock: true }, { ...staff, 'X-CSRF-Token': 'invalid' })).status, 403)
  assert.equal((await tick({ outOfStock: true }, { ...staff, Origin: 'https://other.example.invalid' })).status, 403)
  for (const body of [{}, { outOfStock: 'yes' }, { outOfStock: true, stock: 5 }]) assert.equal((await tick(body)).status, 400)
  assert.equal((await change('PATCH', '/admin/variants/2147483647/out-of-stock', { outOfStock: true })).status, 404)
  assert.equal(await db.adminAuditEvent.count({ where: { action: 'Weight out of stock' } }), 0)
  const ticked = await tick({ outOfStock: true })
  assert.deepEqual([ticked.status, await data(ticked)], [200, { id: half.id, outOfStock: true }])
  assert.deepEqual((await data(await get('/products/' + row.slug, {}))).variants.map(variant => variant.outOfStock), [false, true, false])
  assert.equal(await db.adminAuditEvent.count({ where: { action: 'Weight out of stock', reference: half.sku } }), 1)
  assert.equal((await data(await tick({ outOfStock: false }))).outOfStock, false)
  assert.equal(await db.adminAuditEvent.count({ where: { action: 'Weight back in stock', reference: half.sku } }), 1)
  // The amount left of a sweet, in grams (null = always available); setting it unticks every weight of the sweet.
  assert.equal((await tick({ outOfStock: true })).status, 200)
  const left = (body, headers) => change('PATCH', '/admin/products/' + row.id + '/stock-left', body, headers)
  assert.equal((await left({ grams: 1000 }, customer)).status, 403)
  assert.equal((await left({ grams: 1000 }, { ...staff, 'X-CSRF-Token': 'invalid' })).status, 403)
  assert.equal((await left({ grams: 1000 }, { ...staff, Origin: 'https://other.example.invalid' })).status, 403)
  for (const body of [{}, { grams: -1 }, { grams: 1_000_001 }, { grams: 2.5 }, { grams: '1000' }, { grams: 1000, outOfStock: false }]) {
    assert.equal((await left(body)).status, 400, JSON.stringify(body))
  }
  assert.equal((await change('PATCH', '/admin/products/2147483647/stock-left', { grams: 1000 })).status, 404)
  assert.equal(await db.adminAuditEvent.count({ where: { action: 'Stock left set' } }), 0)
  const set = await left({ grams: 1000 })
  assert.deepEqual([set.status, await data(set)], [200, { stockLeftGrams: 1000 }])
  const shown = await data(await get('/products/' + row.slug, {}))
  assert.deepEqual([shown.stockLeftGrams, shown.variants.map(variant => variant.outOfStock)], [1000, [false, false, false]])
  assert.equal(await db.adminAuditEvent.count({ where: { action: 'Stock left set', reference: row.slug, detail: '1000 g' } }), 1)
  assert.equal((await data(await left({ grams: null }))).stockLeftGrams, null)
  assert.equal((await data(await get('/products/' + row.slug, {}))).stockLeftGrams, null)
  assert.equal(await db.adminAuditEvent.count({ where: { action: 'Stock left set', reference: row.slug, detail: 'always available' } }), 1)
  assert.equal(repriced.bestSeller, true)
  const imported = await change('PATCH', '/admin/products/' + row.id, { ...product, image: 'https://images.example.invalid/product.png' })
  assert.equal(imported.status, 200)
  assert.equal(uploads.length, 2)
  assert.equal((await change('PATCH', '/admin/products/' + row.id, {
    ...product, image: undefined, imageData: 'data:image/png;base64,AAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  })).status, 400)
  const publicDetail = await get('/products/' + row.slug, {})
  assert.equal(publicDetail.headers.get('cache-control'), 'no-store')
  assert.equal((await data(publicDetail)).id, row.id)
  const categoryChange = await change('PATCH', '/admin/categories/fixture-sweets', { name: 'Updated fixture sweets' })
  assert.equal(categoryChange.status, 200)
  const nextCategory = (await data(await get('/categories', {}))).find(item => item.slug === 'fixture-sweets')
  assert.equal(nextCategory.name, 'Updated fixture sweets')
  product.category = nextCategory.name
  const publicProducts = await get('/products?category=fixture-sweets', {})
  // The PostgreSQL list is cacheable for a minute at the CDN too; the detail route above stays no-store.
  assert.deepEqual([publicProducts.headers.get('cache-control'), publicProducts.headers.get('cdn-cache-control')],
    ['public, max-age=60', 'public, max-age=60, stale-while-revalidate=86400, stale-if-error=86400'])
  const [publicProduct] = await data(publicProducts)
  assert.equal(publicProduct.category, nextCategory.name)
  assert.equal(publicProduct.categorySlug, nextCategory.slug)
  assert.equal(publicProduct.variants[0].pricePaise, 18000)
  cloudOffline = true
  assert.equal((await change('PATCH', '/admin/products/' + row.id, {
    ...product, image: undefined, imageData: 'data:image/png;base64,' + fixtureImage.toString('base64'),
  })).status, 503)
  cloudOffline = false
  assert.equal((await data(await get('/products/' + row.slug))).image, (await data(imported)).image)
  const { id: variant } = await db.productVariant.findFirstOrThrow({ where: { productId: row.id, weightGrams: 250 } })
  assert.equal((await change('PUT', '/admin/inventory/' + variant, { date: '2026-12-04', stock: -1 })).status, 400)
  assert.equal((await change('PUT', '/admin/inventory/' + variant, { date: '2026-12-04', stock: 5 })).status, 200)
  assert.equal((await data(await get('/admin/inventory?date=2026-12-04'))).find(item => item.id === variant).stock, 5)
  assert.equal((await change('DELETE', '/admin/products/' + row.id)).status, 204)
  assert.equal((await get('/products/' + row.slug)).status, 404)
  assert.equal((await data(await get('/admin/products?archived=1')))[0].id, row.id)
  assert.equal((await change('POST', '/admin/products/' + row.id + '/restore')).status, 204)

  const offer = { kind: 'combo', title: 'Fixture combo', description: 'Fixture', details: 'Fixture detail', basePricePaise: 10000,
    discountPercent: 20, published: false, imageData: 'data:image/png;base64,' + fixtureImage.toString('base64') }
  const draft = await data(await change('POST', '/admin/offers', offer))
  assert.match(draft.imageUrl, /\/admin\/offer-media\//)
  assert.equal((await get(draft.imageUrl.slice(7), {})).status, 403)
  const published = await data(await change('PATCH', '/admin/offers/' + draft.id, { ...offer, published: true, imageData: undefined }))
  assert.equal(published.published, true)
  assert.equal((await get(published.imageUrl.slice(7), {})).status, 302)
  assert.equal((await change('DELETE', '/admin/offers/' + draft.id)).status, 204)
  assert.equal((await get('/special-offers/' + draft.id, {})).status, 404)

  const inquiryId = randomUUID()
  const enquiry = { name: 'Fixture customer', email: 'fixture@example.invalid', subject: 'Fixture question', message: 'A test enquiry.' }
  const headers = { Origin: origin, 'X-Inquiry-Request': '1', 'X-Captcha-Token': 'inquiry-fixture', 'Idempotency-Key': inquiryId }
  assert.equal((await change('POST', '/inquiries', enquiry, { ...headers, Origin: 'https://other.example.invalid' })).status, 403)
  assert.equal((await change('POST', '/inquiries', enquiry, headers)).status, 201)
  assert.equal((await change('POST', '/inquiries', enquiry, headers)).status, 200)
  assert.equal((await data(await get('/admin/inquiries')))[0].id, inquiryId)
  assert.equal((await change('PATCH', '/admin/inquiries/' + inquiryId, { status: 'Resolved' })).status, 200)
  assert.equal(await db.customerEnquiry.count(), 1)
  // Audit R3-2: a customer's words are read-only; only an admin-created enquiry takes content edits.
  assert.equal((await data(await get('/admin/inquiries')))[0].source, 'contact')
  const rewrite = await change('PATCH', '/admin/inquiries/' + inquiryId, { ...enquiry, message: 'Rewritten words' })
  assert.equal(rewrite.status, 409)
  assert.deepEqual((await rewrite.json()).error, { code: 'ENQUIRY_READ_ONLY', message: "Customer enquiries can't be edited. Change the status instead." })
  assert.equal((await db.customerEnquiry.findUniqueOrThrow({ where: { id: inquiryId } })).message, enquiry.message)
  assert.equal((await change('POST', '/admin/inquiries', enquiry, { ...staff, 'Idempotency-Key': inquiryId })).status, 409)
  assert.equal((await change('POST', '/admin/inquiries', enquiry, customer)).status, 403)
  const manualHeaders = { ...staff, 'Idempotency-Key': randomUUID() }
  const manual = await change('POST', '/admin/inquiries', enquiry, manualHeaders)
  assert.equal(manual.status, 201)
  const { id: manualId, source } = await data(manual)
  assert.equal(source, 'admin')
  assert.equal((await data(await change('POST', '/admin/inquiries', enquiry, manualHeaders))).id, manualId)
  assert.equal((await change('POST', '/admin/inquiries', { ...enquiry, subject: 'Changed fixture' }, manualHeaders)).status, 409)
  const manualPath = '/admin/inquiries/' + manualId
  const edited = await data(await change('PATCH', manualPath, { ...enquiry, message: 'Updated fixture' }))
  assert.deepEqual([edited.message, edited.source], ['Updated fixture', 'admin'])
  assert.equal((await data(await change('PATCH', manualPath, { status: 'In review' }))).status, 'In review')
  const editAudit = await db.adminAuditEvent.findMany({ where: { action: 'Enquiry edited' }, select: { reference: true, detail: true } })
  assert.deepEqual(editAudit, [{ reference: manualId, detail: null }])
  assert.equal((await change('DELETE', manualPath)).status, 200)
  assert.equal((await data(await get('/admin/inquiries?archived=1')))[0].id, manualId)
  assert.equal((await change('POST', manualPath + '/restore', undefined, customer)).status, 403)
  assert.equal((await change('POST', manualPath + '/restore')).status, 204)
  const list = await get('/admin/orders')
  assert.deepEqual(await data(list), [])
  assert.match(list.headers.get('cache-control'), /no-store/)
  const { id: customerId } = await db.customer.findUniqueOrThrow({ where: { firebaseUid: shopper } })
  const dispatchDate = new Date('2026-12-04')
  const order = await db.commerceOrder.create({ data: {
    customerId, idempotencyKey: randomUUID(), intentHash: '0'.repeat(64), dispatchDate, deliverySlot: 'morning',
    deliveryAddress: { recipient: 'Fixture holder', pincode: '600001', contact: '+919000099991', giftMessage: '', receiverContact: '+919000099992', whatsappChecked: true },
    subtotalPaise: 18000, deliveryPaise: 5000, totalPaise: 23000,
    heldUntil: new Date(Date.now() + 60000), expiresAt: new Date(Date.now() + 120000),
    lines: { create: { variantId: variant, sku: row.variants[0].sku, productName: product.name, weightGrams: 250,
      quantity: 2, unitPricePaise: 9000, lineTotalPaise: 18000 } },
  } })
  assert.equal((await change('PUT', '/admin/inventory/' + variant, { date: '2026-12-04', stock: 1 })).status, 409)
  assert.equal((await data(await get('/admin/orders?state=UNPAID&q=600001')))[0].reference, order.id)
  // A gift is found by the receiver's phone too, and shows both phones and that the buyer's was checked.
  const [gift] = await data(await get('/admin/orders?q=9000099992'))
  assert.deepEqual([gift.reference, gift.quote.customer.contact, gift.quote.customer.receiverContact, gift.quote.customer.whatsappChecked],
    [order.id, '+919000099991', '+919000099992', true])
  assert.equal((await data(await get('/admin/orders/' + order.id))).whatsapp, null, 'null means only: not opted in')
  await db.commerceOrder.update({ where: { id: order.id }, data: { whatsappOptInAt: new Date(), whatsappOptInLabel: 'wa-v1' } })
  assert.deepEqual((await data(await get('/admin/orders/' + order.id))).whatsapp, { state: 'QUEUED', lastError: null },
    'an opted-in unpaid order with no row yet reads QUEUED (the admin shows Waiting)')
  await db.commerceOrder.update({ where: { id: order.id }, data: {
    notifications: { create: { channel: 'WHATSAPP', state: 'FAILED', lastError: 'INVALID_NUMBER', nextAttemptAt: new Date() } } } })
  assert.deepEqual((await data(await get('/admin/orders/' + order.id))).whatsapp, { state: 'FAILED', lastError: 'INVALID_NUMBER' })
  // An opted-in order with no row reads Waiting only while a message can still come, by the sender's 24 h rule.
  const hour = 3_600_000
  const optedIn = async ({ paymentState = 'UNPAID', paidAgo = 0, expired = false } = {}) => {
    const created = Date.now() - (expired ? 26 * hour : 60_000)
    const placed = await db.commerceOrder.create({ data: {
      customerId, idempotencyKey: randomUUID(), intentHash: '0'.repeat(64), dispatchDate, deliverySlot: 'morning',
      deliveryAddress: { recipient: 'Fixture holder', pincode: '600001' }, subtotalPaise: 18000, deliveryPaise: 5000, totalPaise: 23000,
      createdAt: new Date(created), heldUntil: new Date(created + 15 * 60_000), expiresAt: new Date(created + 30 * 60_000),
      paymentState, paidAt: paymentState === 'PAID' ? new Date(Date.now() - paidAgo) : null,
      whatsappOptInAt: new Date(created), whatsappOptInLabel: 'wa-v1',
    } })
    return (await data(await get('/admin/orders/' + placed.id))).whatsapp
  }
  const waiting = { state: 'QUEUED', lastError: null }
  assert.deepEqual(await optedIn(), waiting, 'unpaid and not expired')
  assert.deepEqual(await optedIn({ paymentState: 'PAYMENT_REVIEW', expired: true }), waiting, 'in payment review')
  assert.deepEqual(await optedIn({ paymentState: 'PAID', paidAgo: 23 * hour, expired: true }), waiting, 'paid within 24 h')
  assert.deepEqual(await optedIn({ expired: true }), { state: 'FAILED', lastError: 'NOT_ELIGIBLE' }, 'unpaid and expired')
  assert.deepEqual(await optedIn({ paymentState: 'PAID', paidAgo: 25 * hour, expired: true }), { state: 'FAILED', lastError: 'GAVE_UP' },
    'paid more than 24 h ago')
  const orderPath = '/admin/orders/' + order.id
  const stockPath = '/admin/inventory/' + variant + '?date=2026-12-04'
  assert.equal((await change('DELETE', stockPath, undefined, customer)).status, 403)
  assert.equal((await change('DELETE', stockPath)).status, 409)
  assert.equal((await data(await get(orderPath))).quote.lines[0].quantity, 2)
  assert.equal((await change('PATCH', orderPath, { note: 'Fixture internal note', paymentState: 'PAID' })).status, 400)
  assert.equal((await change('PATCH', orderPath, { note: 'Fixture internal note' }, customer)).status, 403)
  assert.equal((await change('PATCH', orderPath, { note: 'Fixture internal note' })).status, 200)
  assert.equal((await data(await get(orderPath))).adminNote, 'Fixture internal note')
  assert.equal((await data(await change('DELETE', '/admin/orders/' + order.id))).archived, 1)
  assert.equal((await get('/admin/orders/' + order.id)).status, 404)
  assert.equal(await db.commerceOrder.count({ where: { id: order.id } }), 1)
  assert.equal((await data(await get('/admin/orders?archived=1')))[0].reference, order.id)
  assert.equal((await change('POST', orderPath + '/restore')).status, 204)
  const past = Date.now()
  await db.commerceOrder.update({ where: { id: order.id }, data: {
    createdAt: new Date(past - 2000), heldUntil: new Date(past - 1000),
  } })
  assert.equal((await change('DELETE', stockPath)).status, 204)
  assert.equal((await data(await get('/admin/inventory?date=2026-12-04'))).find(item => item.id === variant).stock, null)
  const report = await data(await get('/admin/analytics'))
  assert.equal(typeof report.sales.revenuePaise, 'number')
  assert.equal(report.salesAreTest, true)
  assert.equal(report.activeProducts, 1)
  assert.equal(report.openEnquiries, 1)
  const entries = (await data(await get('/admin/audit'))).events
  assert.ok(entries.some(item => item.action === 'Offer edited' && item.actor === owner && item.requestId))
  assert.ok(entries.some(item => item.action === 'Inventory edited'))
  assert.ok(!JSON.stringify(entries).includes(enquiry.email))
  assert.ok(!JSON.stringify(entries).includes('Fixture internal note'))
  assert.ok(entries.some(item => item.action === 'Order note saved' && item.reference === order.id))
  const cookie = staff.Cookie.split('=')[1]
  const hash = createHash('sha256').update(cookie).digest('hex')
  await redis.pExpire('sks:auth:session:' + hash, 1)
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal((await get('/admin/products')).status, 403)
  const refreshed = await signIn('admin')
  revokeDuringUpload = true
  assert.equal((await change('PATCH', '/admin/products/' + row.id, {
    ...product, name: 'Do not commit', image: undefined, imageData: 'data:image/png;base64,' + fixtureImage.toString('base64'),
  }, refreshed)).status, 403)
  assert.equal((await db.product.findUniqueOrThrow({ where: { id: row.id } })).name, product.name)
  assert.equal((await get('/admin/products', refreshed)).status, 403)
  assert.equal((await get('/admin/products')).status, 403)
})

test('catalog reconciliation dry-run, atomic seed, rerun and field conflicts', async t => {
  const connectionString = new URL(process.env.SKS_CATALOG_PARITY_TEST_DATABASE_URL)
  assert.equal(connectionString.hostname, '127.0.0.1')
  assert.match(connectionString.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: connectionString.href }) })
  t.after(() => db.$disconnect())
  const category = { name: 'Fixture sweets', slug: 'fixture-sweets' }
  const row = { id: 22, slug: 'fixture-laddu', name: 'Fixture Laddu', description: 'Fixture', category: category.name,
    categorySlug: category.slug, image: 'https://res.cloudinary.com/fixture/image/upload/fixture.webp', bestSeller: false,
    variants: ['250g', '500g', '1kg'].map((weight, i) => ({ weight, pricePaise: 18000 + i * 6000, sku: 'KS-22-' + weight })) }
  const snapshot = { source: 'https://srikanagadharasweets.vercel.app', categories: [category], products: [row] }
  const dry = await reconcileCatalog(db, snapshot, 'fixture')
  assert.equal(dry.missingProducts, 1)
  assert.equal(await db.product.count(), 0)
  assert.equal((await reconcileCatalog(db, snapshot, 'fixture', true)).applied, true)
  assert.equal((await reconcileCatalog(db, snapshot, 'fixture', true)).matchedProducts, 1)
  const modified = structuredClone(snapshot)
  modified.products[0].variants[0].pricePaise = 1
  const conflict = await reconcileCatalog(db, modified, 'fixture', true)
  assert.equal(conflict.applied, false)
  assert.deepEqual(conflict.conflicts, [{ target: 'product 22', fields: ['variants'] }])
  assert.equal((await db.productVariant.findUniqueOrThrow({ where: { sku: 'KS-22-250g' } })).pricePaise, 18000)
})

test('admins edit the announcement bar with a version check; the public list never shows who saved it', async t => {
  const connectionString = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
  assert.equal(connectionString.hostname, '127.0.0.1')
  assert.match(connectionString.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const redisUrl = new URL(process.env.SKS_RATE_LIMIT_TEST_REDIS_URL)
  assert.equal(redisUrl.hostname, '127.0.0.1')
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: connectionString.href }) })
  const redis = createClient({ url: redisUrl.href })
  const owner = 'admin-fixture-' + randomUUID()
  const shopper = 'customer-fixture-' + randomUUID()
  const store = foundationSpecialOfferStore(db)
  const catalog = catalogDatabase(':memory:', store)
  t.after(async () => { if (redis.isOpen) redis.destroy(); await db.$disconnect(); catalog.close() })
  await redis.connect()
  await db.administrator.create({ data: { firebaseUid: owner } })
  await db.announcementBar.deleteMany() // the disposable database may hold an earlier run's row
  const origin = 'https://store.example.invalid'
  const session = identityRoutes({ ...firebaseIdentity(db, redis, 'fixture-admin', undefined, true),
    async allowSignIn() { return true }, recordFailedSignIn: async () => {}, // this test covers the announcement guards, not the sign-in limit
    async verify(token) {
      const uid = token === 'known-admin-token-fixture' ? owner : token === 'known-customer-token-fixture' ? shopper : null
      return uid && { uid, provider: 'google.com', authTime: Math.floor(Date.now() / 1000), emailVerified: true, mfa: false }
    },
    async account() { return { disabled: false, validAfter: 0 } },
  }, { authOrigin: origin, secure: true, captcha: { siteKey: 'fixture', async verify(token) { return token === 'fixture' } } })
  const server = createApp(240, catalog, false, undefined, async () => true, session.router, postgresCatalog(db),
    undefined, undefined, undefined, false, session.customerOnly, undefined, false, undefined,
    { admin: postgresAdminRoutes(db, store, session.adminOnly), enquiries: postgresEnquiries(db), origin },
    announcementStore(db)).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  async function signIn(intent) {
    const r = await fetch(base + '/auth/session', { method: 'POST', headers: { Origin: origin, 'X-SKS-Auth': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ intent, idToken: 'known-' + intent + '-token-fixture', captchaToken: 'fixture' }) })
    assert.equal(r.status, 200)
    return { Cookie: r.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': (await r.json()).data.csrfToken, Origin: origin, 'X-SKS-Auth': '1' }
  }
  const staff = await signIn('admin')
  const customer = await signIn('customer')
  const put = (body, headers = staff) => fetch(base + '/admin/announcements', { method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) })
  const admin = async (headers = staff) => {
    const r = await fetch(base + '/admin/announcements', { headers, cache: 'no-store' })
    return [r.status, r.headers.get('cache-control'), r.status === 200 ? (await r.json()).data : (await r.json()).error.code]
  }
  const shown = async () => (await (await fetch(base + '/announcements')).json()).data
  const saves = () => db.adminAuditEvent.count({ where: { action: 'Announcement bar saved', actor: owner } })

  // Never saved: the defaults, version 0.
  assert.deepEqual(await admin(), [200, 'no-store', { messages: [...defaultAnnouncements], version: 0, updatedAt: null }])
  assert.deepEqual(await shown(), { messages: [...defaultAnnouncements] })

  // The first save stores the trimmed list as version 1 and writes one audit event.
  const first = await put({ messages: ['  Diwali boxes are here  ', '<b>hi</b>'], version: 0 })
  assert.equal(first.status, 200)
  const saved = (await first.json()).data
  assert.deepEqual([saved.messages, saved.version], [['Diwali boxes are here', '<b>hi</b>'], 1])
  assert.ok(!Number.isNaN(Date.parse(saved.updatedAt)))
  assert.deepEqual(await admin(), [200, 'no-store', saved])
  const publicResponse = await fetch(base + '/announcements')
  assert.equal(publicResponse.headers.get('cache-control'), 'public, max-age=60')
  const publicBody = await publicResponse.text()
  assert.deepEqual(JSON.parse(publicBody), { data: { messages: ['Diwali boxes are here', '<b>hi</b>'] } })
  assert.ok(!publicBody.includes(owner))
  assert.equal(await saves(), 1)

  // A stale version, or a second first save, is refused and changes nothing.
  for (const version of [0, 2]) {
    const stale = await put({ messages: ['Someone else'], version })
    assert.deepEqual([stale.status, (await stale.json()).error.code], [409, 'ANNOUNCEMENTS_CHANGED'])
  }
  assert.deepEqual((await admin())[2], saved)

  // Invalid lists get 400 INVALID_INPUT and change nothing, U+2028 and a lone surrogate included.
  for (const messages of [[], Array(9).fill('a'), ['x'.repeat(91)], ['a\nb'], ['a\u2028b'], ['a\ud800b'], ['a\u0007b'], [42], ['   ']]) {
    const refused = await put({ messages, version: 1 })
    assert.deepEqual([refused.status, (await refused.json()).error.code], [400, 'INVALID_INPUT'], JSON.stringify(messages))
  }
  // R6-1: version + 1 must fit the INTEGER column, so the top version is refused before any write (it was a 500).
  const overflow = await put({ messages: ['a'], version: 2_147_483_647 })
  assert.deepEqual([overflow.status, (await overflow.json()).error.code], [400, 'INVALID_INPUT'])
  for (const body of ['{"messages":["a"],"version":1,"extra":true}', '{"messages":["a"]}', 'not json',
    JSON.stringify({ messages: Array(8).fill('é'.repeat(90)), version: 1, pad: 'x'.repeat(4096) })]) {
    const refused = await put(body)
    assert.equal((await refused.json()).error.code, 'INVALID_INPUT', body.slice(0, 40))
  }
  assert.equal((await put(JSON.stringify({ messages: ['a'], version: 1, pad: 'x'.repeat(4096) }))).status, 413)

  // Writes are refused, as for offers, without an admin session, from another origin or without the CSRF token.
  for (const headers of [{}, customer, { ...staff, Origin: 'https://other.example.invalid' }, { ...staff, 'X-CSRF-Token': 'invalid' }]) {
    assert.equal((await put({ messages: ['Refused'], version: 1 }, headers)).status, 403)
  }
  assert.deepEqual((await admin({}))[0], 403)

  // The number for new order messages: the same guards, one saved row, and only its last 4 digits in the audit event.
  t.after(() => db.orderAlert.deleteMany({}))
  const phone = '+919876543210'
  const alert = (body, headers = staff) => fetch(base + '/admin/order-alert', { headers: { ...headers, 'Content-Type': 'application/json' },
    ...(body && { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) }) })
  const answer = async response => { const body = await response.json(); return [response.status, body.data ?? body.error.code] }
  assert.deepEqual(await answer(await alert()), [200, { phone: null, version: 0, whatsappOn: false }])
  assert.deepEqual(await answer(await alert({ phone, version: 0 })), [200, { phone, version: 1, whatsappOn: false }])
  for (const version of [0, 2]) assert.deepEqual(await answer(await alert({ phone: null, version })), [409, 'ORDER_ALERT_CHANGED'])
  for (const wrong of ['', '9876543210', '+915876543210', '+91987654321', '+9198765432101', '+6591234567', phone + '\n', 9876543210]) {
    assert.deepEqual(await answer(await alert({ phone: wrong, version: 1 })), [400, 'INVALID_INPUT'], String(wrong))
  }
  for (const wrong of ['not json', '{"version":1}', JSON.stringify({ phone, version: 1, extra: true }), JSON.stringify({ phone, version: 2_147_483_647 })]) {
    assert.deepEqual(await answer(await alert(wrong)), [400, 'INVALID_INPUT'], wrong)
  }
  for (const headers of [{}, customer, { ...staff, Origin: 'https://other.example.invalid' }, { ...staff, 'X-CSRF-Token': 'invalid' }]) {
    assert.equal((await alert({ phone: null, version: 1 }, headers)).status, 403)
  }
  for (const headers of [{}, customer]) assert.equal((await alert(undefined, headers)).status, 403)
  assert.deepEqual(await answer(await alert()), [200, { phone, version: 1, whatsappOn: false }])
  assert.deepEqual(await answer(await alert({ phone: null, version: 1 })), [200, { phone: null, version: 2, whatsappOn: false }])
  assert.deepEqual((await db.adminAuditEvent.findMany({ where: { action: 'New order message number saved', actor: owner }, orderBy: { occurredAt: 'asc' } }))
    .map(event => event.detail), ['number ending 3210', 'no number'])
  assert.deepEqual((await admin())[2], saved)
  assert.equal(await saves(), 1)

  // The next save names version 1; two racing first saves on an empty table give one 200 and one 409.
  const second = await put({ messages: Array.from({ length: 8 }, (_, i) => 'Message ' + (i + 1)), version: 1 })
  assert.deepEqual([second.status, (await second.json()).data.version], [200, 2])
  await db.announcementBar.deleteMany()
  const racing = await Promise.all([put({ messages: ['One'], version: 0 }), put({ messages: ['Two'], version: 0 })])
  assert.deepEqual(racing.map(r => r.status).sort(), [200, 409])
  assert.equal((await admin())[2].version, 1)
  assert.equal(await saves(), 3)
})

// docs/category-management-spec.md: add, rename, delete and restore categories, and set or remove their pictures. The
// uploader is a stub; tests never call Cloudinary.
test('admins add, rename, delete and restore categories and change their pictures', async t => {
  const connectionString = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
  assert.equal(connectionString.hostname, '127.0.0.1')
  assert.match(connectionString.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const redisUrl = new URL(process.env.SKS_RATE_LIMIT_TEST_REDIS_URL)
  assert.equal(redisUrl.hostname, '127.0.0.1')
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: connectionString.href }) })
  const redis = createClient({ url: redisUrl.href })
  const owner = 'admin-category-' + randomUUID()
  const store = foundationSpecialOfferStore(db)
  const catalog = catalogDatabase(':memory:', store)
  t.after(async () => { if (redis.isOpen) redis.destroy(); await db.$disconnect(); catalog.close() })
  const priorCloud = process.env.CLOUDINARY_CLOUD_NAME
  process.env.CLOUDINARY_CLOUD_NAME = 'fixture'
  t.after(() => { if (priorCloud === undefined) delete process.env.CLOUDINARY_CLOUD_NAME; else process.env.CLOUDINARY_CLOUD_NAME = priorCloud })
  await redis.connect()
  await db.administrator.create({ data: { firebaseUid: owner } })
  const origin = 'https://store.example.invalid'
  const services = firebaseIdentity(db, redis, 'fixture-category', undefined, true)
  const session = identityRoutes({ ...services,
    async verify(token) {
      return token === 'known-admin-token-fixture' &&
        { uid: owner, provider: 'google.com', authTime: Math.floor(Date.now() / 1000), emailVerified: true, mfa: false }
    },
    async account() { return { disabled: false, validAfter: 0 } },
  }, { authOrigin: origin, secure: true, captcha: { siteKey: 'fixture', async verify(token) { return token === 'fixture' } } })
  const uploads = []
  let revokeDuringUpload = false
  const media = adminMedia(async file => {
    uploads.push(file)
    if (revokeDuringUpload) await db.administrator.update({ where: { firebaseUid: owner }, data: { revokedAt: new Date() } })
    return { id: String(uploads.length), url: 'https://res.cloudinary.com/fixture/image/upload/category-' + uploads.length + '.webp' }
  }, async () => { throw new Error('no downloads') }, async () => true)
  const server = createApp(240, catalog, false, undefined, async () => true, session.router, postgresCatalog(db),
    undefined, undefined, undefined, false, session.customerOnly, undefined, false,
    { captcha: { siteKey: 'fixture', async verify() { return false } } },
    { admin: postgresAdminRoutes(db, store, session.adminOnly, media), enquiries: postgresEnquiries(db), origin }).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  const signedIn = await fetch(base + '/auth/session', { method: 'POST', headers: { Origin: origin, 'X-SKS-Auth': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ intent: 'admin', idToken: 'known-admin-token-fixture', captchaToken: 'fixture' }) })
  assert.equal(signedIn.status, 200)
  const staff = { Cookie: signedIn.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': (await signedIn.json()).data.csrfToken,
    Origin: origin, 'X-SKS-Auth': '1' }
  const send = (method, path, body, headers = staff) => fetch(base + path, { method, headers: {
    ...headers, ...(body !== undefined && { 'Content-Type': 'application/json' }),
  }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) })
  const read = async response => ({ status: response.status, body: response.status === 204 ? undefined : await response.json() })
  const adminList = async () => (await (await send('GET', '/admin/categories')).json()).data
  const publicList = async () => (await (await fetch(base + '/categories')).json()).data
  const actions = async action => db.adminAuditEvent.count({ where: { actor: owner, action } })
  const png = await sharp({ create: { width: 24, height: 12, channels: 3, background: '#c0392b' } }).png().toBuffer()
  const picture = (bytes = png, mime = 'image/png') => ({ imageData: 'data:' + mime + ';base64,' + bytes.toString('base64') })
  const hero = '/brand/indian-sweets-hero.webp'

  // Add and list: image is the shop's picture; customImage says whether an admin picture is set.
  assert.equal((await send('POST', '/admin/categories', { name: 'Kaju Specials' })).status, 201)
  assert.deepEqual((await adminList()).find(item => item.slug === 'kaju-specials'),
    { name: 'Kaju Specials', slug: 'kaju-specials', image: hero, customImage: false })

  // Refused without a session, and without the CSRF header, before anything changes or uploads.
  assert.equal((await send('GET', '/admin/categories', undefined, { Origin: origin, 'X-SKS-Auth': '1' })).status, 403)
  for (const headers of [{ Origin: origin, 'X-SKS-Auth': '1' }, { ...staff, 'X-CSRF-Token': 'invalid' }]) {
    assert.equal((await send('PUT', '/admin/categories/kaju-specials/image', picture(), headers)).status, 403)
    assert.equal((await send('DELETE', '/admin/categories/kaju-specials/image', undefined, headers)).status, 403)
    assert.equal((await send('DELETE', '/admin/categories/kaju-specials', undefined, headers)).status, 403)
  }
  assert.equal(uploads.length, 0)

  // Set and replace a picture.
  const set = await read(await send('PUT', '/admin/categories/kaju-specials/image', picture()))
  assert.equal(set.status, 200)
  assert.deepEqual(set.body.data, { slug: 'kaju-specials', name: 'Kaju Specials',
    image: 'https://res.cloudinary.com/fixture/image/upload/category-1.webp', customImage: true })
  assert.deepEqual([uploads.length, uploads[0].mime], [1, 'image/webp'], 'normalized to WebP before upload')
  const replaced = await read(await send('PUT', '/admin/categories/kaju-specials/image', picture()))
  assert.equal(replaced.body.data.image, 'https://res.cloudinary.com/fixture/image/upload/category-2.webp')
  assert.equal((await publicList()).find(item => item.slug === 'kaju-specials').image, replaced.body.data.image)
  assert.equal(await actions('Category picture changed'), 2)

  // Refused pictures upload nothing: not an image, over 2 MB, a type that doesn't match, an extra field, a bad slug.
  const invalidImage = { error: { code: 'INVALID_IMAGE', message: 'Use a JPEG, PNG or WebP picture up to 2 MB.' } }
  const oversized = Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024)])
  for (const body of [picture(Buffer.from('not a picture at all, just text')), picture(oversized), picture(png, 'image/jpeg'),
    { imageData: 'https://res.cloudinary.com/fixture/image/upload/category-1.webp' }, picture(png, 'image/gif')]) {
    const refused = await read(await send('PUT', '/admin/categories/kaju-specials/image', body))
    assert.deepEqual([refused.status, refused.body.error], [400, invalidImage.error], body.imageData.slice(0, 30))
  }
  assert.equal((await send('PUT', '/admin/categories/kaju-specials/image', { ...picture(), name: 'x' })).status, 400)
  assert.equal((await read(await send('PUT', '/admin/categories/Kaju_Specials/image', picture()))).body.error.code, 'INVALID_INPUT')
  assert.equal((await send('PUT', '/admin/categories/kaju-specials/image', '{"imageData":"' + 'A'.repeat(3 * 1024 * 1024) + '"}')).status, 413)
  assert.equal(uploads.length, 2)

  // An unknown category is a 404 before any upload.
  const unknown = await read(await send('PUT', '/admin/categories/no-such-category/image', picture()))
  assert.deepEqual([unknown.status, unknown.body.error.code, uploads.length], [404, 'NOT_FOUND', 2])

  // A category named after an Object member works like any other (rule 7).
  assert.equal((await send('POST', '/admin/categories', { name: 'Constructor' })).status, 201)
  assert.equal((await adminList()).find(item => item.slug === 'constructor').image, hero)
  assert.equal((await send('PUT', '/admin/categories/constructor/image', picture())).status, 200)
  assert.equal((await publicList()).find(item => item.slug === 'constructor').image, 'https://res.cloudinary.com/fixture/image/upload/category-3.webp')

  // Remove the picture: back to the built-in or default one; repeating it is safe and audits once.
  await db.category.upsert({ where: { slug: 'gift-boxes' }, update: { active: true }, create: { name: 'Gift Boxes', slug: 'gift-boxes' } })
  assert.equal((await send('PUT', '/admin/categories/gift-boxes/image', picture())).status, 200)
  for (let attempt = 0; attempt < 2; attempt++) {
    const removed = await read(await send('DELETE', '/admin/categories/gift-boxes/image'))
    assert.deepEqual([removed.status, removed.body.data], [200, { slug: 'gift-boxes', name: 'Gift Boxes', image: '/brand/sweetbox.webp', customImage: false }])
  }
  assert.equal((await publicList()).find(item => item.slug === 'gift-boxes').image, '/brand/sweetbox.webp')
  assert.equal(await actions('Category picture removed'), 1)
  assert.equal((await send('DELETE', '/admin/categories/no-such-category/image')).status, 404)

  // A revoked admin's upload lands nowhere.
  revokeDuringUpload = true
  assert.equal((await send('PUT', '/admin/categories/constructor/image', picture())).status, 403)
  revokeDuringUpload = false
  await db.administrator.update({ where: { firebaseUid: owner }, data: { revokedAt: null } })
  assert.equal((await db.category.findUniqueOrThrow({ where: { slug: 'constructor' } })).imageObjectKey,
    'https://res.cloudinary.com/fixture/image/upload/category-3.webp')
  const again = await fetch(base + '/auth/session', { method: 'POST', headers: { Origin: origin, 'X-SKS-Auth': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ intent: 'admin', idToken: 'known-admin-token-fixture', captchaToken: 'fixture' }) })
  Object.assign(staff, { Cookie: again.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': (await again.json()).data.csrfToken })

  // Delete: refused while an active product uses it; archived products don't count.
  const category = await db.category.findUniqueOrThrow({ where: { slug: 'kaju-specials' } })
  const laddu = await db.product.create({ data: { slug: 'kaju-category-laddu', name: 'Kaju category laddu', description: 'Fixture', categoryId: category.id } })
  const inUse = await read(await send('DELETE', '/admin/categories/kaju-specials'))
  assert.deepEqual([inUse.status, inUse.body.error], [409, { code: 'CATEGORY_IN_USE', message: "Move or archive this category's products first." }])
  await db.product.update({ where: { id: laddu.id }, data: { active: false } })
  assert.equal((await send('DELETE', '/admin/categories/kaju-specials')).status, 204)
  for (const slug of ['kaju-specials', 'no-such-category']) {
    assert.equal((await read(await send('DELETE', '/admin/categories/' + slug))).body.error.code, 'NOT_FOUND', slug)
  }
  assert.equal((await send('DELETE', '/admin/categories/Kaju_Specials')).status, 400)
  assert.equal((await adminList()).some(item => item.slug === 'kaju-specials'), false)
  assert.equal((await publicList()).some(item => item.slug === 'kaju-specials'), false)
  assert.equal((await send('PUT', '/admin/categories/kaju-specials/image', picture())).status, 404)
  assert.equal((await send('PATCH', '/admin/categories/kaju-specials', { name: 'Kaju Again' })).status, 404)
  assert.equal(uploads.length, 5, 'no upload for a deleted category; the revoked attempt was the fifth')

  // Name checks count active categories only: another category may take the deleted one's name.
  assert.equal((await send('PATCH', '/admin/categories/constructor', { name: 'kaju specials' })).status, 200)
  assert.equal((await send('PATCH', '/admin/categories/constructor', { name: 'Constructor' })).status, 200)

  // Adding the deleted category's name again restores it with the typed name and its old picture (rule 4).
  const restored = await read(await send('POST', '/admin/categories', { name: 'KAJU specials' }))
  assert.deepEqual([restored.status, restored.body.data], [201, { name: 'KAJU specials', slug: 'kaju-specials' }])
  assert.deepEqual((await adminList()).find(item => item.slug === 'kaju-specials'), { name: 'KAJU specials', slug: 'kaju-specials',
    image: 'https://res.cloudinary.com/fixture/image/upload/category-2.webp', customImage: true })
  assert.equal((await send('POST', '/admin/categories', { name: 'Kaju Specials' })).status, 409, 'an active match is still a conflict')
  assert.deepEqual(await Promise.all(['Category deleted', 'Category restored', 'Category created'].map(actions)), [1, 1, 2])
  const audit = await db.adminAuditEvent.findMany({ where: { actor: owner, action: { startsWith: 'Category' } }, select: { reference: true } })
  assert.ok(audit.every(row => /^[a-z0-9-]+$/.test(row.reference)), 'audit rows name the slug only')
})

// The category picture column is additive: on a fresh schema, and on one at the previous migration with rows in it.
test('the category picture migration applies to a fresh database and to one at the previous migration', async t => {
  const { default: pg } = await import('pg')
  const { readdir, readFile } = await import('node:fs/promises')
  const url = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
  assert.equal(url.hostname, '127.0.0.1')
  const folder = new URL('./prisma/migrations/', import.meta.url)
  const revisions = (await readdir(folder, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name <= '20261210000100_category_image').map(entry => entry.name).sort()
  assert.equal(revisions.at(-1), '20261210000100_category_image')
  const sql = revision => readFile(new URL(revision + '/migration.sql', folder), 'utf8')
  const column = client => client.query(`SELECT data_type, character_maximum_length, is_nullable FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'Category' AND column_name = 'imageObjectKey'`)
  for (const previous of [false, true]) {
    const schema = 'category_image_' + randomUUID().replaceAll('-', '')
    const client = new pg.Client({ connectionString: url.href, options: '-c search_path=' + schema })
    await client.connect()
    t.after(async () => { try { await client.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE') } finally { await client.end() } })
    await client.query('CREATE SCHEMA "' + schema + '"')
    for (const revision of revisions.slice(0, -1)) await client.query(await sql(revision))
    if (previous) {
      assert.equal((await column(client)).rowCount, 0)
      await client.query(`INSERT INTO "Category" ("slug", "name") VALUES ('fixture-before', 'Fixture before')`)
    }
    await client.query(await sql(revisions.at(-1)))
    assert.deepEqual((await column(client)).rows, [{ data_type: 'character varying', character_maximum_length: 512, is_nullable: 'YES' }])
    if (previous) {
      assert.deepEqual((await client.query(`SELECT "name", "imageObjectKey" FROM "Category" WHERE "slug" = 'fixture-before'`)).rows,
        [{ name: 'Fixture before', imageObjectKey: null }])
    }
  }
})

test('the owner price list migration sets the 12 listed products and keeps every other price', async t => {
  const { default: pg } = await import('pg')
  const { readdir, readFile } = await import('node:fs/promises')
  const url = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
  assert.equal(url.hostname, '127.0.0.1')
  const folder = new URL('./prisma/migrations/', import.meta.url)
  const change = '20261210000200_owner_prices'
  const sql = revision => readFile(new URL(revision + '/migration.sql', folder), 'utf8')
  const previous = (await readdir(folder, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name < change).map(entry => entry.name).sort()
  const schema = 'owner_prices_' + randomUUID().replaceAll('-', '')
  const client = new pg.Client({ connectionString: url.href, options: '-c search_path=' + schema })
  await client.connect()
  t.after(async () => { try { await client.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE') } finally { await client.end() } })
  await client.query('CREATE SCHEMA "' + schema + '"')
  for (const revision of previous) await client.query(await sql(revision))
  // The live catalog before the change: rupees for 250 g, 500 g and 1 kg.
  const before = {
    'mysore-pak': [150, 350, 680], 'kaju-katli': [260, 510, 990], laddu: [160, 310, 600], baatusha: [150, 290, 560],
    chandrakala: [180, 350, 680], suryakala: [180, 350, 680], 'khoya-samosa': [200, 390, 760], 'milk-cake': [190, 370, 720],
    kalakand: [210, 410, 800], halwa: [160, 310, 600], 'kaju-roll': [280, 550, 1080], 'makhan-bada': [170, 330, 640],
    sonpapdi: [140, 270, 520], 'special-laddoo': [220, 430, 840], 'dry-fruit-halwa': [290, 570, 1120], 'ghee-mysore-pak': [240, 470, 920],
  }
  const { rows: [category] } = await client.query(`INSERT INTO "Category" ("slug", "name") VALUES ('fixture-prices', 'Fixture prices') RETURNING "id"`)
  for (const [slug, prices] of Object.entries(before)) {
    const { rows: [product] } = await client.query(`INSERT INTO "Product" ("slug", "categoryId", "name", "description", "updatedAt")
      VALUES ($1, $2, $1, 'Fixture', CURRENT_TIMESTAMP) RETURNING "id"`, [slug, category.id])
    for (const [i, grams] of [250, 500, 1000].entries()) {
      await client.query('INSERT INTO "ProductVariant" ("productId", "sku", "weightGrams", "pricePaise") VALUES ($1, $2, $3, $4)',
        [product.id, slug + '-' + grams, grams, prices[i] * 100])
    }
  }
  await client.query(await sql(change))
  const after = {}
  for (const row of (await client.query(`SELECT p."slug", v."pricePaise" FROM "ProductVariant" v
    JOIN "Product" p ON p."id" = v."productId" ORDER BY p."slug", v."weightGrams"`)).rows) (after[row.slug] ??= []).push(row.pricePaise / 100)
  // The owner's list of 10 Dec 2026, GST included. Halwa, Sonpapdi, Special Laddoo and Ghee Mysore Pak were not on it.
  const sweet = [160, 300, 600], milk = [200, 400, 750], cashew = [310, 600, 1200]
  assert.deepEqual(after, {
    ...before, 'makhan-bada': sweet, baatusha: sweet, suryakala: sweet, chandrakala: sweet, 'mysore-pak': sweet, laddu: sweet,
    'milk-cake': milk, kalakand: milk, 'khoya-samosa': sweet, 'dry-fruit-halwa': sweet, 'kaju-katli': cashew, 'kaju-roll': cashew,
  })
})

// docs/delivery-charges-spec.md: any active admin sets each zone's charge and days, with the announcement bar's guards.
test('admins open, change and close delivery zones with a version check and one audit row per change', async t => {
  const connectionString = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
  assert.equal(connectionString.hostname, '127.0.0.1')
  assert.match(connectionString.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const redisUrl = new URL(process.env.SKS_RATE_LIMIT_TEST_REDIS_URL)
  assert.equal(redisUrl.hostname, '127.0.0.1')
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: connectionString.href }) })
  const redis = createClient({ url: redisUrl.href })
  const owner = 'admin-fixture-' + randomUUID()
  const shopper = 'customer-fixture-' + randomUUID()
  const store = foundationSpecialOfferStore(db)
  const catalog = catalogDatabase(':memory:', store)
  const reset = () => db.deliveryZone.updateMany({ data: { mode: 'CLOSED', chargePaise: null, minDays: null, maxDays: null, version: 0, updatedAt: null, updatedBy: null } })
  t.after(async () => { if (redis.isOpen) redis.destroy(); await reset(); await db.$disconnect(); catalog.close() })
  await redis.connect()
  await db.administrator.create({ data: { firebaseUid: owner } })
  await reset() // the disposable database may hold an earlier run's zones
  const origin = 'https://store.example.invalid'
  const session = identityRoutes({ ...firebaseIdentity(db, redis, 'fixture-zones', undefined, true),
    async allowSignIn() { return true }, recordFailedSignIn: async () => {}, // this test covers the zone guards, not the sign-in limit
    async verify(token) {
      const uid = token === 'known-admin-token-fixture' ? owner : token === 'known-customer-token-fixture' ? shopper : null
      return uid && { uid, provider: 'google.com', authTime: Math.floor(Date.now() / 1000), emailVerified: true, mfa: false }
    },
    async account() { return { disabled: false, validAfter: 0 } },
  }, { authOrigin: origin, secure: true, captcha: { siteKey: 'fixture', async verify(token) { return token === 'fixture' } } })
  const server = createApp(240, catalog, false, undefined, async () => true, session.router, postgresCatalog(db),
    undefined, undefined, undefined, false, session.customerOnly, undefined, false, undefined,
    { admin: postgresAdminRoutes(db, store, session.adminOnly), enquiries: postgresEnquiries(db), origin }).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  async function signIn(intent) {
    const r = await fetch(base + '/auth/session', { method: 'POST', headers: { Origin: origin, 'X-SKS-Auth': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ intent, idToken: 'known-' + intent + '-token-fixture', captchaToken: 'fixture' }) })
    assert.equal(r.status, 200)
    return { Cookie: r.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': (await r.json()).data.csrfToken, Origin: origin, 'X-SKS-Auth': '1' }
  }
  const staff = await signIn('admin')
  const customer = await signIn('customer')
  const patch = (id, body, headers = staff) => fetch(base + '/admin/delivery-zones/' + id, { method: 'PATCH',
    headers: { ...headers, 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) })
  const read = async response => [response.status, response.status === 200 ? (await response.json()).data : (await response.json()).error.code]
  const zones = async (headers = staff) => {
    const r = await fetch(base + '/admin/delivery-zones', { headers })
    return [r.status, r.headers.get('cache-control'), r.status === 200 ? (await r.json()).data : (await r.json()).error.code]
  }
  const changes = () => db.adminAuditEvent.count({ where: { action: 'Delivery zone changed', actor: owner } })
  const bare = zone => [zone.id, zone.name, zone.mode, zone.chargePaise, zone.minDays, zone.maxDays, zone.open, zone.version]

  // Seeded closed, in band order.
  const [status, cache, seeded] = await zones()
  assert.deepEqual([status, cache], [200, 'no-store'])
  assert.deepEqual(seeded.map(bare), [
    ['local', 'Ambur and nearby', 'CLOSED', null, null, null, false, 0], ['tamil-nadu', 'Tamil Nadu and Puducherry', 'CLOSED', null, null, null, false, 0],
    ['south', 'South India', 'CLOSED', null, null, null, false, 0], ['india', 'Rest of India', 'CLOSED', null, null, null, false, 0],
    ['far', 'North-East, J&K, Ladakh, Sikkim and islands', 'CLOSED', null, null, null, false, 0]])
  assert.ok(seeded.every(zone => zone.updatedAt === null && !('updatedBy' in zone)))

  // Opening a zone: version 1, one audit row naming the zone only.
  const [openedStatus, south] = await read(await patch('south', { mode: 'FIXED', chargePaise: 12000, minDays: 2, maxDays: 4, version: 0 }))
  assert.deepEqual([openedStatus, bare(south)], [200, ['south', 'South India', 'FIXED', 12000, 2, 4, true, 1]])
  assert.ok(!Number.isNaN(Date.parse(south.updatedAt)))
  const audit = await db.adminAuditEvent.findFirstOrThrow({ where: { action: 'Delivery zone changed', actor: owner } })
  assert.deepEqual([audit.reference, audit.detail], ['south', '12000 paise, 2-4 days'])
  assert.equal((await db.deliveryZone.findUniqueOrThrow({ where: { id: 'south' } })).updatedBy, owner)
  // Local delivery opens with a charge alone; 0 is allowed.
  assert.deepEqual(bare((await read(await patch('local', { mode: 'FIXED', chargePaise: 0, minDays: null, maxDays: null, version: 0 })))[1]),
    ['local', 'Ambur and nearby', 'FIXED', 0, null, null, true, 1])
  assert.equal(await changes(), 2)

  // Refused input changes nothing.
  const valid = { mode: 'FIXED', chargePaise: 9000, minDays: 3, maxDays: 6, version: 1 }
  const { mode: _mode, ...modeless } = valid
  for (const [id, body] of [['south', { ...valid, chargePaise: 500_001 }], ['south', { ...valid, chargePaise: -1 }],
    ['south', { ...valid, chargePaise: 90.5 }], ['south', { ...valid, chargePaise: '9000' }], ['south', { ...valid, minDays: 7 }],
    ['south', { ...valid, maxDays: null }], ['south', { ...valid, maxDays: 31 }], ['south', { ...valid, minDays: -1 }],
    ['local', { ...valid, minDays: 0, maxDays: 0 }], ['south', { chargePaise: 9000, minDays: 3, maxDays: 6 }],
    ['south', { ...valid, extra: true }], ['south', modeless], ['south', { ...valid, mode: 'fixed' }],
    // Only FIXED stores a charge, and FIXED needs one (docs/delivery-quotes-spec.md §1).
    ['south', { ...valid, mode: 'QUOTE' }], ['south', { ...valid, mode: 'CLOSED' }], ['south', { ...valid, chargePaise: null }], ['south', { ...valid, version: 2_147_483_647 }], ['tamil_nadu', valid], ['South', valid]]) {
    assert.deepEqual(await read(await patch(id, body)), [400, 'INVALID_INPUT'], id + ' ' + JSON.stringify(body))
  }
  for (const body of ['not json', '[]', 'null']) assert.deepEqual(await read(await patch('south', body)), [400, 'INVALID_INPUT'], body)
  assert.equal((await patch('south', JSON.stringify({ ...valid, pad: 'x'.repeat(1024) }))).status, 413)
  assert.deepEqual(await read(await patch('mars', valid)), [404, 'NOT_FOUND'])
  // A zone outside local cannot open without its days; it may hold days while closed.
  assert.deepEqual(await read(await patch('india', { mode: 'FIXED', chargePaise: 9000, minDays: null, maxDays: null, version: 0 })), [409, 'ZONE_INCOMPLETE'])
  assert.deepEqual(bare((await read(await patch('india', { mode: 'CLOSED', chargePaise: null, minDays: 3, maxDays: 6, version: 0 })))[1]),
    ['india', 'Rest of India', 'CLOSED', null, 3, 6, false, 1])
  // A stale version is refused.
  assert.deepEqual(await read(await patch('south', { ...valid, version: 0 })), [409, 'VERSION_CONFLICT'])

  // Writes and reads are refused without an admin session, from another origin or without the CSRF token.
  for (const headers of [{}, customer, { ...staff, Origin: 'https://other.example.invalid' }, { ...staff, 'X-CSRF-Token': 'invalid' }]) {
    assert.equal((await patch('south', valid, headers)).status, 403)
  }
  for (const headers of [{}, customer]) assert.equal((await zones(headers))[0], 403)
  assert.deepEqual(bare((await zones())[2][2]), ['south', 'South India', 'FIXED', 12000, 2, 4, true, 1])
  assert.equal(await changes(), 3)

  // Two racing saves of one version: one wins. Closing keeps the days.
  const racing = await Promise.all([patch('south', valid), patch('south', { ...valid, chargePaise: 9500 })])
  assert.deepEqual(racing.map(r => r.status).sort(), [200, 409])
  const [, closed] = await read(await patch('south', { mode: 'CLOSED', chargePaise: null, minDays: 3, maxDays: 6, version: 2 }))
  assert.deepEqual(bare(closed), ['south', 'South India', 'CLOSED', null, 3, 6, false, 3])
  // Audit ids are random UUIDs, so compare south's rows as a set: opened, the race winner, closed.
  const southAudit = await db.adminAuditEvent.findMany({ where: { action: 'Delivery zone changed', actor: owner, reference: 'south' } })
  assert.deepEqual(southAudit.map(row => row.detail).sort(), ['12000 paise, 2-4 days', 'closed', racing[0].status === 200 ? '9000 paise, 3-6 days' : '9500 paise, 3-6 days'].sort())
  assert.equal(await changes(), 5)

  // A QUOTE zone takes orders with no preset charge; its audit row says so.
  assert.deepEqual(bare((await read(await patch('tamil-nadu', { mode: 'QUOTE', chargePaise: null, minDays: null, maxDays: null, version: 0 })))[1]),
    ['tamil-nadu', 'Tamil Nadu and Puducherry', 'QUOTE', null, null, null, true, 1])
  assert.equal((await db.adminAuditEvent.findFirstOrThrow({ where: { action: 'Delivery zone changed', actor: owner, reference: 'tamil-nadu' } })).detail, 'quote')
  assert.equal(await changes(), 6)
})

// The delivery zones migration is additive: five closed zones, three nullable order columns, and the rules as CHECKs.
test('the delivery zones migration seeds five closed zones and leaves earlier orders as they were', async t => {
  const { default: pg } = await import('pg')
  const { readdir, readFile } = await import('node:fs/promises')
  const url = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
  assert.equal(url.hostname, '127.0.0.1')
  const folder = new URL('./prisma/migrations/', import.meta.url)
  const change = '20261211000100_delivery_zones'
  const revisions = (await readdir(folder, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name <= change).map(entry => entry.name).sort()
  assert.equal(revisions.at(-1), change)
  const sql = revision => readFile(new URL(revision + '/migration.sql', folder), 'utf8')
  for (const previous of [false, true]) {
    const schema = 'delivery_zones_' + randomUUID().replaceAll('-', '')
    const client = new pg.Client({ connectionString: url.href, options: '-c search_path=' + schema })
    await client.connect()
    t.after(async () => { try { await client.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE') } finally { await client.end() } })
    await client.query('CREATE SCHEMA "' + schema + '"')
    for (const revision of revisions.slice(0, -1)) await client.query(await sql(revision))
    const orderId = randomUUID()
    if (previous) {
      const { rows: [customer] } = await client.query(`INSERT INTO "Customer" ("id", "firebaseUid", "updatedAt")
        VALUES (gen_random_uuid(), 'fixture-before-zones', CURRENT_TIMESTAMP) RETURNING "id"`)
      await client.query(`INSERT INTO "CommerceOrder" ("id", "customerId", "idempotencyKey", "intentHash", "dispatchDate", "deliverySlot",
        "deliveryAddress", "subtotalPaise", "deliveryPaise", "totalPaise", "heldUntil", "expiresAt")
        VALUES ($1, $2, gen_random_uuid(), repeat('a', 64), '2026-12-01', 'morning', '{}', 18000, 5000, 23000, now() + interval '15 minutes', now() + interval '30 minutes')`, [orderId, customer.id])
    }
    await client.query(await sql(change))
    assert.deepEqual((await client.query('SELECT "id", "chargePaise", "minDays", "maxDays", "version" FROM "DeliveryZone" ORDER BY "id"')).rows,
      ['far', 'india', 'local', 'south', 'tamil-nadu'].map(id => ({ id, chargePaise: null, minDays: null, maxDays: null, version: 0 })))
    if (previous) {
      assert.deepEqual((await client.query(`SELECT "deliveryPaise", "deliveryZone", "deliveryMinDays", "deliveryMaxDays" FROM "CommerceOrder"
        WHERE "id" = $1`, [orderId])).rows, [{ deliveryPaise: 5000, deliveryZone: null, deliveryMinDays: null, deliveryMaxDays: null }])
    }
    // The database refuses what the admin form refuses, should anything else ever write the table.
    for (const statement of [`UPDATE "DeliveryZone" SET "chargePaise" = 500001 WHERE "id" = 'south'`,
      `UPDATE "DeliveryZone" SET "chargePaise" = -1 WHERE "id" = 'south'`,
      `UPDATE "DeliveryZone" SET "minDays" = 5, "maxDays" = 4 WHERE "id" = 'south'`,
      `UPDATE "DeliveryZone" SET "minDays" = 2 WHERE "id" = 'south'`,
      `UPDATE "DeliveryZone" SET "maxDays" = 2 WHERE "id" = 'local'`,
      `UPDATE "DeliveryZone" SET "minDays" = 0, "maxDays" = 0 WHERE "id" = 'local'`,
      `INSERT INTO "DeliveryZone" ("id") VALUES ('mars')`]) {
      await assert.rejects(client.query(statement), /check constraint/, statement)
    }
  }
})

// Owner, 30 Dec: new descriptions for 7 sweets. The old texts are the ones the live shop had.
test('the sweet descriptions migration replaces only the exact old texts, the same as the bundled catalog, and a rerun changes nothing', async t => {
  const { default: pg } = await import('pg')
  const { readdir, readFile } = await import('node:fs/promises')
  const url = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
  assert.equal(url.hostname, '127.0.0.1')
  const folder = new URL('./prisma/migrations/', import.meta.url)
  const change = '20261231000100_sweet_descriptions'
  const revisions = (await readdir(folder, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name <= change).map(entry => entry.name).sort()
  assert.equal(revisions.at(-1), change)
  const sql = revision => readFile(new URL(revision + '/migration.sql', folder), 'utf8')
  const schema = 'sweet_descriptions_' + randomUUID().replaceAll('-', '')
  const client = new pg.Client({ connectionString: url.href, options: '-c search_path=' + schema })
  await client.connect()
  t.after(async () => { try { await client.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE') } finally { await client.end() } })
  await client.query('CREATE SCHEMA "' + schema + '"')
  for (const revision of revisions.slice(0, -1)) await client.query(await sql(revision))
  const old = {
    'chandrakala': 'A traditional festive sweet with a rich and delicious filling.',
    'suryakala': 'A beautifully crafted traditional sweet for special occasions.',
    'khoya-samosa': 'A traditional sweet pastry with a delicious khoya filling.',
    'special-laddoo': 'A premium laddoo crafted for memorable celebrations.',
    'halwa': 'A rich and comforting traditional Indian sweet.',
    'dry-fruit-halwa': 'A premium halwa enriched with delicious dry fruits.',
    'kaju-roll': 'An elegant cashew-based sweet with a deliciously smooth texture.',
  }
  const products = async () => (await client.query('SELECT "slug", "description", "updatedAt" FROM "Product" ORDER BY "slug"')).rows
  const { rows: [category] } = await client.query(`INSERT INTO "Category" ("slug", "name") VALUES ('fixture', 'Fixture') RETURNING "id"`)
  for (const { name, description } of catalogProducts) {
    const slug = catalogSlug(name)
    await client.query(`INSERT INTO "Product" ("slug", "categoryId", "name", "description", "updatedAt") VALUES ($1, $2, $3, $4, '2026-12-01')`,
      [slug, category.id, name, slug === 'halwa' ? 'Changed in the admin.' : old[slug] ?? description])
  }
  await client.query(await sql(change))
  const after = await products()
  assert.deepEqual(Object.fromEntries(after.map(row => [row.slug, row.description])), Object.fromEntries(catalogProducts
    .map(({ name, description }) => [catalogSlug(name), name === 'Halwa' ? 'Changed in the admin.' : description])))
  assert.deepEqual(after.filter(row => row.updatedAt > new Date('2026-12-02')).map(row => row.slug), Object.keys(old).filter(slug => slug !== 'halwa').sort())
  await client.query(await sql(change))
  assert.deepEqual(await products(), after)
})

test('admins add, list, change, turn off and delete coupon codes with a version check and one audit row per change', async t => {
  const connectionString = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
  assert.equal(connectionString.hostname, '127.0.0.1')
  assert.match(connectionString.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const redisUrl = new URL(process.env.SKS_RATE_LIMIT_TEST_REDIS_URL)
  assert.equal(redisUrl.hostname, '127.0.0.1')
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: connectionString.href }) })
  const redis = createClient({ url: redisUrl.href })
  const owner = 'admin-fixture-' + randomUUID()
  const shopper = 'customer-fixture-' + randomUUID()
  const store = foundationSpecialOfferStore(db)
  const catalog = catalogDatabase(':memory:', store)
  t.after(async () => { if (redis.isOpen) redis.destroy(); await db.coupon.deleteMany({}); await db.$disconnect(); catalog.close() })
  await redis.connect()
  await db.administrator.create({ data: { firebaseUid: owner } })
  await db.coupon.deleteMany({}) // the disposable database may hold an earlier run's codes
  const origin = 'https://store.example.invalid'
  const session = identityRoutes({ ...firebaseIdentity(db, redis, 'fixture-coupons', undefined, true),
    async allowSignIn() { return true }, // this test covers the coupon guards, not the sign-in limit
    async verify(token) {
      const uid = token === 'known-admin-token-fixture' ? owner : token === 'known-customer-token-fixture' ? shopper : null
      return uid && { uid, provider: 'google.com', authTime: Math.floor(Date.now() / 1000), emailVerified: true, mfa: false }
    },
    async account() { return { disabled: false, validAfter: 0 } },
  }, { authOrigin: origin, secure: true, captcha: { siteKey: 'fixture', async verify(token) { return token === 'fixture' } } })
  // The second admin check of a request is the write's re-check: revokeOnRecheck removes the admin between the two.
  let revokeOnRecheck = false
  const adminOnly = async (req, res, next) => {
    res.locals.adminChecks = (res.locals.adminChecks ?? 0) + 1
    if (revokeOnRecheck && res.locals.adminChecks === 2) {
      await db.administrator.update({ where: { firebaseUid: owner }, data: { revokedAt: new Date() } })
    }
    return session.adminOnly(req, res, next)
  }
  const server = createApp(240, catalog, false, undefined, async () => true, session.router, postgresCatalog(db),
    undefined, undefined, undefined, false, session.customerOnly, undefined, false, undefined,
    { admin: postgresAdminRoutes(db, store, adminOnly), enquiries: postgresEnquiries(db), origin }).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  async function signIn(intent) {
    const r = await fetch(base + '/auth/session', { method: 'POST', headers: { Origin: origin, 'X-SKS-Auth': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ intent, idToken: 'known-' + intent + '-token-fixture', captchaToken: 'fixture' }) })
    assert.equal(r.status, 200)
    return { Cookie: r.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': (await r.json()).data.csrfToken, Origin: origin, 'X-SKS-Auth': '1' }
  }
  const staff = await signIn('admin')
  const customer = await signIn('customer')
  const send = (method, path, body, headers = staff) => fetch(base + '/admin/coupons' + path, { method,
    headers: { ...headers, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) })
  const read = async response => [response.status, response.status === 204 ? null
    : response.status < 300 ? (await response.json()).data : (await response.json()).error.code]
  const list = async (headers = staff) => {
    const r = await fetch(base + '/admin/coupons', { headers })
    return [r.status, r.headers.get('cache-control'), r.status === 200 ? (await r.json()).data : null]
  }
  const audits = async action => (await db.adminAuditEvent.findMany({ where: { action, actor: owner } }))
    .map(row => [row.reference, row.detail]).sort()
  const bare = coupon => [coupon.code, coupon.percentOff, coupon.active, coupon.version]

  assert.deepEqual(await list(), [200, 'no-store', []])
  // Added in capitals at version 1; who saved it stays in the database.
  const [addedStatus, added] = await read(await send('POST', '', { code: 'diwali10', percentOff: 10 }))
  assert.deepEqual([addedStatus, bare(added)], [201, ['DIWALI10', 10, true, 1]])
  assert.ok(!('updatedBy' in added) && !Number.isNaN(Date.parse(added.updatedAt)))
  assert.equal((await db.coupon.findUniqueOrThrow({ where: { code: 'DIWALI10' } })).updatedBy, owner)
  assert.deepEqual(await read(await send('POST', '', { code: 'Diwali10', percentOff: 20 })), [409, 'COUPON_EXISTS'])
  // Refused input writes nothing.
  for (const body of [{ code: 'DI', percentOff: 10 }, { code: 'A'.repeat(21), percentOff: 10 }, { code: 'DIWALI-5', percentOff: 10 },
    { code: 'NEW5', percentOff: 0 }, { code: 'NEW5', percentOff: 91 }, { code: 'NEW5', percentOff: 1.5 }, { code: 'NEW5', percentOff: '5' },
    { code: 'NEW5' }, { percentOff: 5 }, { code: 'NEW5', percentOff: 5, extra: true }, { code: 'NEW5', percentOff: 5, active: false }]) {
    assert.deepEqual(await read(await send('POST', '', body)), [400, 'INVALID_INPUT'], JSON.stringify(body))
  }
  for (const body of ['not json', '[]', 'null']) assert.deepEqual(await read(await send('POST', '', body)), [400, 'INVALID_INPUT'], body)
  assert.equal((await send('POST', '', JSON.stringify({ code: 'NEW5', percentOff: 5, pad: 'x'.repeat(2048) }))).status, 413)
  assert.deepEqual(await audits('Coupon added'), [['DIWALI10', '10%']])

  // Change the percent, then turn it off: version + 1 each time. A stale version and a missing code are refused.
  assert.deepEqual(bare((await read(await send('PATCH', '/diwali10', { percentOff: 15, version: 1 })))[1]), ['DIWALI10', 15, true, 2])
  assert.deepEqual(bare((await read(await send('PATCH', '/DIWALI10', { active: false, version: 2 })))[1]), ['DIWALI10', 15, false, 3])
  assert.deepEqual(await read(await send('PATCH', '/DIWALI10', { active: true, version: 2 })), [409, 'VERSION_CONFLICT'])
  assert.deepEqual(await read(await send('PATCH', '/NOPE10', { active: true, version: 1 })), [404, 'NOT_FOUND'])
  for (const [path, body] of [['/DIWALI10', { version: 3 }], ['/DIWALI10', { percentOff: 0, version: 3 }],
    ['/DIWALI10', { percentOff: 91, version: 3 }], ['/DIWALI10', { percentOff: 1.5, version: 3 }], ['/DIWALI10', { active: 'yes', version: 3 }],
    ['/DIWALI10', { active: true }], ['/DIWALI10', { active: true, version: 3, code: 'OTHER10' }], ['/DI', { active: true, version: 3 }],
    ['/DIWALI-10', { active: true, version: 3 }]]) {
    assert.deepEqual(await read(await send('PATCH', path, body)), [400, 'INVALID_INPUT'], path + ' ' + JSON.stringify(body))
  }
  assert.deepEqual(await audits('Coupon changed'), [['DIWALI10', '15%, off'], ['DIWALI10', '15%, on']])

  // At most 100 codes, listed by code.
  await db.coupon.createMany({ data: Array.from({ length: 99 }, (_, index) => ({ code: 'BULK' + String(index).padStart(3, '0'),
    percentOff: 5, updatedBy: owner })) })
  assert.deepEqual(await read(await send('POST', '', { code: 'ONEMORE', percentOff: 5 })), [409, 'COUPON_LIMIT'])
  const codes = (await list())[2].map(coupon => coupon.code)
  assert.deepEqual([codes.length, codes[0], codes.at(-1)], [100, 'BULK000', 'DIWALI10'])
  await db.coupon.deleteMany({ where: { code: { startsWith: 'BULK' } } })

  // A real delete, once.
  assert.deepEqual(await read(await send('DELETE', '/diwali10')), [204, null])
  assert.deepEqual(await read(await send('DELETE', '/DIWALI10')), [404, 'NOT_FOUND'])
  assert.deepEqual(await read(await send('DELETE', '/DI')), [400, 'INVALID_INPUT'])
  assert.deepEqual(await audits('Coupon deleted'), [['DIWALI10', '15%']])

  // Without an admin session, from another origin, without the CSRF token, or by an admin removed mid-request: refused.
  assert.equal((await send('POST', '', { code: 'GUARD10', percentOff: 10 })).status, 201)
  const writes = [['POST', '', { code: 'NEW10', percentOff: 10 }], ['PATCH', '/GUARD10', { active: false, version: 1 }], ['DELETE', '/GUARD10']]
  for (const headers of [{}, customer, { ...staff, Origin: 'https://other.example.invalid' }, { ...staff, 'X-CSRF-Token': 'invalid' }]) {
    for (const [method, path, body] of writes) assert.equal((await send(method, path, body, headers)).status, 403, method + ' ' + JSON.stringify(headers))
  }
  for (const headers of [{}, customer]) assert.equal((await list(headers))[0], 403)
  for (const [method, path, body] of writes) {
    revokeOnRecheck = true
    assert.equal((await send(method, path, body)).status, 403, method + ' by a removed admin')
    revokeOnRecheck = false
    await db.administrator.update({ where: { firebaseUid: owner }, data: { revokedAt: null } })
    Object.assign(staff, await signIn('admin'))
  }
  assert.deepEqual(bare(await db.coupon.findUniqueOrThrow({ where: { code: 'GUARD10' } })), ['GUARD10', 10, true, 1])
  assert.equal(await db.coupon.count(), 1)
  assert.deepEqual([(await audits('Coupon added')).length, (await audits('Coupon changed')).length, (await audits('Coupon deleted')).length], [2, 2, 1])
})

// docs/delivery-quotes-spec.md §12 and §14 "Migration": the repair-line rehearsal is a separate scripted proof; this is the data part.
test('the delivery quotes migration backfills zone modes, keeps R15 orders and refunds, and its CHECKs refuse bad rows', async t => {
  const { default: pg } = await import('pg')
  const { readdir, readFile } = await import('node:fs/promises')
  const url = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
  assert.equal(url.hostname, '127.0.0.1')
  const folder = new URL('./prisma/migrations/', import.meta.url)
  const change = '20261211000200_delivery_quotes'
  const revisions = (await readdir(folder, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name <= change).map(entry => entry.name).sort()
  assert.equal(revisions.at(-1), change)
  const sql = revision => readFile(new URL(revision + '/migration.sql', folder), 'utf8')
  for (const previous of [false, true]) {
    const schema = 'delivery_quotes_' + randomUUID().replaceAll('-', '')
    const client = new pg.Client({ connectionString: url.href, options: '-c search_path=' + schema })
    await client.connect()
    t.after(async () => { try { await client.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE') } finally { await client.end() } })
    await client.query('CREATE SCHEMA "' + schema + '"')
    for (const revision of revisions.slice(0, -1)) await client.query(await sql(revision))
    // R15's shape: a charged local zone, and a paid order with its payment and two refunds (one not yet confirmed).
    const orderId = randomUUID()
    const seed = async () => {
      const { rows: [customer] } = await client.query(`INSERT INTO "Customer" ("id", "firebaseUid", "updatedAt")
        VALUES (gen_random_uuid(), 'fixture-before-quotes', CURRENT_TIMESTAMP) RETURNING "id"`)
      await client.query(`INSERT INTO "CommerceOrder" ("id", "customerId", "idempotencyKey", "intentHash", "dispatchDate", "deliverySlot",
        "deliveryAddress", "subtotalPaise", "deliveryPaise", "totalPaise", "createdAt", "heldUntil", "expiresAt", "paymentState", "paidAt")
        VALUES ($1, $2, gen_random_uuid(), repeat('0', 64), '2026-12-01', 'morning', '{}', 20000, 4000, 24000,
          now() - interval '1 hour', now() - interval '45 minutes', now() - interval '30 minutes', 'PAID', now())`, [orderId, customer.id])
      await client.query(`INSERT INTO "CommercePayment" ("orderId", "state", "providerOrderId", "providerPaymentId", "verifiedAt")
        VALUES ($1, 'CAPTURED', 'order_fixture1', 'pay_fixture1', now())`, [orderId])
      await client.query(`INSERT INTO "CommerceRefund" ("id", "idempotencyKey", "orderId", "amountPaise", "reason", "requestedBy", "updatedAt",
        "state", "providerRefundId") VALUES (gen_random_uuid(), gen_random_uuid(), $1, 5000, 'OTHER', 'fixture-admin', now(), 'UNCONFIRMED', NULL),
        (gen_random_uuid(), gen_random_uuid(), $1, 3000, 'OTHER', 'fixture-admin', now(), 'PROCESSED', 'rfnd_fixture1')`, [orderId])
    }
    if (previous) {
      await client.query(`UPDATE "DeliveryZone" SET "chargePaise" = 4000 WHERE "id" = 'local'`)
      await seed()
    }
    await client.query(await sql(change))
    if (!previous) await seed()
    // Only a zone with a charge is FIXED; every other zone stays closed (§1).
    assert.deepEqual((await client.query('SELECT "id", "mode" FROM "DeliveryZone" ORDER BY "id"')).rows.map(row => row.id + '=' + row.mode),
      ['far', 'india', previous ? 'local=FIXED' : 'local', 'south', 'tamil-nadu'].map(zone => zone.includes('=') ? zone : zone + '=CLOSED'))
    assert.deepEqual((await client.query(`SELECT "quoteState", "quoteVersion", "quoteEndReason", "subtotalPaise", "deliveryPaise", "totalPaise",
      "paymentState"::text AS "paymentState" FROM "CommerceOrder" WHERE "id" = $1`, [orderId])).rows,
      [{ quoteState: null, quoteVersion: 0, quoteEndReason: null, subtotalPaise: 20000, deliveryPaise: 4000, totalPaise: 24000, paymentState: 'PAID' }])
    assert.deepEqual((await client.query(`SELECT confrelid::regclass::text AS "target", convalidated, (SELECT count(*)::int FROM "CommerceRefund") AS "refunds"
      FROM pg_constraint WHERE conname = 'CommerceRefund_orderId_fkey' AND connamespace = $1::regnamespace`, [schema])).rows,
      [{ target: '"CommerceOrder"', convalidated: true, refunds: 2 }])
    // Each probe in its own rolled-back transaction: good rows go in, and each bad row is refused by the constraint named.
    const attempt = async statement => {
      await client.query('BEGIN')
      try { return await client.query(statement) } finally { await client.query('ROLLBACK') }
    }
    const quote = (version, total, kind, state, link, url, lease, notify) => `INSERT INTO "DeliveryQuote" ("id", "orderId", "version",
      "idempotencyKey", "intentHash", "deliveryPaise", "totalPaise", "sendKind", "sendAt", "referenceId", "expireBy", "state", "linkId", "shortUrl",
      "leaseUntil", "leaseToken", "notifyCount", "createdBy") VALUES (gen_random_uuid(), '${orderId}', ${version}, gen_random_uuid(),
      repeat('0', 64), 100, ${total}, '${kind}', now(), 'p' || replace(gen_random_uuid()::text, '-', ''), now(), '${state}', ${link}, ${url},
      ${lease}, gen_random_uuid(), ${notify}, 'fixture-admin')`
    const captureRow = (amount, reason) => `INSERT INTO "CommerceCapture" ("providerPaymentId", "orderId", "amountPaise", "currency",
      "providerCreatedAt", "reason") VALUES ('pay_fixture9', '${orderId}', ${amount}, 'INR', now(), '${reason}')`
    const notice = channel => `INSERT INTO "CommerceNotification" ("id", "orderId", "channel", "nextAttemptAt")
      VALUES (gen_random_uuid(), '${orderId}', '${channel}', now())`
    const order = `UPDATE "CommerceOrder" SET`
    for (const statement of [quote(1, 20100, 'DATE', 'CREATING', 'NULL', 'NULL', 'now()', 0),
      quote(1, 20100, 'DATE', 'ACTIVE', "'plink_fixture'", "'https://rzp.io/i/f'", 'NULL', 3), captureRow(100, 'APPLIED'),
      notice('WA_QUOTE_20'), notice('WA_SHOP_NEW')]) await attempt(statement)
    for (const [name, statement] of [
      ['DeliveryZone_known_mode', `UPDATE "DeliveryZone" SET "mode" = 'OTHER', "chargePaise" = NULL WHERE "id" = 'local'`],
      ['DeliveryZone_fixed_has_charge', `UPDATE "DeliveryZone" SET "mode" = 'FIXED', "chargePaise" = NULL WHERE "id" = 'south'`],
      ['CommerceOrder_quote_state', `${order} "quoteState" = 'OTHER' WHERE "id" = '${orderId}'`],
      ['CommerceOrder_quote_end_reason', `${order} "quoteState" = 'EXPIRED' WHERE "id" = '${orderId}'`],
      ['CommerceOrder_quote_version_range', `${order} "quoteVersion" = 21 WHERE "id" = '${orderId}'`],
      ['CommerceOrder_quote_version_range', `${order} "quoteVersion" = -1 WHERE "id" = '${orderId}'`],
      ['CommerceOrder_awaiting_quote_has_no_delivery', `${order} "quoteState" = 'AWAITING_QUOTE' WHERE "id" = '${orderId}'`],
      ['CommerceOrder_dispatched_when_paid', `${order} "dispatchedAt" = now(), "paymentState" = 'UNPAID', "paidAt" = NULL WHERE "id" = '${orderId}'`],
      ['DeliveryQuote_version_range', quote(0, 20100, 'DATE', 'CREATING', 'NULL', 'NULL', 'now()', 0)],
      ['DeliveryQuote_amounts', quote(1, 0, 'DATE', 'CREATING', 'NULL', 'NULL', 'now()', 0)],
      ['DeliveryQuote_send_kind', quote(1, 20100, 'LATER', 'CREATING', 'NULL', 'NULL', 'now()', 0)],
      ['DeliveryQuote_state', quote(1, 20100, 'DATE', 'OTHER', "'plink_fixture'", "'https://rzp.io/i/f'", 'NULL', 0)],
      ['DeliveryQuote_link_when_live', quote(1, 20100, 'DATE', 'ACTIVE', 'NULL', 'NULL', 'NULL', 0)],
      ['DeliveryQuote_creating_has_lease', quote(1, 20100, 'DATE', 'CREATING', 'NULL', 'NULL', 'NULL', 0)],
      ['DeliveryQuote_notify_count_range', quote(1, 20100, 'DATE', 'CREATING', 'NULL', 'NULL', 'now()', 4)],
      ['DeliveryQuote_one_creating', quote(1, 20100, 'DATE', 'CREATING', 'NULL', 'NULL', 'now()', 0) + ';'
        + quote(2, 20100, 'DATE', 'CREATING', 'NULL', 'NULL', 'now()', 0)],
      ['DeliveryQuote_one_open', quote(1, 20100, 'DATE', 'ACTIVE', "'plink_a'", "'https://rzp.io/i/a'", 'NULL', 0) + ';'
        + quote(2, 20100, 'DATE', 'CANCELLING', "'plink_b'", "'https://rzp.io/i/b'", 'NULL', 0)],
      ...['WA_QUOTE_21', 'WA_QUOTE_0', 'wa_quote_1', 'WA_OTHER'].map(channel => ['CommerceNotification_channel', notice(channel)]),
      ['CommerceCapture_amount', captureRow(0, 'APPLIED')],
      ['CommerceCapture_reason', captureRow(100, 'OTHER')],
    ]) await assert.rejects(attempt(statement), error => error.constraint === name, name)
  }
})

test('the admin report sums paid, kept orders by IST day, with the earlier period and what waits now', async t => {
  const connectionString = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
  assert.equal(connectionString.hostname, '127.0.0.1')
  assert.match(connectionString.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: connectionString.href }) })
  const store = foundationSpecialOfferStore(db)
  const tag = randomUUID().slice(0, 8)
  const made = { orders: [] }
  t.after(async () => {
    await db.commerceRefund.deleteMany({ where: { orderId: { in: made.orders } } })
    await db.commerceOrderLine.deleteMany({ where: { orderId: { in: made.orders } } })
    await db.commerceOrderOfferLine.deleteMany({ where: { orderId: { in: made.orders } } })
    await db.commerceOrder.deleteMany({ where: { id: { in: made.orders } } })
    if (made.customer) await db.customer.delete({ where: { id: made.customer } })
    if (made.variant) await db.productVariant.delete({ where: { id: made.variant } })
    if (made.product) await db.product.delete({ where: { id: made.product } })
    if (made.category) await db.category.delete({ where: { id: made.category } })
    if (made.offer) await db.specialOffer.delete({ where: { id: made.offer } })
    await db.$disconnect()
  })
  // A fixed clock in 2031, so only this test's orders fall in the periods: noon IST on 15 June.
  const clock = Date.parse('2031-06-15T06:30:00Z')
  const serve = async mode => {
    const app = express().use('/admin', postgresAdminRoutes(db, store, (_req, _res, next) => next(), undefined, undefined,
      { catalogSource: 'postgres', checkoutMode: mode }, undefined, () => clock))
    const server = app.listen(0, '127.0.0.1')
    t.after(() => new Promise(resolve => server.close(resolve)))
    await once(server, 'listening')
    return async (query = '') => {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/admin/analytics' + query)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      return (await response.json()).data
    }
  }
  const [report, live] = [await serve('razorpay_test'), await serve('razorpay_live')]

  // An empty shop: zeros, and nothing listed.
  const waitingBefore = (await report('?days=7')).waiting
  const empty = await report('?days=7')
  assert.deepEqual([empty.sales, empty.previous], [{ revenuePaise: 0, deliveryPaise: 0, orderCount: 0, averagePaise: 0, keptPaise: 0, trend: [],
    products: [], cities: [] }, { revenuePaise: 0, orderCount: 0 }])
  assert.equal(empty.salesAreTest, true)
  assert.equal((await live('?days=7')).salesAreTest, false)

  made.category = (await db.category.create({ data: { slug: 'fixture-report-' + tag, name: 'Fixture report' } })).id
  made.product = (await db.product.create({ data: { slug: 'fixture-report-' + tag, categoryId: made.category, name: 'Fixture Sweet', description: 'x' } })).id
  made.variant = (await db.productVariant.create({ data: { productId: made.product, sku: 'KS-98' + tag + '-250g', weightGrams: 250, pricePaise: 22500 } })).id
  made.offer = (await db.specialOffer.create({ data: { kind: 'combo', title: 'Fixture Box', description: 'x', details: 'x' } })).id
  made.customer = (await db.customer.create({ data: { firebaseUid: 'customer-fixture-report-' + tag } })).id
  const order = async (createdAt, fields = {}, { sweets = 0, boxes = 0, city = 'Ambur', refunds = [] } = {}) => {
    const total = fields.totalPaise ?? 50000
    const row = await db.commerceOrder.create({ data: { customerId: made.customer, idempotencyKey: randomUUID(), intentHash: '0'.repeat(64),
      dispatchDate: new Date('2031-06-20'), deliverySlot: 'morning', heldUntil: new Date(Date.parse(createdAt) + 1000), expiresAt: new Date(Date.parse(createdAt) + 2000),
      deliveryAddress: { recipient: 'Test Guest', contact: '+919000099999', street: 'Example Street', city, state: 'Tamil Nadu', pincode: '635802' },
      subtotalPaise: total, deliveryPaise: 0, paymentState: 'PAID', createdAt: new Date(createdAt), ...fields, totalPaise: total, subtotalPaise: total - (fields.deliveryPaise ?? 0),
      paidAt: (fields.paymentState ?? 'PAID') === 'PAID' ? new Date(createdAt) : null } })
    made.orders.push(row.id)
    if (sweets) await db.commerceOrderLine.create({ data: { orderId: row.id, variantId: made.variant, sku: 'KS-98' + tag + '-250g',
      productName: 'Fixture Sweet', weightGrams: 250, quantity: sweets, unitPricePaise: 22500, lineTotalPaise: sweets * 22500 } })
    if (boxes) await db.commerceOrderOfferLine.create({ data: { orderId: row.id, offerId: made.offer, title: 'Fixture Box', quantity: boxes,
      unitPricePaise: 6000, lineTotalPaise: boxes * 6000 } })
    for (const [amountPaise, state] of refunds) await db.commerceRefund.create({ data: { orderId: row.id, idempotencyKey: randomUUID(),
      amountPaise, reason: 'fixture', requestedBy: 'admin-fixture', state, providerRefundId: 'rfnd_fixture_' + randomUUID().slice(0, 12) } })
    return row
  }
  // 23:59 IST on 10 June and 00:01 IST on 11 June fall on different days.
  await order('2031-06-10T18:29:00Z', { totalPaise: 50000, deliveryPaise: 5000 }, { sweets: 2 })
  // A courier charge paid later counts in delivery and on its order's day.
  await order('2031-06-10T18:31:00Z', { totalPaise: 30000, deliveryChargePaise: 6000, deliveryChargeStatus: 'PAID' }, { boxes: 5, city: 'Vellore' })
  // Part refunded (a failed refund does not count) and refunded in full.
  await order('2031-06-12T06:00:00Z', { totalPaise: 40000 }, { sweets: 1, refunds: [[5000, 'PENDING'], [10000, 'FAILED']] })
  await order('2031-06-12T07:00:00Z', { totalPaise: 20000 }, { sweets: 4, refunds: [[20000, 'PROCESSED']] })
  // The sweets and the courier charge both refunded: counts nowhere either.
  await order('2031-06-12T07:00:00Z', { totalPaise: 20000, deliveryChargePaise: 6000, deliveryChargeStatus: 'PAID', deliveryRefundedAt: new Date() }, { sweets: 4, refunds: [[20000, 'PROCESSED']] })
  // Unpaid, archived and cancelled orders count nowhere.
  await order('2031-06-13T06:00:00Z', { paymentState: 'UNPAID' }, { sweets: 9 })
  await order('2031-06-13T06:00:00Z', { adminArchivedAt: new Date() }, { sweets: 9 })
  await order('2031-06-13T06:00:00Z', { cancelledAt: new Date(), cancelReason: 'customer', cancelRefundPaise: 50000 }, { sweets: 9 })
  // Cancelled orders are no sale, only the money kept counts: 300 rupees here, though the refund failed, and 100 after more went back.
  const cancelled = { totalPaise: 100000, cancelledAt: new Date(), cancelReason: 'customer_asked', cancelRefundPaise: 70000 }
  await order('2031-06-13T06:00:00Z', cancelled, { sweets: 9, refunds: [[70000, 'FAILED']] })
  await order('2031-06-13T06:00:00Z', cancelled, { sweets: 9, refunds: [[70000, 'PROCESSED'], [20000, 'PENDING']] })
  // The 7 days before the period, already sent.
  await order('2031-06-05T06:00:00Z', { totalPaise: 12000, dispatchedAt: new Date() }, { sweets: 1 })

  const byUnits = await report('?days=7&rank=units')
  assert.deepEqual(byUnits.sales, {
    revenuePaise: 121000, deliveryPaise: 11000, orderCount: 3, averagePaise: 40333, keptPaise: 40000,
    trend: [{ day: '2031-06-10', paise: 50000, orders: 1 }, { day: '2031-06-11', paise: 36000, orders: 1 }, { day: '2031-06-12', paise: 35000, orders: 1 }],
    products: [{ id: 'OFFER-' + made.offer, label: 'Fixture Box', count: 5, paise: 30000 },
      { id: 'KS-98' + tag, label: 'Fixture Sweet', count: 3, paise: 67500 }],
    cities: [{ label: 'Ambur, Tamil Nadu', count: 2 }, { label: 'Vellore, Tamil Nadu', count: 1 }],
  })
  assert.deepEqual(byUnits.previous, { revenuePaise: 12000, orderCount: 1 })
  assert.deepEqual(byUnits.waiting, { toDispatch: waitingBefore.toDispatch + 3, deliveryCharge: waitingBefore.deliveryCharge + 1 })
  assert.deepEqual((await report('?days=7&rank=revenue')).sales.products.map(product => product.label), ['Fixture Sweet', 'Fixture Box'])
  // Only sums and names: no customer, phone, street or PIN in the answer.
  for (const text of ['Test Guest', '9000099999', 'Example Street', '635802', made.customer]) assert.ok(!JSON.stringify(byUnits).includes(text), text)
  // The input check stays.
  assert.equal(await report('?days=8'), undefined)
})

test('only the owner sees what the database holds: table names, exact counts and sizes, never rows', async t => {
  const connectionString = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
  assert.equal(connectionString.hostname, '127.0.0.1')
  assert.match(connectionString.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const redisUrl = new URL(process.env.SKS_RATE_LIMIT_TEST_REDIS_URL)
  assert.equal(redisUrl.hostname, '127.0.0.1')
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: connectionString.href }) })
  const redis = createClient({ url: redisUrl.href })
  const store = foundationSpecialOfferStore(db)
  const catalog = catalogDatabase(':memory:', store)
  const slug = 'fixture-database-' + randomUUID().slice(0, 8)
  t.after(async () => { if (redis.isOpen) redis.destroy(); await db.category.deleteMany({ where: { slug } }); await db.$disconnect(); catalog.close() })
  await redis.connect()
  // The database keeps one owner for good, so the test uses the one already there or adds it once.
  const owner = (await db.administrator.findFirst({ where: { isOwner: true } })
    ?? await db.administrator.create({ data: { firebaseUid: 'admin-owner-fixture', isOwner: true } })).firebaseUid
  const second = 'admin-second-' + randomUUID()
  await db.administrator.create({ data: { firebaseUid: second } })
  const origin = 'https://store.example.invalid'
  const session = identityRoutes({ ...firebaseIdentity(db, redis, 'fixture-database', undefined, true),
    async allowSignIn() { return true },
    async verify(token) {
      const uid = token === 'owner-token-fixture' ? owner : token === 'second-token-fixture' ? second : null
      return uid && { uid, provider: 'google.com', authTime: Math.floor(Date.now() / 1000), emailVerified: true, mfa: false }
    },
    async account() { return { disabled: false, validAfter: 0 } },
  }, { authOrigin: origin, secure: true, captcha: { siteKey: 'fixture', async verify(token) { return token === 'fixture' } } })
  const server = createApp(240, catalog, false, undefined, async () => true, session.router, postgresCatalog(db),
    undefined, undefined, undefined, false, session.customerOnly, undefined, false, undefined,
    { admin: postgresAdminRoutes(db, store, session.adminOnly), enquiries: postgresEnquiries(db), origin }).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  async function signIn(idToken) {
    const r = await fetch(base + '/auth/session', { method: 'POST', headers: { Origin: origin, 'X-SKS-Auth': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ intent: 'admin', idToken, captchaToken: 'fixture' }) })
    assert.equal(r.status, 200)
    return { Cookie: r.headers.get('set-cookie').split(';')[0], Origin: origin, 'X-SKS-Auth': '1' }
  }
  const look = async headers => {
    const response = await fetch(base + '/admin/database', { headers })
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return [response.status, await response.json()]
  }

  // Signed out, and a Super Admin who is not the owner, are refused.
  const [signedOut, refused] = await look({ Origin: origin, 'X-SKS-Auth': '1' })
  assert.deepEqual([signedOut, refused.error.code], [403, 'ADMIN_ACCESS_DENIED'])
  const [notOwner, ownerRequired] = await look(await signIn('second-token-fixture'))
  assert.deepEqual([notOwner, ownerRequired.error.code], [403, 'OWNER_REQUIRED'])

  const staff = await signIn('owner-token-fixture')
  const [status, before] = await look(staff)
  assert.equal(status, 200)
  assert.deepEqual(Object.keys(before), ['data'])
  assert.deepEqual(Object.keys(before.data).sort(), ['migrations', 'sizeBytes', 'tables', 'version'])
  assert.match(before.data.version, /^\d+(\.\d+)?$/)
  assert.ok(Number.isInteger(before.data.sizeBytes) && before.data.sizeBytes > 0)
  assert.deepEqual(Object.keys(before.data.migrations).sort(), ['applied', 'newestAt', 'unfinished'])
  assert.ok(before.data.migrations.applied > 0)
  assert.equal(before.data.migrations.unfinished, 0)
  assert.ok(!Number.isNaN(Date.parse(before.data.migrations.newestAt)))
  const names = before.data.tables.map(table => table.name)
  assert.deepEqual(names, [...names].sort((a, b) => a < b ? -1 : a > b ? 1 : 0))
  for (const table of before.data.tables) {
    assert.deepEqual(Object.keys(table).sort(), ['name', 'rows', 'sizeBytes'])
    assert.ok(Number.isInteger(table.rows) && Number.isInteger(table.sizeBytes))
  }
  const rows = (answer, name) => answer.data.tables.find(table => table.name === name).rows
  assert.equal(rows(before, 'Category'), await db.category.count())
  assert.equal(rows(before, 'Administrator'), await db.administrator.count())

  // Exact counts: one more category row shows at once.
  await db.category.create({ data: { slug, name: 'Fixture database view' } })
  const [, after] = await look(staff)
  assert.equal(rows(after, 'Category'), rows(before, 'Category') + 1)
  // No row contents: neither the new row nor the owner's account appears in the answer.
  for (const text of [slug, 'Fixture database view', owner, second]) assert.ok(!JSON.stringify(after).includes(text), text)
})
