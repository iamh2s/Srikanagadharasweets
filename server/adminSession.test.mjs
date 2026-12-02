import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import sharp from 'sharp'
import { createApp } from './dist/server/app.js'
import { catalogDatabase } from './dist/server/catalogDatabase.js'

async function start(t, configured = true, production = false, catalog) {
  const password = randomBytes(24).toString('base64url')
  const settings = { ADMIN_USERNAME: 'test-owner', ADMIN_PASSWORD: configured ? password : '', NODE_ENV: production ? 'production' : 'test' }
  const original = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]))
  let server
  try {
    Object.assign(process.env, settings)
    server = createApp(undefined, catalog, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, true).listen(0, '127.0.0.1')
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const url = origin + '/api/v1/admin/session'
  const login = (overrides = {}) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Request': '1', Origin: production ? origin.replace('http:', 'https:') : origin },
    body: JSON.stringify({ username: 'test-owner', password }),
    ...overrides,
  })
  return { origin, url, login }
}

test('admin access requires a valid session and logout revokes it', async t => {
  const { url, login } = await start(t)
  assert.equal((await fetch(url)).status, 401)
  assert.equal((await login({ body: JSON.stringify({ username: 'test-owner', password: 'incorrect' }) })).status, 401)
  const response = await login()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const { data } = await response.json()
  assert.equal(data.authenticated, true)
  assert.ok(Date.parse(data.expiresAt) > Date.now())
  const cookie = response.headers.get('set-cookie')
  assert.match(cookie, /HttpOnly/i)
  assert.match(cookie, /SameSite=Strict/i)
  const headers = { Cookie: cookie.split(';')[0] }
  assert.equal((await fetch(url, { headers })).status, 200)
  assert.equal((await fetch(url, { method: 'DELETE', headers })).status, 403)
  assert.equal((await fetch(url, { method: 'DELETE', headers: { ...headers, 'X-Admin-Request': '1' } })).status, 204)
  assert.equal((await fetch(url, { headers })).status, 401)
})

test('rejects untrusted origins and oversized bodies and locks out after four failed attempts', async t => {
  const { login, url } = await start(t)
  const status = async () => (await (await fetch(url + '/status')).json()).data.signIn
  assert.equal((await status()).remaining, 4)
  assert.equal((await login({ headers: { 'Content-Type': 'application/json', 'X-Admin-Request': '1', Origin: 'https://elsewhere.invalid' } })).status, 403)
  assert.equal((await login({ body: JSON.stringify({ username: 'x', password: 'x'.repeat(5000) }) })).status, 413)
  for (let i = 0; i < 3; i++) {
    assert.equal((await login({ body: JSON.stringify({ username: 'bad', password: 'bad' }) })).status, 401)
  }
  assert.equal((await status()).remaining, 0)
  assert.equal((await login()).status, 429)
})

test('missing admin configuration leaves admin access closed', async t => {
  const { url, login } = await start(t, false)
  assert.equal((await fetch(url)).status, 503)
  assert.equal((await login()).status, 503)
})

test('production session cookies are restricted to the host and HTTPS', async t => {
  const { login } = await start(t, true, true)
  const res = await login()
  assert.equal(res.status, 200)
  assert.match(res.headers.get('set-cookie'), /^__Host-ks_admin=/)
  assert.match(res.headers.get('set-cookie'), /; Secure/i)
})

