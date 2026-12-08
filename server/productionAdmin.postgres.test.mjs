import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test } from 'node:test'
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
  })).status, 502)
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
    deliveryAddress: { recipient: 'Fixture holder', pincode: '600001' }, subtotalPaise: 18000, deliveryPaise: 5000, totalPaise: 23000,
    heldUntil: new Date(Date.now() + 60000), expiresAt: new Date(Date.now() + 120000),
    lines: { create: { variantId: variant, sku: row.variants[0].sku, productName: product.name, weightGrams: 250,
      quantity: 2, unitPricePaise: 9000, lineTotalPaise: 18000 } },
  } })
  assert.equal((await change('PUT', '/admin/inventory/' + variant, { date: '2026-12-04', stock: 1 })).status, 409)
  assert.equal((await data(await get('/admin/orders?state=UNPAID&q=600001')))[0].reference, order.id)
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
  assert.equal(report.sales, null)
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
    async allowSignIn() { return true }, // this test covers the announcement guards, not the sign-in limit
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
