import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { after, before, test } from 'node:test'
import sharp from 'sharp'
import { createApp } from './dist/server/app.js'
import { catalogDatabase } from './dist/server/catalogDatabase.js'

let server
let origin
let catalog
let authHeaders

before(async () => {
  const password = randomBytes(24).toString('base64url')
  const original = { ADMIN_USERNAME: process.env.ADMIN_USERNAME, ADMIN_PASSWORD: process.env.ADMIN_PASSWORD, NODE_ENV: process.env.NODE_ENV }
  process.env.ADMIN_USERNAME = 'offers-owner'
  process.env.ADMIN_PASSWORD = password
  process.env.NODE_ENV = 'test'
  catalog = catalogDatabase()
  server = createApp(undefined, catalog, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, true)
    .listen(0, '127.0.0.1')
  Object.entries(original).forEach(([key, value]) => {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  })
  await once(server, 'listening')
  origin = 'http://127.0.0.1:' + server.address().port
  const login = await fetch(origin + '/api/v1/admin/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Request': '1', Origin: origin },
    body: JSON.stringify({ username: 'offers-owner', password }),
  })
  assert.equal(login.status, 200)
  authHeaders = {
    'Content-Type': 'application/json',
    'X-Admin-Request': '1',
    Origin: origin,
    Cookie: login.headers.get('set-cookie').split(';')[0],
  }
})

after(async () => {
  catalog?.close()
  if (server) await new Promise(resolve => server.close(resolve))
})

test('publishes and edits combo offers with calculated discounts and uploaded media', async () => {
  const publicPath = origin + '/api/v1/special-offers'
  const adminPath = origin + '/api/v1/admin/offers'
  const initial = await (await fetch(publicPath)).json()
  assert.deepEqual(initial.data.map(offer => offer.kind), ['combo', 'combo', 'combo', 'combo', 'combo', 'special'])
  assert.equal((await fetch(adminPath, { headers: authHeaders })).status, 200)

  const draftFields = {
    kind: 'combo',
    title: 'Family celebration box',
    description: 'A festive mix for sharing.',
    details: 'Mysore Pak\nLaddu\nKaju Katli',
    basePricePaise: 100000,
    discountPercent: 20,
    published: false,
  }
  const draftResponse = await fetch(adminPath, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify(draftFields),
  })
  assert.equal(draftResponse.status, 201)
  const draft = (await draftResponse.json()).data
  assert.equal(draft.offerPricePaise, 80000)
  assert.equal((await fetch(publicPath + '/' + draft.id)).status, 404)

  const rejectedPublish = await fetch(adminPath + '/' + draft.id, {
    method: 'PATCH',
    headers: authHeaders,
    body: JSON.stringify({ ...draftFields, published: true }),
  })
  assert.equal(rejectedPublish.status, 400)

  const image = await sharp({ create: { width: 12, height: 12, channels: 3, background: '#cda44d' } }).png().toBuffer()
  const video = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypisom'), Buffer.alloc(20)])
  const publishFields = {
    ...draftFields,
    published: true,
    imageData: 'data:image/png;base64,' + image.toString('base64'),
    videoData: 'data:video/mp4;base64,' + video.toString('base64'),
  }
  const publishResponse = await fetch(adminPath + '/' + draft.id, {
    method: 'PATCH',
    headers: authHeaders,
    body: JSON.stringify(publishFields),
  })
  assert.equal(publishResponse.status, 200)
  const published = (await publishResponse.json()).data
  assert.equal(published.published, true)
  assert.equal(published.offerPricePaise, 80000)
  assert.match(published.imageUrl, /^\/api\/v1\/special-offer-media\/[a-f0-9]{64}$/)
  assert.match(published.videoUrl, /^\/api\/v1\/special-offer-media\/[a-f0-9]{64}$/)
  assert.equal((await fetch(publicPath + '/' + draft.id)).status, 200)

  const imageResponse = await fetch(origin + published.imageUrl)
  assert.equal(imageResponse.status, 200)
  assert.equal(imageResponse.headers.get('content-type'), 'image/webp')
  assert.equal((await sharp(Buffer.from(await imageResponse.arrayBuffer())).metadata()).format, 'webp')
  const videoResponse = await fetch(origin + published.videoUrl, { headers: { Range: 'bytes=4-11' } })
  assert.equal(videoResponse.status, 206)
  assert.equal(videoResponse.headers.get('content-range'), `bytes 4-11/${video.length}`)
  assert.equal((await videoResponse.arrayBuffer()).byteLength, 8)

  const unpublished = await fetch(adminPath + '/' + draft.id, {
    method: 'PATCH', headers: authHeaders, body: JSON.stringify(draftFields),
  })
  const privateOffer = (await unpublished.json()).data
  assert.match(privateOffer.imageUrl, /^\/api\/v1\/admin\/offer-media\//)
  catalog.setCloudMedia(published.imageUrl.split('/').at(-1), 'https://example.invalid/former-cover')
  assert.equal((await fetch(origin + published.imageUrl, { redirect: 'manual' })).status, 404)
  assert.equal((await fetch(origin + privateOffer.imageUrl)).status, 401)
  const preview = await fetch(origin + privateOffer.imageUrl, { headers: authHeaders })
  assert.equal(preview.status, 200)
  assert.match(preview.headers.get('cache-control'), /no-store/)
  assert.equal((await fetch(origin + privateOffer.videoUrl, { headers: { ...authHeaders, Range: 'bytes=4-11' } })).status, 206)

  const invalidDiscount = await fetch(adminPath + '/' + draft.id, {
    method: 'PATCH',
    headers: authHeaders,
    body: JSON.stringify({ ...publishFields, discountPercent: 91 }),
  })
  assert.equal(invalidDiscount.status, 400)
  const remove = await fetch(adminPath + '/' + draft.id, { method: 'DELETE', headers: authHeaders })
  assert.equal(remove.status, 204)
  assert.equal((await fetch(publicPath + '/' + draft.id)).status, 404)
})