test('authenticated product edits persist across catalog restarts and preserve public identity', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'ks-catalog-'))
  const path = join(directory, 'catalog.sqlite')
  const catalog = catalogDatabase(path)
  t.after(() => {
    catalog.close()
    unlinkSync(path)
    rmdirSync(directory)
  })
  const { origin, url, login } = await start(t, true, false, catalog)
  const inquiryId = randomUUID()
  const inquiryPath = origin + '/api/v1/admin/inquiries'
  const inquiryBody = { name: 'Fixture Guest', email: 'fixture@example.invalid', phone: '+919000000000', subject: 'Bulk order', message: 'Sample enquiry',
    location: { country: 'India', state: 'Tamil Nadu', city: 'Chennai', pincode: '600001' } }
  const submitInquiry = (body, id = inquiryId) => fetch(origin + '/api/v1/inquiries', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Inquiry-Request': '1', 'Idempotency-Key': id },
    body: JSON.stringify(body),
  })
  assert.equal((await submitInquiry(inquiryBody)).status, 201)
  assert.equal((await submitInquiry(inquiryBody)).status, 200)
  const notificationQueue = catalog.referenceNotifications()
  const messages = []
  const deliver = async (recipient, subject, message) => messages.push({ recipient, subject, message })
  const firstTry = 10_000
  assert.equal(await notificationQueue.deliver('sms', async () => { throw Error('temporary failure') }, () => firstTry), true)
  assert.equal(await notificationQueue.deliver('sms', deliver, () => firstTry), false)
  assert.equal(await notificationQueue.deliver('email', deliver, () => firstTry), true)
  assert.equal(await notificationQueue.deliver('sms', deliver, () => firstTry + 30_000), true)
  assert.equal(await notificationQueue.deliver('email', deliver, () => firstTry + 30_000), false)
  assert.deepEqual(messages.map(row => row.recipient), [inquiryBody.email, inquiryBody.phone])
  assert.ok(messages.every(row => row.message.includes(inquiryId)))
  assert.equal((await submitInquiry({ ...inquiryBody, message: 'Changed' })).status, 409)
  assert.equal((await fetch(inquiryPath)).status, 401)
  const editUrl = origin + '/api/v1/admin/products/1'
  const fields = { name: 'Test Mysore Pak', category: 'Ghee Sweets', pricePaise: { '250g': 18050, '500g': 35000, '1kg': 68000 }, inStock: false }
  const request = { method: 'PATCH', body: JSON.stringify(fields) }
  const headers = { 'Content-Type': 'application/json', 'X-Admin-Request': '1', Origin: origin }
  assert.equal((await fetch(editUrl, { ...request, headers })).status, 401)
  const session = await login()
  const authenticated = { ...headers, Cookie: session.headers.get('set-cookie').split(';')[0] }
  const inbox = (await (await fetch(inquiryPath, { headers: authenticated })).json()).data
  assert.equal(inbox.length, 1)
  assert.equal(inbox[0].message, inquiryBody.message)
  assert.deepEqual(inbox[0].location, inquiryBody.location)
  const resolved = await fetch(inquiryPath + '/' + inquiryId, {
    method: 'PATCH', headers: authenticated, body: JSON.stringify({ status: 'Resolved' }),
  })
  assert.equal(resolved.status, 200)
  assert.equal((await resolved.json()).data.status, 'Resolved')
  assert.equal((await fetch(editUrl, { ...request, headers: { ...authenticated, Origin: 'https://elsewhere.invalid' } })).status, 403)
  assert.equal((await fetch(editUrl, { ...request, headers: authenticated, body: JSON.stringify({ ...fields, id: 100 }) })).status, 400)
  assert.equal((await fetch(editUrl.replace(/1$/, '999'), { ...request, headers: authenticated })).status, 404)
  const patch = (body) => fetch(editUrl, { ...request, headers: authenticated, body: JSON.stringify(body) })
  assert.equal((await patch({ ...fields, image: 'javascript:alert(1)' })).status, 400)
  assert.equal((await patch({ ...fields, imageData: 'data:image/png;base64,' + Buffer.alloc(40).toString('base64') })).status, 400)
  assert.equal((await patch({ ...fields, bestSeller: true, videoData: 'data:video/mp4;base64,' + Buffer.alloc(40).toString('base64') })).status, 400)
  const upload = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#d6a65d' } }).png().toBuffer()
  const description = 'Test description saved with a new product photo.'
  const edited = await patch({ ...fields, description, imageData: 'data:image/png;base64,' + upload.toString('base64') })
  assert.equal(edited.status, 200)
  const { data } = await edited.json()
  assert.equal(data.slug, 'mysore-pak')
  assert.equal(data.variants[0].sku, 'KS-1-250g')
  assert.equal(data.variants[0].pricePaise, 18050)
  assert.equal(data.inStock, false)
  assert.equal(data.description, description)
  assert.match(data.image, /^\/api\/v1\/catalog-images\/[a-f0-9]{64}$/)
  const photo = await fetch(origin + data.image)
  assert.equal(photo.status, 200)
  assert.equal(photo.headers.get('Content-Type'), 'image/webp')
  assert.match(photo.headers.get('cache-control'), /immutable/)
  assert.equal((await sharp(Buffer.from(await photo.arrayBuffer())).metadata()).format, 'webp')
  const video = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypisom'), Buffer.alloc(24)])
  const videoEdit = await patch({ ...fields, bestSeller: true, videoData: 'data:video/mp4;base64,' + video.toString('base64') })
  assert.equal(videoEdit.status, 200)
  const { data: videoProduct } = await videoEdit.json()
  assert.match(videoProduct.videoUrl, /^\/api\/v1\/catalog-videos\/[a-f0-9]{64}$/)
  const videoResponse = await fetch(origin + videoProduct.videoUrl, { headers: { Range: 'bytes=4-11' } })
  assert.equal(videoResponse.status, 206)
  assert.equal(videoResponse.headers.get('content-type'), 'video/mp4')
  assert.equal(videoResponse.headers.get('content-range'), `bytes 4-11/${video.length}`)
  assert.deepEqual(Buffer.from(await videoResponse.arrayBuffer()), video.subarray(4, 12))
  const videoRemoval = await patch({ ...fields, bestSeller: true, videoData: null })
  assert.equal(videoRemoval.status, 200)
  assert.equal((await videoRemoval.json()).data.videoUrl, null)
  assert.equal((await fetch(origin + videoProduct.videoUrl)).status, 404)
  const add = () => fetch(origin + '/api/v1/admin/products', {
    method: 'POST', headers: authenticated, body: JSON.stringify({
      ...fields, name: 'Disposable bestseller', description, image: data.image, bestSeller: true,
    }),
  })
  const added = await add()
  assert.equal(added.status, 201)
  const { data: newProduct } = await added.json()
  assert.equal(newProduct.bestSeller, true)
  assert.equal((await add()).status, 409)
  assert.equal((await fetch(origin + '/api/v1/products/' + newProduct.slug)).status, 200)
  const remove = await fetch(origin + '/api/v1/admin/products/' + newProduct.id, { method: 'DELETE', headers: authenticated })
  assert.equal(remove.status, 204)
  assert.equal((await fetch(origin + '/api/v1/products/' + newProduct.slug)).status, 404)
  const read = await fetch(origin + '/api/v1/products/mysore-pak')
  assert.deepEqual((await read.json()).data, data)
  const removeInquiry = (suffix, headers = authenticated) => fetch(inquiryPath + suffix, { method: 'DELETE', headers })
  assert.equal((await removeInquiry('/' + inquiryId, headers)).status, 401)
  assert.equal((await removeInquiry('').then(r => r.status)), 400)
  assert.equal((await removeInquiry('/' + inquiryId).then(r => r.json())).data.archived, 1)
  assert.equal((await submitInquiry(inquiryBody)).status, 200)
  assert.deepEqual((await (await fetch(inquiryPath, { headers: authenticated })).json()).data, [])
  assert.equal((await submitInquiry(inquiryBody, randomUUID())).status, 201)
  assert.equal((await removeInquiry('', { ...authenticated, 'X-Admin-Confirm': 'archive-all' }).then(r => r.json())).data.archived, 1)
  const auditUrl = origin + '/api/v1/admin/audit'
  assert.equal((await fetch(auditUrl)).status, 401)
  assert.equal((await fetch(auditUrl + '?days=0', { headers: authenticated })).status, 400)
  const audit = (await (await fetch(auditUrl, { headers: authenticated })).json()).data.events
  assert.ok(audit.some(event => event.action === 'Product created'))
  assert.ok(audit.some(event => event.action === 'Product edited' && event.detail.includes('Price')))
  assert.ok(audit.some(event => event.action === 'Product archived'))
  assert.ok(audit.some(event => event.action === 'Enquiry status saved' && event.detail === 'New → Resolved'))
  assert.ok(audit.some(event => event.action === 'Enquiry archived' && event.actor === 'test-owner'))
  const analytics = (await (await fetch(origin + '/api/v1/admin/analytics', { headers: authenticated })).json()).data
  assert.deepEqual(analytics.inquiryTopics, [{ label: 'Bulk order', count: 2 }])
  assert.equal((await fetch(url, { method: 'DELETE', headers: authenticated })).status, 204)
  assert.equal((await fetch(editUrl, { ...request, headers: authenticated })).status, 401)
  const reopened = catalogDatabase(path)
  try {
    assert.deepEqual(reopened.list().find(product => product.id === 1), data)
    assert.equal(reopened.list().some(product => product.id === newProduct.id), false)
    assert.deepEqual(reopened.inquiries().list(), [])
  } finally {
    reopened.close()
  }
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const retained = db.prepare('SELECT status, location FROM customer_inquiries WHERE id = ?').get(inquiryId)
    assert.equal(retained.status, 'Resolved')
    assert.deepEqual(JSON.parse(retained.location), inquiryBody.location)
    assert.equal(db.prepare('SELECT actor FROM admin_inquiry_archives WHERE id = ?').get(inquiryId).actor, 'test-owner')
    const row = db.prepare("SELECT actor, before_edit, after_edit FROM catalog_history WHERE json_type(after_edit, '$.name') IS NOT NULL").get()
    assert.equal(row.actor, 'test-owner')
    assert.equal(JSON.parse(row.before_edit).name, 'Mysore Pak')
    const { inStock, ...productFields } = fields
    assert.deepEqual(JSON.parse(row.after_edit), { ...productFields, description, image: data.image })
    const stock = db.prepare("SELECT actor, before_edit, after_edit FROM catalog_history WHERE json_type(after_edit, '$.inStock') IS NOT NULL").get()
    assert.equal(stock.actor, 'test-owner')
    assert.deepEqual(JSON.parse(stock.before_edit), { inStock: 1 })
    assert.deepEqual(JSON.parse(stock.after_edit), { inStock: Number(inStock) })
  } finally {
    db.close()
  }
})