test('mixed offer and product bags use server pricing during checkout', async t => {
  const offers = catalogDatabase(':memory:')
  const previous = { RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET }
  process.env.RAZORPAY_KEY_ID = 'rzp_test_fixture'
  process.env.RAZORPAY_KEY_SECRET = randomUUID()
  let calls = 0
  const provider = async (_url, options) => {
    calls++
    return Response.json({ ...JSON.parse(options.body), id: 'order_fixture' })
  }
  const customerOnly = (req, res, next) => {
    if (req.get('X-Fixture-Customer') !== '1') return res.sendStatus(401)
    res.locals.customerUid = 'fixture-customer'
    next()
  }
  let api
  try {
    api = createApp(undefined, offers, true, provider, undefined, undefined, undefined, undefined, undefined, undefined, false, customerOnly)
      .listen(0, '127.0.0.1')
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  t.after(async () => { await new Promise(resolve => api.close(resolve)); offers.close() })
  await once(api, 'listening')
  const endpoint = 'http://127.0.0.1:' + api.address().port + '/api/v1/special-offers'
  const { data } = await (await fetch(endpoint)).json()
  const priced = data.find(offer => offer.discountPaise > 0)
  const quoteOnly = data.find(offer => offer.offerPricePaise === null)
  const { data: delivery } = await (await fetch(endpoint.replace('/special-offers', '/pincodes/600001'))).json()
  const checkout = endpoint.replace('/special-offers', '/checkout/preview')
  const key = randomUUID()
  const product = offers.list()[0].variants[0]
  const pay = (id, signedIn = true, preview = false) => fetch(preview ? checkout : endpoint.replace('/special-offers', '/payments/attempts'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key, ...(signedIn && { 'X-Fixture-Customer': '1' }) },
    body: JSON.stringify({ pincode: '600001', date: delivery.earliestDate, slotId: 'morning',
      items: [{ sku: 'OFFER-' + id, quantity: 2 }, { sku: product.sku, quantity: 1 }] }),
  })
  assert.equal((await pay(priced.id, false)).status, 401)
  assert.equal((await pay(quoteOnly.id)).status, 409)
  assert.equal(calls, 0)
  const preview = await pay(priced.id, false, true)
  assert.equal(preview.status, 200)
  const { data: quote } = await preview.json()
  assert.equal(quote.subtotalPaise, priced.offerPricePaise * 2 + product.pricePaise)
  const response = await pay(priced.id)
  assert.equal(response.status, 201)
  assert.equal((await response.json()).data.amount, quote.totalPaise)
  assert.equal((await pay(priced.id)).status, 200)
  assert.equal(calls, 1)
})

test('an offer picture redirects to a smaller, compressed copy; a video and other addresses stay as they are', async t => {
  const cloud = 'https://res.cloudinary.com/example/'
  const [picture, video, other, legacy] = ['a', 'b', 'c', 'd'].map(letter => letter.repeat(64))
  const stored = { [picture]: cloud + 'image/upload/v1/shop/offer.webp', [video]: cloud + 'video/upload/v1/shop/offer.mp4', [other]: 'https://media.example.test/offer.webp' }
  const catalog = catalogDatabase(':memory:')
  const server = createApp(undefined, { ...catalog, cloudMedia: id => id === legacy ? cloud + 'image/upload/v2/shop/old.webp' : undefined,
    specialOffers: () => ({ publishedCloudUrl: async id => stored[id], hasPublishedMedia: async () => true }) }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { catalog.close(); return new Promise(resolve => server.close(resolve)) })
  const small = 'image/upload/c_limit,w_1200/q_auto/f_auto/'
  for (const [id, target] of [[picture, cloud + small + 'v1/shop/offer.webp'], [legacy, cloud + small + 'v2/shop/old.webp'], [video, stored[video]], [other, stored[other]]]) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/special-offer-media/${id}`, { redirect: 'manual' })
    assert.deepEqual([response.status, response.headers.get('location'), response.headers.get('cache-control')], [302, target, 'no-store'])
  }
})
