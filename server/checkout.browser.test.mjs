import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readdirSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import express from 'express'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './dist/server/generated/prisma/client.js'
import { createApp } from './dist/server/app.js'
import { catalogDatabase } from './dist/server/catalogDatabase.js'
import { commercePaymentRoutes } from './dist/server/infrastructure/commercePayments.js'
import { adminMedia } from './dist/server/infrastructure/adminMedia.js'
import { postgresAdminRoutes } from './dist/server/infrastructure/postgresAdmin.js'
import { postgresCatalog } from './dist/server/infrastructure/postgresCatalog.js'
import { postgresEnquiries } from './dist/server/infrastructure/postgresEnquiries.js'
import { foundationSpecialOfferStore } from './dist/server/infrastructure/foundationSpecialOffers.js'
import { customerOrderRoutes } from './dist/server/infrastructure/customerOrders.js'
import { deliveryZoneStore } from './dist/server/infrastructure/deliveryZoneStore.js'
import { firebaseIdentity } from './dist/server/infrastructure/firebaseIdentity.js'
import { identityRoutes } from './dist/server/security/identity.js'

const pause = () => new Promise(resolve => setTimeout(resolve, 100))

// limit: how long a CDP call may take; a test that drives a slow page under load can raise it.
async function openChrome(t, { limit = 5000 } = {}) {
  const profile = await mkdtemp(join(tmpdir(), 'sks-browser-pilot-'))
  const chrome = spawn(process.env.SKS_TEST_CHROME, ['--headless=new', '--remote-debugging-port=0',
    '--user-data-dir=' + profile, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
  const exited = new Promise(resolve => chrome.once('exit', resolve))
  // Chrome holds its profile until it exits; delete it then, or every test leaves about 20 MB in the temp folder.
  t.after(async () => {
    chrome.kill()
    if (chrome.pid !== undefined) { // a Chrome that never started has no exit to wait for
      // A Chrome that ignores the kill must not hang the job: force it after 10 s, and stop waiting after 20 s.
      const force = setTimeout(() => chrome.kill('SIGKILL'), 10_000)
      const giveUp = new Promise(resolve => setTimeout(resolve, 20_000).unref())
      await Promise.race([exited, giveUp])
      clearTimeout(force)
    }
    // shortcut: a profile still locked after the retries stays behind; make this throw if leftovers come back.
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {})
  })
  let startupError
  chrome.once('error', error => { startupError = error.code ?? error.name })
  let startupOutput = ''
  chrome.stderr.setEncoding('utf8').on('data', chunk => {
    startupOutput = (startupOutput + chunk).slice(-3000)
  })
  const startupDeadline = Date.now() + 20_000
  let port
  while (!port && !startupError && chrome.exitCode === null && chrome.signalCode === null && Date.now() < startupDeadline) {
    try { port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\s+/)[0] }
    catch { await pause() }
  }
  assert.ok(port, ['Chrome DevTools did not start', startupError ?? chrome.exitCode ?? chrome.signalCode ?? 'timeout',
    startupOutput.trim()].filter(Boolean).join('\n'))
  const [page] = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  t.after(() => ws.close())
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  const replies = new Map()
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data)
    const reply = replies.get(message.id)
    if (!reply) return
    replies.delete(message.id)
    clearTimeout(reply.timeout)
    if (message.error) reply.reject(new Error(message.error.message + ' (' + reply.method + ')'))
    else reply.resolve(message.result)
  }
  let id = 0
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const next = ++id
    const timeout = setTimeout(() => {
      replies.delete(next)
      reject(new Error('Chrome command timed out: ' + method + ' ' + (params.expression ?? '')))
    }, method === 'Page.navigate' ? 20_000 : limit) // navigate answers only once the first document commits, which a cold server can delay
    replies.set(next, { resolve, reject, timeout, method })
    ws.send(JSON.stringify({ id: next, method, params }))
  })
  async function run(expression) {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result?.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result?.result?.value
  }
  async function wait(expression) {
    for (let i = 0; i < 120; i++) { if (await run(expression)) return; await pause() }
    throw new Error('Expected browser state: ' + expression)
  }
  return { ws, send, run, wait }
}

test('configured checkout and the admin review queue work in Chrome using disposable services', { timeout: 180_000 }, async t => {
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  const database = new URL(connectionString)
  assert.equal(database.hostname, '127.0.0.1')
  assert.match(database.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  assert.ok(process.env.SKS_TEST_CHROME)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  const catalog = catalogDatabase(':memory:')
  const dist = resolve('server/data/checkout-browser-dist')
  const html = await readFile(join(dist, 'index.html'))
  const headers = JSON.parse(await readFile('vercel.json', 'utf8')).routes[0].headers
  assert.equal(headers['X-Frame-Options'], 'DENY')
  assert.match(headers['Content-Security-Policy'], /frame-ancestors 'none'/)
  const connectSrc = headers['Content-Security-Policy'].split(';')
    .map(directive => directive.trim().split(/\s+/)).find(([name]) => name === 'connect-src')
  assert.ok(connectSrc?.includes('https://apis.google.com'))
  assert.ok(connectSrc.includes('https://www.google.com/images/cleardot.gif'))
  assert.ok(!connectSrc.some(source => ['*', 'https:', 'http:', 'https://*'].includes(source)))
  assert.equal(headers['Cross-Origin-Opener-Policy'], 'same-origin-allow-popups')
  const web = express()
  web.use((req, res, next) => {
    if (!req.path.startsWith('/api/')) res.set(headers)
    next()
  })
  let api
  web.use((req, res, next) => req.url.startsWith('/api/') ? api(req, res, next) : next())
  web.use(express.static(dist))
  web.get(/.*/, (_req, res) => res.type('html').send(html))
  const server = web.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise(resolve => {
      server.close(resolve)
      server.closeAllConnections()
    })
    catalog.close()
    await db.$disconnect()
  })
  const origin = 'http://127.0.0.1:' + server.address().port
  const sessions = new Map()
  const users = { 'browser-customer-fixture-token': 'fixture-buyer', 'browser-superadmin-fixture-token': 'fixture-admin' }
  const profileService = firebaseIdentity(db, null, 'fixture-pilot')
  const savedDetails = { name: 'Fixture Buyer', email: 'buyer@example.invalid', contact: '9000000000',
    street: '42 Example Road', city: 'Ambur', state: 'Tamil Nadu', pin: '635802' }
  const identity = identityRoutes({
    verify: async token => users[token] ? { uid: users[token], provider: 'google.com', emailVerified: true,
      authTime: Math.floor(Date.now() / 1000), mfa: false } : null,
    account: async () => ({ disabled: false, validAfter: 0 }),
    activeAdmin: async uid => uid === 'fixture-admin',
    activeCustomer: async uid => uid === 'fixture-buyer',
    checkoutProfile: profileService.checkoutProfile, saveCheckoutDetails: profileService.saveCheckoutDetails,
    registerCustomer: async uid => uid === 'fixture-buyer',
    recordAdminLogin: async () => {}, allowSignIn: async () => true, recordFailedSignIn: async () => {}, revokeFirebase: async () => {},
    sessions: {
      issue: async (key, payload) => { sessions.set(key, payload) }, read: async key => sessions.get(key) ?? null,
      remove: async key => { sessions.delete(key) }, revokeAll: async () => {},
    },
  }, { authOrigin: origin, secure: false, captcha: { siteKey: 'fixture', verify: async token => token === 'fixture-captcha' } })
  const secret = randomUUID()
  const created = new Map()
  // The orders Razorpay has money for. The page asks as soon as the window closes, so an order is added only once the admin should find its payment.
  const settled = new Set()
  function capture(id) {
    return { id: 'pay_fixture' + id.replace('order_fixture', ''), order_id: id,
      amount: created.get(id).amount, currency: 'INR', status: 'captured', created_at: Math.floor(Date.now() / 1000) }
  }
  const provider = async (url, init) => {
    if (url.endsWith('/orders')) {
      const order = { ...JSON.parse(init.body), id: 'order_fixture' + (created.size + 1) }
      created.set(order.id, order)
      return Response.json(order)
    }
    if (url.endsWith('/payments')) {
      const id = url.split('/').at(-2)
      return Response.json({ items: settled.has(id) ? [capture(id)] : [] })
    }
    return Response.json(capture(url.split('/').at(-1).replace('pay_fixture', 'order_fixture')))
  }
  const orders = customerOrderRoutes(db, identity.customerOnly)
  const payments = commercePaymentRoutes(db, identity.customerOnly, { keyId: 'rzp_test_fixture', keySecret: secret },
    provider, Date.now, identity.adminOnly)
  await db.administrator.create({ data: { firebaseUid: 'fixture-admin', isOwner: true, email: 'browser.owner@gmail.com' } })
  // Picture uploads stop here: the stub answers as Cloudinary would, for a fixture cloud.
  const cloud = process.env.CLOUDINARY_CLOUD_NAME
  process.env.CLOUDINARY_CLOUD_NAME = 'fixture'
  t.after(() => { if (cloud === undefined) delete process.env.CLOUDINARY_CLOUD_NAME; else process.env.CLOUDINARY_CLOUD_NAME = cloud })
  const uploads = []
  const media = adminMedia(async file => { uploads.push(file); return { url: 'https://res.cloudinary.com/fixture/image/upload/v1/category-' + uploads.length + '.webp' } })
  const admin = postgresAdminRoutes(db, foundationSpecialOfferStore(db), identity.adminOnly, media,
    { byEmail: async () => null, byUid: async () => null }, { catalogSource: 'bundled', checkoutMode: 'razorpay_test' })
  // One browser client makes well over 240 requests a minute across this whole flow; the limiter has its own tests.
  // The storefront reads its offers from PostgreSQL, as the live checkout does, so the offer the shopper adds is the row the order route prices.
  api = createApp(2000, { ...catalog, specialOffers: () => foundationSpecialOfferStore(db) }, false, undefined, async () => true, identity.router, postgresCatalog(db), orders, payments,
    undefined, false, undefined, undefined, true, undefined, { admin, enquiries: postgresEnquiries(db), origin }, undefined, deliveryZoneStore(db).find,
    undefined, { open: true, closing: false })
  assert.equal(await db.commerceOrder.count(), 0)
  await db.customer.create({ data: { firebaseUid: 'fixture-buyer', checkoutDetails: savedDetails } })
  // The courier-charge migration opens every zone at no charge: close all but local, so a PIN outside it is refused below. The buyer is local, at a fixture charge.
  await db.deliveryZone.updateMany({ where: { id: { not: 'local' } }, data: { mode: 'CLOSED', chargePaise: null, minDays: null, maxDays: null } })
  await db.deliveryZone.update({ where: { id: 'local' }, data: { mode: 'FIXED', chargePaise: 5000 } })
  const { data: delivery } = await (await fetch(origin + '/api/v1/pincodes/635802')).json()
  const fixtureProduct = await db.product.create({ data: {
    name: 'Fixture Mysore Pak', slug: 'fixture-mysore-pak', description: 'Browser fixture', stockLeftGrams: 2 * 250,
    category: { create: { name: 'Fixture', slug: 'fixture' } },
    variants: { create: [
      { sku: 'KS-1-250g', weightGrams: 250, pricePaise: 18000 },
      { sku: 'KS-1-500g', weightGrams: 500, pricePaise: 35000 },
      { sku: 'KS-1-1kg', weightGrams: 1000, pricePaise: 64000 },
    ] },
  } })
  const { ws, send, run, wait } = await openChrome(t)
  let confirmations = 0
  const evaluateResponse = ws.onmessage
  ws.onmessage = event => {
    const message = JSON.parse(event.data)
    if (message.method === 'Page.javascriptDialogOpening' && message.params.type === 'confirm') {
      confirmations++
      void send('Page.handleJavaScriptDialog', { accept: true })
    }
    evaluateResponse(event)
  }
  const click = label => run(`Array.from(document.querySelectorAll('button')).find(button=>button.textContent.trim()===${JSON.stringify(label)}).click()`)
  const signIn = (idToken, intent) => run(`fetch('/api/v1/auth/session',{method:'POST',headers:{'Content-Type':'application/json','X-SKS-Auth':'1'},body:${JSON.stringify(JSON.stringify({ idToken, intent, captchaToken: 'fixture-captcha' }))}}).then(r=>r.status)`)
  await send('Page.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  const signature = createHmac('sha256', secret).update('order_fixture1|pay_fixture1').digest('hex')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    if(location.origin===${JSON.stringify(origin)}) {
      localStorage.setItem('kanagadhara.cart.v2','[{"productId":1,"weight":"250g","quantity":1}]');
      window.Razorpay=class { constructor(options){this.options=options} open(){
        if(this.options.order_id==='order_fixture1') this.options.handler({razorpay_order_id:'order_fixture1',razorpay_payment_id:'pay_fixture1',razorpay_signature:'${signature}'});
        else this.options.modal.ondismiss();
      }}
    }` })
  await send('Page.navigate', { url: origin + '/account/addresses' })
  await wait("document.body?.innerText.includes('Delivery details can be saved to your account')")
  assert.equal(await run(`(() => {
    localStorage.setItem('kanagadhara.demo.addresses.v1', JSON.stringify([{name:'Private Fixture',street:'12 Old Lane',city:'Chennai',state:'Tamil Nadu',pin:'600001'}]));
    return !!document.querySelector('.customer-commerce form');
  })()`), false)
  await send('Page.reload')
  await wait("document.body?.innerText.includes('Delivery details can be saved to your account')")
  assert.equal(await run("document.body?.innerText.includes('Private Fixture')"), false)
  await send('Page.navigate', { url: origin + '/checkout' })
  await wait("document.body?.innerText.includes('Sign in before payment')")
  assert.equal(await run("document.querySelector('a[href=\"/account?next=checkout\"]') !== null"), true)
  await wait("Boolean(document.querySelector('.store-welcome a[href*=account]'))")
  await click('Look around')
  await wait("Boolean(document.querySelector('.store-welcome a[href*=cookies]'))")
  assert.equal(await run("document.querySelector('.store-welcome a[href*=cookies]').pathname"), '/cookies')
  await click('Essential only')
  await run("document.querySelector('a[href*=\u0022next=checkout\u0022]').click()")
  await wait("location.pathname === '/account' && document.body?.innerText.includes('Continue with Google')")
  assert.equal(await signIn('browser-customer-fixture-token', 'customer'), 200)
  await send('Page.reload')
  await wait("location.pathname==='/checkout' && document.querySelector('input[name=email]')?.value==='buyer@example.invalid'")
  assert.equal(await run("document.querySelector('input[autocomplete=street-address]').value"), savedDetails.street)
  assert.equal(await run("document.querySelector('input[name=pincode]').value"), savedDetails.pin)
  // What a shopper types: a Chennai address (PIN 600001) and the fixture phone number.
  const typedDetails = { pincode: '600001', street: '12 Example Street', city: 'Chennai', state: 'Tamil Nadu', contact: '9000000000', name: 'Sample Guest' }
  const fillDetails = async () => {
    await run(`(() => {
      for (const [name, value] of ${JSON.stringify(Object.entries(typedDetails))}) {
        const field = document.querySelector('.customer-commerce input[name=' + name + ']');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field, value);
        field.dispatchEvent(new Event('input',{bubbles:true}));
      }
    })()`)
    await wait("document.querySelector('input[name=pincode]')?.value==='600001'")
  }
  async function review() {
    await fillDetails()
    await run(`(() => {
      const field = document.querySelector('input[name=email]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,'fixture@example.invalid');
      field.dispatchEvent(new Event('input',{bubbles:true}));
    })()`)
    await run("Array.from(document.querySelectorAll('label')).find(el => el.textContent.includes('Save these details')).querySelector('input').click()")
    await run("document.querySelector('.customer-commerce form').requestSubmit()")
    await wait("document.body?.innerText.includes('Reserve stock and calculate total')")
  }
  async function reserve() {
    await review()
    await click('Reserve stock and calculate total')
    await wait("document.body?.innerText.includes('Pay with Razorpay')")
  }
  const reviewText = heading => `[...document.querySelectorAll('.customer-commerce h3')].find(h => h.textContent === '${heading}')?.nextElementSibling.textContent`
  // The saved local PIN: the server's charge, and the morning or afternoon slot.
  await run("document.querySelector('.customer-commerce form').requestSubmit()")
  await wait("document.body?.innerText.includes('Reserve stock and calculate total')")
  assert.equal(await run(reviewText('Delivery charge')), '₹50')
  assert.deepEqual(await run("[...document.querySelectorAll('select[name=delivery-slot] option')].map(option => option.textContent)"), ['09:00–12:00 IST', '14:00–18:00 IST'])
  await click('Edit details')
  // Every other zone is still closed: the sample PIN 600001 (Tamil Nadu) asks the shopper to call the shop.
  await wait("Boolean(document.querySelector('input[name=pincode]'))")
  await fillDetails()
  await run("document.querySelector('.customer-commerce form').requestSubmit()")
  await wait("document.querySelector('.customer-commerce [role=alert]')?.textContent.startsWith('Delivery to this PIN code isn’t open yet.')")
  assert.match(await run("document.querySelector('.customer-commerce [role=alert] a').getAttribute('href')"), /^tel:\+91\d{10}$/)
  // The message takes focus a frame after it shows, so it is read.
  await wait("document.activeElement === document.querySelector('.customer-commerce [role=alert]')")
  assert.equal(await db.commerceOrder.count(), 0)
  // A zone at ₹0 means the courier charge comes later by email: Reserve waits for the buyer's tick, which is never pre-ticked.
  await db.deliveryZone.update({ where: { id: 'tamil-nadu' }, data: { mode: 'FIXED', chargePaise: 0, minDays: 2, maxDays: 4 } })
  await run("document.querySelector('.customer-commerce form').requestSubmit()")
  await wait("document.body?.innerText.includes('Reserve stock and calculate total')")
  const reserveDisabled = "[...document.querySelectorAll('button')].find(button => button.textContent === 'Reserve stock and calculate total')?.disabled"
  assert.equal(await run("document.querySelector('input[name=courier-delivery]')?.checked"), false)
  assert.equal(await run(reserveDisabled), true)
  assert.equal(await run("document.body.innerText.includes('Tick the box above to continue.')"), true)
  await run("document.querySelector('input[name=courier-delivery]').click()")
  await wait(reserveDisabled + ' === false')
  assert.equal(await db.commerceOrder.count(), 0)
  await click('Edit details')
  await wait("Boolean(document.querySelector('input[name=pincode]'))")
  // Once an admin opens Tamil Nadu, the same PIN shows its charge, the dispatch date and when the order should arrive.
  await db.deliveryZone.update({ where: { id: 'tamil-nadu' }, data: { mode: 'FIXED', chargePaise: 9000, minDays: 2, maxDays: 4 } })
  await reserve()
  const words = date => new Intl.DateTimeFormat('en-IN', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(date + 'T00:00:00Z'))
  const plusDays = days => new Date(Date.parse(delivery.earliestDate) + days * 86_400_000).toISOString().slice(0, 10)
  assert.equal(await run(reviewText('Delivery charge')), '₹90')
  assert.equal(await run(reviewText('Delivery')), `Dispatched on ${words(delivery.earliestDate)}. Arrives between ${words(plusDays(2))} and ${words(plusDays(4))}.`)
  assert.equal(await run("Boolean(document.querySelector('select[name=delivery-slot]'))"), false, 'a courier zone has no time slot')
  assert.equal(await run("[...document.querySelectorAll('.cc-total')].find(row => row.textContent.startsWith('Delivery'))?.querySelector('strong').textContent"), '₹90', 'the reserved order’s charge comes from the server')
  assert.equal((await db.customer.findUniqueOrThrow({ where: { firebaseUid: 'fixture-buyer' } })).checkoutDetails.email, 'fixture@example.invalid')
  await click('Pay with Razorpay')
  await wait("location.pathname==='/payment/status' && document.body?.innerText.includes('Order confirmed')")
  await send('Page.reload')
  await wait("document.body?.innerText.includes('Order confirmed')")
  assert.equal((await db.product.findUniqueOrThrow({ where: { slug: 'fixture-mysore-pak' } })).stockLeftGrams / 250, 1)
  await send('Page.navigate', { url: origin + '/checkout' })
  await wait("Boolean(document.querySelector('input[name=pincode]'))")
  await reserve()
  await click('Pay with Razorpay')
  await wait("document.body?.innerText.includes('Payment not completed')")
  assert.equal(await signIn('browser-superadmin-fixture-token', 'admin'), 200)
  assert.equal(await run("fetch('/api/v1/auth/me').then(async response => (await response.json()).data.role)"), 'customer')
  assert.equal(await run("fetch('/api/v1/auth/me?intent=admin').then(async response => (await response.json()).data.role)"), 'superAdmin')
  await send('Page.navigate', { url: origin + '/adminofkanagadhara' })
  await wait("document.body?.innerText.includes('Check Razorpay')")
  settled.add('order_fixture' + created.size)
  await click('Check Razorpay')
  await wait("document.body?.innerText.includes('Payment confirmed and stock updated.')")
  assert.equal((await db.product.findUniqueOrThrow({ where: { slug: 'fixture-mysore-pak' } })).stockLeftGrams / 250, 0)
  assert.equal(await db.commerceOrder.count({ where: { paymentState: 'PAID' } }), 2)

  // R17 coupons, driven in Chrome: the admin adds TEST10 through the real route, a wrong code is refused at the box, an empty box
  // goes on, a real code in lower case is applied by the server alone, and the order screens show the coupon line.
  const couponAdd = await run(`(async () => {
    const { data } = await fetch('/api/v1/auth/me?intent=admin').then(result => result.json());
    return (await fetch('/api/v1/admin/coupons', {
      method:'POST', headers:{'Content-Type':'application/json','X-SKS-Auth':'1','X-CSRF-Token':data.csrfToken},
      body:JSON.stringify({code:'TEST10',percentOff:10}),
    })).status;
  })()`)
  assert.equal(couponAdd, 201)
  await db.product.update({ where: { slug: 'fixture-mysore-pak' }, data: { stockLeftGrams: 5 * 250 } })
  const couponBox = "document.querySelector('input[name=coupon-code]')"
  const typeCode = async text => {
    await run(`(field => { field.focus(); field.select() })(${couponBox})`)
    await send('Input.insertText', { text })
  }
  const ordersBefore = await db.commerceOrder.count()
  await send('Page.navigate', { url: origin + '/checkout' })
  await wait("Boolean(document.querySelector('input[name=pincode]'))")
  await review()
  await typeCode('nosuchcode')
  assert.equal(await run(`${couponBox}.value`), 'NOSUCHCODE', 'the box shows capitals')
  await click('Reserve stock and calculate total')
  await wait("document.activeElement?.matches('.cc-stack [role=alert]') && document.activeElement.textContent.length > 0")
  assert.equal(await db.commerceOrder.count(), ordersBefore, 'a refused code reserves nothing')
  // Emptying the box lets the shopper go on, with no discount.
  await run(`(field => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,''); field.dispatchEvent(new Event('input',{bubbles:true})) })(${couponBox})`)
  await click('Reserve stock and calculate total')
  await wait("document.body?.innerText.includes('Pay with Razorpay')")
  assert.equal(await db.commerceOrder.count(), ordersBefore + 1)
  assert.equal(await run("[...document.querySelectorAll('.cc-total')].some(row => row.textContent.startsWith('Coupon'))"), false)
  // A real code, typed in lower case: the server's discount and total, at 320 and 1440 px without sideways scrolling.
  await send('Page.navigate', { url: origin + '/checkout' })
  await wait("Boolean(document.querySelector('input[name=pincode]'))")
  await review()
  await typeCode('test10')
  assert.equal(await run(`${couponBox}.value`), 'TEST10')
  await click('Reserve stock and calculate total')
  await wait("document.body?.innerText.includes('Pay with Razorpay')")
  const couponOrder = await db.commerceOrder.findFirstOrThrow({ orderBy: { createdAt: 'desc' } })
  assert.deepEqual([couponOrder.couponCode, couponOrder.couponPercent, couponOrder.subtotalPaise, couponOrder.discountPaise, couponOrder.totalPaise],
    ['TEST10', 10, 18000, 1800, 25200])
  assert.deepEqual(await run("[...document.querySelectorAll('.cc-total')].map(row => row.textContent).filter(text => !text.startsWith('Estimated'))"),
    ['Items₹180', 'Coupon TEST10 (10% off sweets)−₹18', 'Delivery₹90', 'Total₹252'])
  for (const width of [320, 1440]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 600 })
    assert.equal(await run('document.documentElement.scrollWidth <= innerWidth'), true, 'checkout with a coupon at ' + width + ' px')
    assert.ok(await run(`${couponBox}.getBoundingClientRect().height >= 44`), 'the coupon box is 44 px or more at ' + width + ' px')
  }
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  // The gateway is asked for the discounted total, and the admin's Check Razorpay settles it.
  await click('Pay with Razorpay')
  await wait("document.body?.innerText.includes('Payment not completed')")
  assert.equal(created.get('order_fixture3').amount, 25200, 'Razorpay is asked for the discounted total')
  await send('Page.navigate', { url: origin + '/adminofkanagadhara' })
  await wait("document.body?.innerText.includes('Check Razorpay')")
  settled.add('order_fixture' + created.size)
  await click('Check Razorpay')
  await wait("document.body?.innerText.includes('Payment confirmed and stock updated.')")
  // The shopper's order details and the admin's order view both show the coupon line.
  await send('Page.navigate', { url: origin + '/account/orders/' + couponOrder.id })
  await wait("document.body?.innerText.includes('Coupon TEST10 (10% off sweets)')")
  assert.equal(await run("[...document.querySelectorAll('.customer-commerce p')].find(p => p.textContent.startsWith('Coupon TEST10'))?.textContent"), 'Coupon TEST10 (10% off sweets) −₹18')
  await send('Page.navigate', { url: origin + '/adminofkanagadhara/orders' })
  await wait("[...document.querySelectorAll('.ks-admin-order-details dt')].some(dt => dt.textContent === 'Coupon TEST10 (10% off sweets)')")
  assert.equal(await run("[...document.querySelectorAll('.ks-admin-order-details dt')].find(dt => dt.textContent === 'Coupon TEST10 (10% off sweets)').nextElementSibling.textContent"), '−₹18')
  // R19 offer boxes, driven in Chrome: ASSORTED SWEETS goes in the bag with a sweet, the shopper sees estimates and the coupon note,
  // the reserved order shows only the server's amounts (the coupon takes its percent off the sweets alone), and after the test
  // payment the order is PAID, with the offer line and the call line.
  await db.product.update({ where: { slug: 'fixture-mysore-pak' }, data: { stockLeftGrams: 9 * 250 } })
  const box = await db.specialOffer.findFirstOrThrow({ where: { seedKey: 'assorted-sweets' } })
  assert.equal(box.basePricePaise, 75000)
  await send('Page.navigate', { url: origin + '/special-offers' })
  await wait("[...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Add to cart')")
  await click('Add to cart')
  // Adding no longer opens the bag drawer: a dark message with a close button shows, and the nav bag button opens the bag.
  await wait("Boolean(document.querySelector('.atb-region [aria-label=\"Close message\"]'))")
  assert.equal(await run("document.querySelector('.atb-region [role=status]').textContent"), 'ASSORTED SWEETS added to your bag')
  assert.equal(await run("Boolean(document.querySelector('.cart-drawer'))"), false, 'the bag drawer stays closed after an add')
  await run("document.querySelector('[aria-label^=\"Open cart\"]').click()")
  await wait("[...document.querySelectorAll('a')].some(link => link.textContent.trim().startsWith('Review checkout'))")
  assert.equal(await run("Boolean(document.querySelector('.atb-region [aria-label=\"Close message\"]'))"), false, 'opening the bag dismisses the message')
  await run("[...document.querySelectorAll('a')].find(link => link.textContent.trim().startsWith('Review checkout')).click()")
  await wait("location.pathname==='/checkout' && Boolean(document.querySelector('input[name=pincode]'))")
  const boxOrdersBefore = await db.commerceOrder.count()
  await review()
  const totals = "[...document.querySelectorAll('.cc-total')].map(row => row.textContent).filter(text => !text.startsWith('Estimated'))"
  assert.equal(await run("[...document.querySelectorAll('.cc-items li')].some(li => li.textContent.includes('ASSORTED SWEETS') && li.textContent.includes('Offer'))"), true)
  assert.ok((await run("[...document.querySelectorAll('.cc-total')].map(row => row.textContent)")).includes('Estimated item subtotal₹930'), 'the bag total is labelled an estimate')
  assert.equal(await run("document.body.innerText.includes('These prices are estimates')"), true)
  assert.equal(await run("document.body.innerText.includes('Coupons don\\'t apply to offer boxes.')"), true, 'the coupon box says so')
  await typeCode('test10')
  await click('Reserve stock and calculate total')
  await wait("document.body?.innerText.includes('Pay with Razorpay')")
  assert.equal(await db.commerceOrder.count(), boxOrdersBefore + 1)
  const boxOrder = await db.commerceOrder.findFirstOrThrow({ orderBy: { createdAt: 'desc' } })
  assert.deepEqual([boxOrder.subtotalPaise, boxOrder.offerPaise, boxOrder.couponCode, boxOrder.discountPaise, boxOrder.totalPaise],
    [93000, 75000, 'TEST10', 1800, 100200], 'the server prices the box and takes the coupon off the sweets only')
  assert.deepEqual((await db.commerceOrderOfferLine.findMany({ where: { orderId: boxOrder.id } })).map(line => [line.offerId, line.title, line.quantity, line.unitPricePaise, line.lineTotalPaise]),
    [[box.id, 'ASSORTED SWEETS', 1, 75000, 75000]])
  assert.deepEqual(await run(totals), ['Items₹930', 'Coupon TEST10 (10% off sweets)−₹18', 'Delivery₹90', 'Total₹1,002'])
  assert.equal(await run("document.body.innerText.includes('These prices are estimates') || document.querySelectorAll('.cc-items li b').length > 0 || [...document.querySelectorAll('.cc-total')].some(row => row.textContent.startsWith('Estimated'))"), false, 'once reserved, only the server amounts show')
  assert.equal(await run("document.querySelectorAll('.cc-items li').length"), 2, 'the bag stays in view')
  for (const width of [320, 1440]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 600 })
    assert.equal(await run('document.documentElement.scrollWidth <= innerWidth'), true, 'checkout with an offer box at ' + width + ' px')
  }
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  const stockBefore = (await db.product.findUniqueOrThrow({ where: { slug: 'fixture-mysore-pak' } })).stockLeftGrams / 250
  await click('Pay with Razorpay')
  await wait("document.body?.innerText.includes('Payment not completed')")
  assert.equal([...created.values()].at(-1).amount, 100200, 'Razorpay is asked for the server total')
  await send('Page.navigate', { url: origin + '/adminofkanagadhara' })
  await wait("document.body?.innerText.includes('Check Razorpay')")
  settled.add('order_fixture' + created.size)
  await click('Check Razorpay')
  await wait("document.body?.innerText.includes('Payment confirmed and stock updated.')")
  assert.equal((await db.commerceOrder.findUniqueOrThrow({ where: { id: boxOrder.id } })).paymentState, 'PAID')
  assert.equal((await db.product.findUniqueOrThrow({ where: { slug: 'fixture-mysore-pak' } })).stockLeftGrams / 250, stockBefore - 1, 'only the sweet leaves stock; the box holds none')
  await send('Page.navigate', { url: origin + '/account/orders/' + boxOrder.id })
  await wait("document.body?.innerText.includes('Offer box')")
  assert.equal(await run("[...document.querySelectorAll('.customer-commerce li')].find(li => li.textContent.includes('ASSORTED SWEETS') && !li.querySelector('li'))?.textContent"), 'ASSORTED SWEETS · Offer box × 1 · ₹750')
  assert.equal(await run("[...document.querySelectorAll('.customer-commerce p')].some(p => p.textContent.startsWith('Call or WhatsApp us with your choice of sweets.'))"), true)
  assert.equal(await run("[...document.querySelectorAll('.customer-commerce p')].some(p => p.textContent === 'Items subtotal ₹930')"), true)
  assert.match(await run("document.querySelector('.customer-commerce a.cc-tap').getAttribute('href')"), /^tel:/)
  assert.ok(await run("document.querySelector('.customer-commerce a.cc-tap').getBoundingClientRect().height >= 44"), 'the call link is a 44 px target')
  await send('Page.navigate', { url: origin + '/adminofkanagadhara' })
  // The reload below must not race this navigation: CI's faster Chrome answered it with "Not attached to an active page (Page.reload)".
  await wait("document.body?.innerText.includes('Store overview')")

  await send('Page.reload')
  await wait("document.body?.innerText.includes('Store overview') && document.body?.innerText.includes('Test payments, not real sales.')")
  assert.ok(await run("!document.body.innerText.includes('Checkout and payments')"), 'test mode shows one note, not a second Checkout and payments line')
  assert.equal(await run("document.querySelector('.ks-admin-tag').textContent"), 'Shop database')
  const storefrontCount = await run("fetch('/api/v1/products?limit=50').then(async response => (await response.json()).data.length)")
  assert.ok(storefrontCount > 0)
  // The Store overview shows its four number cards (the old products tile is gone from the Home; Products lists them).
  await wait("document.querySelectorAll('.ah-figures > li').length === 4")
  await send('Page.navigate', { url: origin + '/products/fixture-mysore-pak' })
  await wait("document.querySelector('main h1')?.textContent.includes('Fixture Mysore Pak')")
  const status = await run(`(async () => {
    const { data } = await fetch('/api/v1/auth/me?intent=admin').then(result => result.json());
    return (await fetch('/api/v1/admin/categories/fixture', {
      method:'PATCH', headers:{'Content-Type':'application/json','X-SKS-Auth':'1','X-CSRF-Token':data.csrfToken},
      body:JSON.stringify({name:'Updated fixture category'}),
    })).status;
  })()`)
  assert.equal(status, 200)
  await db.productVariant.updateMany({ where: { productId: fixtureProduct.id, weightGrams: 250 }, data: { pricePaise: 21400 } })
  await run("window.dispatchEvent(new StorageEvent('storage', { key: 'kanagadhara.catalog.changed' }))")
  await wait("document.querySelector('.product-detail-page .product-category')?.textContent.includes('Updated fixture category') && document.querySelector('.pd-price-row strong')?.textContent.includes('214')")
  await send('Page.navigate', { url: origin + '/sweets/fixture' })
  await wait("document.body?.textContent.toLowerCase().includes('updated fixture category') && document.querySelector('.module-product-name')?.textContent.includes('Fixture Mysore Pak')")
  for (const [route, content] of [
    ['products', 'Add product'], ['offers', 'Create offer'], ['orders', 'Search orders'], ['database', 'Look only'],
    ['administrators', 'Add Super Admin'], ['inquiries', 'Customer enquiries'], ['analytics', 'Store activity'], ['audit', 'Audit log'],
  ]) {
    await send('Page.navigate', { url: origin + '/adminofkanagadhara/' + route })
    await wait(`document.body?.innerText.includes(${JSON.stringify(content)})`)
  }
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  await send('Page.navigate', { url: origin + '/adminofkanagadhara/administrators' })
  await wait("document.body?.innerText.includes('Add Super Admin') && document.body?.innerText.includes('browser.owner@gmail.com')")
  assert.equal(await run('document.documentElement.scrollWidth <= window.innerWidth'), true)
  const invitationsBefore = confirmations
  await click('Add Super Admin')
  await run(`(() => {
    const field = document.querySelector('input[name=admin-email]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, 'browser.new@gmail.com')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await click('Invite Super Admin')
  await wait("document.body?.innerText.includes('Invitation saved')")
  assert.equal(confirmations, invitationsBefore + 1)
  assert.equal(await db.adminInvitation.count({ where: { email: 'browser.new@gmail.com' } }), 1)
  await send('Emulation.clearDeviceMetricsOverride')
  await send('Page.navigate', { url: origin + '/adminofkanagadhara/products' })
  await wait("document.body?.innerText.includes('Add product') && document.body?.innerText.includes('The public storefront uses its bundled catalog')")
  await wait("Boolean(document.querySelector('[aria-labelledby=admin-storefront-catalog]')?.innerText.includes('Mysore Pak'))")
  assert.equal(await run("document.querySelector('[aria-labelledby=admin-storefront-catalog]').innerText.includes('Read only')"), true)
  assert.equal(await run("document.querySelector('[aria-labelledby=admin-storefront-catalog]').querySelectorAll('article button').length"), 0)
  await wait("[...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Add product' && !button.disabled)")
  await click('Add product')
  await wait("Boolean(document.querySelector('dialog[open] input[name=image]') && document.querySelector('dialog[open] input[name=imageFile]'))")
  await run("document.querySelector('dialog[open] button[aria-label=\"Close editor\"]').click()")
  // Categories: every picture "upload" is answered on this machine, and Chrome gets the fixture photo for it.
  const photo = await readFile('src/assets/seasonal-fruits.webp')
  const tooBig = join(await mkdtemp(join(tmpdir(), 'sks-category-')), 'too-big.webp')
  t.after(() => rm(dirname(tooBig), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {}))
  await writeFile(tooBig, Buffer.alloc(2 * 1024 * 1024 + 1))
  const stored = url => run(`(async () => { const { data } = await fetch('/api/v1/admin/categories', { cache: 'no-store' }).then(r => r.json());
    return data.find(item => item.slug === 'test-category') ?? null })()`).then(row => url ? row?.image : row)
  ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data)
    if (message.method === 'Fetch.requestPaused') void send('Fetch.fulfillRequest', { requestId: message.params.requestId, responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'image/webp' }], body: photo.toString('base64') })
  })
  await send('Fetch.enable', { patterns: [{ urlPattern: 'https://res.cloudinary.com/fixture/*' }] })
  const press = async key => {
    const code = { Enter: 13, Tab: 9 }[key]
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: code, ...(key === 'Enter' && { text: '\r' }) })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: code })
  }
  const choose = async file => {
    const { result } = await send('Runtime.evaluate', { expression: "document.querySelector('dialog[open] input[name=imageFile]')" })
    await send('DOM.setFileInputFiles', { files: [resolve(file)], objectId: result.objectId })
  }
  const typeName = name => run(`(() => {
    const field = document.querySelector('dialog[open] input[name=name]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(name)})
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  const rowPicture = name => `document.querySelector('[aria-label="Edit ${name}"]')?.closest('article')?.querySelector('img')?.getAttribute('src')`
  await send('Page.navigate', { url: origin + '/adminofkanagadhara/categories' })
  await wait("document.body?.innerText.includes('Catalog categories') && Boolean(document.querySelector('[aria-label=\"Edit Updated fixture category\"]'))")
  assert.match(await run(rowPicture('Updated fixture category')), /indian-sweets-hero/, 'each row shows the picture the shop shows')
  // A script's click() does not focus the button, as a real click does, so focus it first.
  await run("[...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Add category').focus()")
  await click('Add category')
  await wait("Boolean(document.querySelector('dialog[open] input[name=imageFile]'))")
  await typeName('Test Category')
  await choose(tooBig)
  await wait("document.querySelector('dialog[open] input[name=imageFile]').closest('.ks-field').querySelector('.ks-field-error').textContent === 'Use a JPEG, PNG or WebP picture up to 2 MB.'")
  assert.equal(uploads.length, 0, 'a file the browser refuses is not sent')
  await choose('src/assets/seasonal-fruits.webp')
  await wait("document.querySelector('dialog[open] img[alt=\"Chosen picture for Test Category\"]')?.naturalWidth > 0")
  await click('Save category')
  await wait("!document.querySelector('dialog[open]') && document.querySelector('.ks-admin-status').textContent === 'Category saved. Shoppers see the change within about a minute.'")
  assert.equal(uploads.length, 1)
  assert.equal(await stored(true), 'https://res.cloudinary.com/fixture/image/upload/v1/category-1.webp')
  await wait(`${rowPicture('Test Category')}?.endsWith('category-1.webp')`)
  assert.equal(await run("document.activeElement?.textContent.trim()"), 'Add category', 'focus goes back to the button that opened the dialog')

  // The shop's carousel shows the new picture, inside its circle.
  await send('Page.navigate', { url: origin + '/' })
  // The list this browser read a moment ago is cached for a minute; the admin's change event makes the shop read past it.
  await wait("document.querySelectorAll('.category-carousel__title').length > 0")
  await run("window.dispatchEvent(new StorageEvent('storage', { key: 'kanagadhara.catalog.changed' }))")
  const tile = "[...document.querySelectorAll('.category-carousel__title')].find(title => title.textContent === 'Test Category')?.parentElement.querySelector('img')"
  await wait(`Boolean(${tile})`)
  await run(`${tile}.scrollIntoView({ block: 'center' })`)
  await wait(`${tile}.complete && ${tile}.naturalWidth > 0 && ${tile}.currentSrc.includes('/fixture/image/upload/') && ${tile}.currentSrc.endsWith('category-1.webp')`)

  // Rename by keyboard alone: Enter opens the dialog, Tab reaches the name, Enter saves, focus comes back.
  await send('Page.navigate', { url: origin + '/adminofkanagadhara/categories' })
  await wait("Boolean(document.querySelector('[aria-label=\"Edit Test Category\"]'))")
  await run("document.querySelector('[aria-label=\"Edit Test Category\"]').focus()")
  await press('Enter')
  await wait("document.querySelector('dialog[open]')?.contains(document.activeElement)")
  while (!await run("document.activeElement?.name === 'name'")) await press('Tab')
  await send('Input.insertText', { text: 'Test Category Renamed' })
  await press('Enter')
  await wait("!document.querySelector('dialog[open]') && document.activeElement?.getAttribute('aria-label') === 'Edit Test Category Renamed'")
  assert.equal((await stored()).name, 'Test Category Renamed', 'the web address stays test-category')
  assert.equal(uploads.length, 1, 'a rename sends no picture')

  // Change the picture, then remove it: the shop shows its standard picture again.
  await run("document.querySelector('[aria-label=\"Edit Test Category Renamed\"]').click()")
  await wait("Boolean(document.querySelector('dialog[open] img[alt=\"Current picture for Test Category Renamed\"]'))")
  await choose('src/assets/seasonal-fruits.webp')
  await click('Save category')
  await wait("!document.querySelector('dialog[open]')")
  assert.equal(await stored(true), 'https://res.cloudinary.com/fixture/image/upload/v1/category-2.webp')
  await run("document.querySelector('[aria-label=\"Edit Test Category Renamed\"]').click()")
  await wait("Boolean(document.querySelector('dialog[open] input[name=removeImage]'))")
  await run("document.querySelector('dialog[open] input[name=removeImage]').click()")
  await click('Save category')
  await wait("!document.querySelector('dialog[open]') && document.querySelector('.ks-admin-status').textContent.startsWith('Category saved.')")
  assert.equal((await stored()).customImage, false)
  await wait(`${rowPicture('Test Category Renamed')}?.includes('indian-sweets-hero')`)
  await run("document.querySelector('[aria-label=\"Edit Test Category Renamed\"]').click()")
  await wait("Boolean(document.querySelector('dialog[open] input[name=imageFile]'))")
  assert.equal(await run("Boolean(document.querySelector('dialog[open] input[name=removeImage]'))"), false, 'nothing left to remove')
  await run("document.querySelector('dialog[open] button[aria-label=\"Close editor\"]').click()")

  // A category with products is refused, and nothing changes.
  await run("(button => { button.focus(); button.click() })(document.querySelector('[aria-label=\"Delete Updated fixture category\"]'))")
  await wait("document.querySelector('dialog[open]')?.innerText.includes('Delete Updated fixture category? Shoppers won')")
  await click('Delete category')
  await wait("document.querySelector('dialog[open] [role=alert]')?.textContent === 'Move or archive the products in Updated fixture category first.'")
  assert.equal((await db.category.findUnique({ where: { slug: 'fixture' } })).active, true)
  await click('Cancel')
  await wait("!document.querySelector('dialog[open]') && document.activeElement?.getAttribute('aria-label') === 'Delete Updated fixture category'")

  // Delete an empty category by keyboard alone.
  await run("document.querySelector('[aria-label=\"Delete Test Category Renamed\"]').focus()")
  await press('Enter')
  await wait("document.querySelector('dialog[open]')?.contains(document.activeElement)")
  while (!await run("document.activeElement?.textContent.trim() === 'Delete category'")) await press('Tab')
  await press('Enter')
  await wait("document.querySelector('.ks-admin-status').textContent === 'Category deleted. Shoppers see the change within about a minute.' && !document.querySelector('[aria-label=\"Edit Test Category Renamed\"]')")
  await wait("document.activeElement?.textContent.trim() === 'Add category'")
  assert.equal((await db.category.findUnique({ where: { slug: 'test-category' } })).active, false)
  assert.equal(await run("fetch('/api/v1/categories', { cache: 'reload' }).then(r => r.json()).then(({ data }) => data.some(item => item.slug === 'test-category'))"), false)

  // Nothing scrolls sideways at 320 px, with or without a dialog open.
  await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: true })
  await send('Page.reload')
  await wait("Boolean(document.querySelector('[aria-label=\"Edit Updated fixture category\"]'))")
  assert.equal(await run('document.documentElement.scrollWidth <= innerWidth'), true)
  await run("document.querySelector('[aria-label=\"Edit Updated fixture category\"]').click()")
  await wait("Boolean(document.querySelector('dialog[open] input[name=imageFile]'))")
  assert.equal(await run("(dialog => dialog.scrollWidth <= dialog.clientWidth && dialog.getBoundingClientRect().right <= innerWidth)(document.querySelector('dialog[open]'))"), true)
  await run("document.querySelector('dialog[open] button[aria-label=\"Close editor\"]').click()")
  await send('Emulation.clearDeviceMetricsOverride')
  await send('Fetch.disable')

  // Orders show the zone and when a courier order should arrive.
  await send('Page.navigate', { url: origin + '/adminofkanagadhara/orders' })
  await wait("document.body?.innerText.includes('Tamil Nadu and Puducherry')")
  const orderDetail = term => `[...document.querySelectorAll('.ks-admin-order-details dt')].find(dt => dt.textContent === '${term}')?.nextElementSibling.textContent`
  assert.equal(await run(orderDetail('Dispatch date')), delivery.earliestDate)
  assert.equal(await run(orderDetail('Expected delivery')), `between ${words(plusDays(2))} and ${words(plusDays(4))}`)

  // The zones and quotes screens are gone (the courier charge is sent per order): the admin menu has no entry for either.
  assert.deepEqual(await run("[...document.querySelectorAll('a[href^=\"/adminofkanagadhara/\"]')].map(link => link.getAttribute('href').split('/').pop()).filter(route => ['delivery', 'delivery-quotes'].includes(route))"), [])
  assert.equal(await run("document.querySelectorAll('a[href=\"/adminofkanagadhara/orders\"]').length > 0"), true, 'the menu itself is there')
  await send('Emulation.clearDeviceMetricsOverride')
  await run(`(() => {
    const realFetch = window.fetch.bind(window)
    let holdNextSession = true
    window.fetch = (input, options) => {
      if (!holdNextSession || String(input) !== '/api/v1/auth/me?intent=admin') return realFetch(input, options)
      holdNextSession = false
      return realFetch(input).then(async response => {
        const data = await response.json()
        return new Promise(resolve => {
          window.releaseStaleSession = () => {
            resolve(new Response(JSON.stringify(data)))
            return options.signal.aborted
          }
        })
      })
    }
    window.dispatchEvent(new Event('focus'))
  })()`)
  await wait("typeof window.releaseStaleSession === 'function'")
  await run("document.querySelector('button[aria-label=\"Sign out\"]').click()")
  await wait("document.body?.innerText.includes('Continue with Google')")
  assert.equal(await run('window.releaseStaleSession()'), true)
  assert.equal(await run("fetch('/api/v1/auth/admin').then(response => response.status)"), 403)
  assert.equal(await run("fetch('/api/v1/auth/me').then(async response => (await response.json()).data.role)"), 'customer')
  await send('Page.navigate', { url: origin + '/adminofkanagadhara' })
  await wait("document.body?.innerText.includes('Continue with Google')")
})

test('the welcome panel lifts a focused control clear of it, then leaves wheel scrolling alone', { timeout: 90_000 }, async t => {
  assert.ok(process.env.SKS_TEST_CHROME)
  const dist = resolve('server/data/checkout-browser-dist')
  const web = express()
  web.use(express.static(dist))
  web.get(/.*/, (_req, res) => res.sendFile(join(dist, 'index.html')))
  const server = web.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  const { send, run, wait } = await openChrome(t, { limit: 15_000 }) // its evaluations and inputs can stall for seconds on a loaded machine
  await send('Emulation.setFocusEmulationEnabled', { enabled: true }) // otherwise the headless page fires no focusin
  // Motion on, as most shoppers have it, whatever this machine's setting: reveal animations and smooth scrolling run.
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
  await send('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 1, mobile: false })
  await send('Page.navigate', { url: 'http://127.0.0.1:' + server.address().port + '/' })
  await wait("Boolean(document.querySelector('.store-welcome') && document.querySelector('.bestsellers-view-all'))")
  const link = "document.querySelector('.bestsellers-view-all').getBoundingClientRect()"
  const panelTop = "document.querySelector('.store-welcome').getBoundingClientRect().top"
  const sliding = "document.getAnimations().some(a => a.playState === 'running' && a.effect?.target?.contains(document.querySelector('.bestsellers-view-all')))"
  // Resolves with `test` once scrollY has stood still for 10 frames. Frames, not milliseconds: a busy machine can
  // skip frames for longer than any fixed wait, and a scroll that has not moved yet looks finished.
  const stillThen = test => `new Promise(resolve => { let y = scrollY, still = 0; const frame = () => {
    still = y === scrollY ? still + 1 : 0; y = scrollY
    if (still < 10) return requestAnimationFrame(frame)
    resolve(${test})
  }; requestAnimationFrame(frame) })`
  // Until the wheel checks, no transition or animation runs around the link: a reveal ending restarts the watch by design
  // (AOS mirrors the heading out when the scripted scroll below passes it), and R3-7 is about scrolls alone.
  await run("document.head.insertAdjacentHTML('beforeend', '<style id=\"still-reveal\">*:has(.bestsellers-view-all), .bestsellers-view-all { transition: none !important; animation: none !important }</style>')")
  // Half of "View all products" under the panel, again until its section's reveal animation has run: on a busy
  // machine the reveal can start after a measurement that found the link in place, and then move it.
  let offset
  while (Math.abs(offset = await run(`${link}.top + ${link}.height / 2 - ${panelTop}`)) > 1 || await run(sliding)) {
    await run(`scrollBy({ top: ${offset}, behavior: 'instant' })`)
    await delay(1000)
  }
  // preventScroll: the browser leaves the control half hidden, so only the panel's lift can clear it (WCAG 2.4.11).
  await run("window.beforeLift = scrollY; document.querySelector('.bestsellers-view-all').focus({ preventScroll: true })")
  // The lift itself (not the link merely looking clear), then a quiet spell with nothing around the link animating:
  // the watch has measured and nothing restarts it (a reveal animation ending does, by design), however slow the frames.
  // 1 px to spare: the browser rounds the lift's scroll to whole pixels.
  await wait(`scrollY !== beforeLift && ${link}.bottom <= ${panelTop} + 1
    && ${link}.top >= parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) - 1 && !${sliding}`)
  await delay(200) // past the 150 ms the watch waits after its last trigger
  await run("window.positions = []; addEventListener('scroll', () => positions.push(scrollY))")
  // R3-7, the scroll-listener drop: after the first measurement, a scroll from the page's own script (no wheel, key
  // or touch to end the watch) leaves the link under the header, and the watch must not pull it back.
  const scripted = await run(`scrollBy({ top: ${link}.top - 10, behavior: 'instant' }), scrollY`)
  // A regressed watch would pull back from a timer the scroll event sets 150 ms out. The scroll event fires before the
  // second frame, and timers run in deadline order however busy the machine, so this 300 ms one always reads after it.
  const scriptedBack = scripted - await run("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => resolve(scrollY), 300))))")
  await run("document.getElementById('still-reveal').remove()") // motion back on for the wheel and slide checks
  async function wheel(notches = 11, after = 500, deltaY = 100) {
    await run('positions = [scrollY]')
    for (let notch = 0; notch < notches; notch++) {
      await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 700, y: 150, deltaX: 0, deltaY })
      await delay(250) // longer than the 150 ms the lift waits for scrolling to stop
    }
    await delay(after)
    await run(stillThen('true')) // the last notch's smooth scroll has run, however slow the frames
    const positions = await run('positions')
    let peak = positions[0], back = 0
    for (const y of positions) { peak = Math.max(peak, y); back = Math.max(back, peak - y) }
    return { start: positions[0], travel: positions.at(-1) - positions[0], back }
  }
  // Focus the link from the top of the page, then scroll one notch while its heading is still sliding in.
  async function scrollDuringSlide() {
    await run("document.activeElement.blur(); scrollTo({ top: 0, behavior: 'instant' })")
    // Off screen, the heading fades out again: wait until it is hidden, so the only slide is the one the focus starts.
    await wait("(heading => !heading.classList.contains('aos-animate') && !heading.getAnimations().length)(document.querySelector('.bestsellers-heading'))")
    // AOS's longest slide (3 s, inside the 4 s watch): on a busy machine the focus scroll alone can outlast the usual
    // 750 ms, and the slide must still be running when the wheel comes.
    await run("document.querySelector('.bestsellers-heading').dataset.aosDuration = '3000'")
    await run("document.querySelector('.bestsellers-view-all').focus()")
    // The browser's own focus scroll has started and stopped (a wheel during it would add to it), and the heading still slides.
    await wait(stillThen(`scrollY > 0 && ${sliding}`))
    // R3-7, the active check: wait until the watch has measured once and is waiting for the slide to end, so the
    // wheel must also cancel that pending wait.
    await delay(200)
    const slid = await run(sliding)
    // A small nudge (a touchpad's), so the link is still on screen, under the header, when the slide ends.
    return { sliding: slid, ...await wheel(1, 4500, 20) } // ends past the 4 s focus watch
  }
  const open = await wheel() // inside the 4 s the focus watch lasts
  const openSliding = await scrollDuringSlide()
  await run("[...document.querySelectorAll('.store-welcome button')].find(button => button.textContent === 'Look around')?.click()")
  await run("[...document.querySelectorAll('.store-welcome button')].find(button => button.textContent === 'Essential only').click()")
  await wait("!document.querySelector('.store-welcome')")
  await run(`scrollTo({ top: ${open.start}, behavior: 'instant' })`)
  const closed = await wheel()
  const closedSliding = await scrollDuringSlide()
  assert.ok(closed.travel > 500, 'the wheel moved the page ' + closed.travel + ' px')
  assert.ok(Math.abs(open.travel - closed.travel) <= 10, `the page moved ${open.travel} px with the panel open, ${closed.travel} px with it closed`)
  assert.ok(open.back <= 2, `the page was pulled back ${open.back} px`)
  assert.ok(scriptedBack <= 2, `after a script scroll the page was pulled back ${scriptedBack} px`)
  assert.ok(openSliding.sliding && closedSliding.sliding, 'the heading still slid when the wheel came')
  // R3-5 with motion on: the lift used to wait for the slide to end, then pull the page back against the wheel.
  assert.ok(openSliding.back <= 2, `during the heading's slide the page was pulled back ${openSliding.back} px`)
  assert.ok(Math.abs(openSliding.travel - closedSliding.travel) <= 10,
    `during the slide the page moved ${openSliding.travel} px with the panel open, ${closedSliding.travel} px with it closed`)
})

// A code link must not push the cookie buttons off a small phone: the gift note waits for the choice.
test('after opening a code link the cookie buttons show at 320x640, and the gift note follows the choice', { timeout: 60_000 }, async t => {
  assert.ok(process.env.SKS_TEST_CHROME)
  const dist = resolve('server/data/checkout-browser-dist')
  const web = express()
  web.get('/api/v1/gift/RAVI10', (_req, res) => res.json({ data: { percentOff: 10 } }))
  web.get('/api/v1/auth/me', (_req, res) => res.json({ data: null }))
  web.use(express.static(dist))
  web.get(/.*/, (_req, res) => res.sendFile(join(dist, 'index.html')))
  const server = web.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  const { send, run, wait } = await openChrome(t, { limit: 15_000 })
  await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: true })
  await send('Page.navigate', { url: 'http://127.0.0.1:' + server.address().port + '/?code=RAVI10' })
  const click = text => run(`[...document.querySelectorAll('.store-welcome button')].find(button => button.textContent === '${text}').click()`)
  await wait("Boolean(document.querySelector('.store-welcome a[href*=account]'))")
  await click('Look around')
  await wait("Boolean(document.querySelector('#welcome-cookies'))")
  await delay(1000) // the gift's percent has arrived by now
  const seen = await run(`(() => {
    const panel = document.querySelector('.store-welcome'), box = panel.getBoundingClientRect()
    const buttons = [...panel.querySelectorAll('[aria-labelledby="welcome-cookies"] button')].map(button => button.getBoundingClientRect())
    return { count: buttons.length, visible: buttons.every(b => b.top >= box.top && b.bottom <= Math.min(box.bottom, innerHeight)), scrolled: panel.scrollTop }
  })()`)
  // A build without analytics settings has the one button; with them there are two.
  assert.ok(seen.count >= 1 && seen.visible && seen.scrolled === 0, JSON.stringify(seen))
  assert.equal(await run("document.querySelector('.welcome-gift') === null"), true, 'no gift note before the choice')
  await click('Essential only')
  await wait("document.querySelector('.welcome-gift')?.textContent.includes('RAVI10')")
})

test('the cookie policy opens uncovered, offers the cookie settings, and is linked from the footer', { timeout: 60_000 }, async t => {
  assert.ok(process.env.SKS_TEST_CHROME)
  const dist = resolve('server/data/checkout-browser-dist')
  const web = express()
  web.use(express.static(dist))
  web.get(/.*/, (_req, res) => res.sendFile(join(dist, 'index.html')))
  const server = web.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  const { send, run, wait } = await openChrome(t)
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  // The old policies/ address opens the same section; the canonical link names /cookies.
  await send('Page.navigate', { url: 'http://127.0.0.1:' + server.address().port + '/policies/cookies' })
  await wait("document.querySelector('#info-cookies > h2')?.textContent === 'Cookie policy'")
  assert.equal(await run("new URL(document.querySelector('link[rel=canonical]').href).pathname"), '/cookies')
  // A first visit: once the account check has answered, the welcome panel still leaves the policy uncovered.
  await wait("performance.getEntriesByType('resource').some(entry => entry.name.endsWith('/api/v1/auth/me'))")
  await delay(500)
  assert.equal(await run("document.querySelector('.store-welcome') === null"), true)
  assert.ok(await run("[...document.querySelectorAll('footer a[href=\"/cookies\"]')].some(link => link.textContent === 'Cookies')"))
  // Opening the settings moves focus to the panel's heading; closing them hands it back to the button that opened them.
  // A script's click() does not focus the button, as a real click does, so each button is focused first.
  const press = finder => run(`(button => { button.focus(); button.click() })(${finder})`)
  await press("[...document.querySelectorAll('#info-cookies button')].find(button => button.textContent === 'Change cookie settings')")
  await wait("document.activeElement?.id === 'welcome-cookies' && document.activeElement.textContent === 'Cookie preferences'")
  await press("[...document.querySelectorAll('.store-welcome button')].find(button => button.textContent === 'Essential only')")
  await wait("document.querySelector('.store-welcome') === null && document.activeElement?.textContent === 'Change cookie settings'")
  await press("[...document.querySelectorAll('footer button')].find(button => button.textContent === 'Cookie settings')")
  await wait("document.activeElement?.id === 'welcome-cookies'")
  await press("[...document.querySelectorAll('.store-welcome button')].find(button => button.textContent === 'Essential only')")
  await wait("document.querySelector('.store-welcome') === null && document.activeElement?.closest('footer') && document.activeElement.textContent === 'Cookie settings'")
})

// The built storefront on a local port, for tests that need no API behind it.
async function serveSite(t) {
  assert.ok(process.env.SKS_TEST_CHROME)
  const dist = resolve('server/data/checkout-browser-dist')
  const web = express()
  web.use(express.static(dist))
  web.get(/.*/, (_req, res) => res.sendFile(join(dist, 'index.html')))
  const server = web.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  return 'http://127.0.0.1:' + server.address().port
}

test('Cookie settings asked for during the account check leave focus where the shopper has moved', { timeout: 60_000 }, async t => {
  const origin = await serveSite(t)
  const { ws, send, run, wait } = await openChrome(t, { limit: 15_000 })
  // Account checks (the page makes more than one) wait until the test answers them, so the panel is held back meanwhile.
  const paused = []
  let answering = false
  const answer = requestId => send('Fetch.fulfillRequest', { requestId, responseCode: 200,
    responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from('{"data":null}').toString('base64') })
  ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data)
    if (message.method !== 'Fetch.requestPaused') return
    if (answering) void answer(message.params.requestId)
    else paused.push(message.params.requestId)
  })
  await send('Fetch.enable', { patterns: [{ urlPattern: '*/api/v1/auth/me*' }] })
  await send('Page.navigate', { url: origin + '/cookies' })
  const change = "[...document.querySelectorAll('#info-cookies button')].find(button => button.textContent === 'Change cookie settings')"
  await wait(`Boolean(${change})`)
  // The page first moves focus to its section's heading, two frames after it draws: let it, before the shopper acts.
  await wait("document.activeElement?.matches('#info-cookies-title')")
  for (let i = 0; !paused.length && i < 50; i++) await pause()
  assert.ok(paused.length, 'the account check is waiting')
  await run(`(button => { button.focus(); button.click() })(${change})`)
  await delay(300)
  assert.equal(await run("document.querySelector('.store-welcome') === null"), true, 'held back while the account check runs')
  // The shopper moves on before the check answers.
  await run("document.querySelector('footer a[href=\"/privacy\"]').focus()")
  answering = true
  for (const requestId of paused) await answer(requestId)
  await wait("document.querySelector('.store-welcome #welcome-cookies') !== null")
  await delay(300)
  const focused = await run("document.activeElement?.outerHTML.slice(0, 80) ?? 'nothing'")
  assert.match(focused, /^<a href="\/privacy"/, 'the late panel does not take focus; focus is on ' + focused)
})

// Release 15.1: the home page's three collection cards became one bulk booking card.
test('the home page offers bulk booking as one card that opens by keyboard, at 320 and 1440 px', { timeout: 90_000 }, async t => {
  const origin = await serveSite(t)
  const { send, run, wait } = await openChrome(t, { limit: 15_000 })
  // The static test server has no API: an empty catalog lets the home page draw.
  await send('Page.enable')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('kanagadhara.cookie-choice.v1', 'essential')
    sessionStorage.setItem('sks-welcomed', '1')
    const realFetch = window.fetch
    const empty = body => Promise.resolve(new Response(body, { headers: { 'Content-Type': 'application/json' } }))
    window.fetch = (input, options) => String(input).startsWith('/api/v1/products') ? empty('{"data":[],"nextCursor":null}')
      : String(input).startsWith('/api/v1/categories') ? empty('{"data":[]}') : realFetch(input, options)` })
  const card = "document.querySelector('#collections .collection-card')"
  for (const [width, height, mobile] of [[320, 640, true], [1440, 900, false]]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
    await send('Page.navigate', { url: origin + '/' })
    await wait(`Boolean(${card})`)
    await run(`${card}.scrollIntoView({ block: 'center' })`)
    assert.deepEqual(await run("[...document.querySelectorAll('#collections a')].map(link => link.getAttribute('href'))"), ['/bulk-enquiry'], 'one card, to bulk booking')
    assert.equal(await run(`${card}.querySelector('strong').textContent`), 'Bulk booking')
    assert.match(await run(`${card}.textContent`), /Planning a celebration\? Book your sweets in bulk\.\s*Book bulk order/)
    assert.equal(await run(`${card}.querySelector('img').getAttribute('alt')`), '', 'the link text names the card')
    assert.equal(await run(`(box => box.left >= 0 && box.right <= innerWidth)(${card}.getBoundingClientRect())`), true, width + ' px')
    assert.equal(await run('document.documentElement.scrollWidth <= innerWidth'), true, width + ' px')
  }
  // Keyboard: Tab from the control before it reaches the card, with the gold focus ring, and Enter opens bulk booking.
  await run(`(card => { const order = [...document.querySelectorAll('a[href], button, input, select, textarea, [tabindex]')]
    .filter(control => control.tabIndex >= 0 && !control.disabled && control.getClientRects().length); order[order.indexOf(card) - 1].focus() })(${card})`)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
  assert.equal(await run(`document.activeElement === ${card}`), true, 'Tab reaches the card')
  assert.equal(await run(`(style => style.outlineStyle + ' ' + style.outlineWidth)(getComputedStyle(${card}))`), 'solid 3px')
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
  await wait("location.pathname === '/bulk-enquiry'")
})

// The owner, 11 Dec 2026: the shop sells only sweets.
test('an old savouries link shows the sweets page, and nothing links to savouries', { timeout: 60_000 }, async t => {
  const origin = await serveSite(t)
  const { send, run, wait } = await openChrome(t, { limit: 15_000 })
  // The static test server has no API: an empty catalog lets the sweets page draw.
  await send('Page.enable')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('kanagadhara.cookie-choice.v1', 'essential')
    sessionStorage.setItem('sks-welcomed', '1')
    const realFetch = window.fetch
    const empty = body => Promise.resolve(new Response(body, { headers: { 'Content-Type': 'application/json' } }))
    window.fetch = (input, options) => String(input).startsWith('/api/v1/products') ? empty('{"data":[],"nextCursor":null}')
      : String(input).startsWith('/api/v1/categories') ? empty('{"data":[]}') : realFetch(input, options)` })
  await send('Page.navigate', { url: origin + '/savouries' })
  await wait("Boolean(document.querySelector('.module-hero') && document.querySelector('footer a[href=\"/sweets\"]'))")
  assert.equal(await run("document.querySelector('.module-hero').className"), 'module-hero module-hero-sweets')
  assert.match(await run('location.pathname'), /^\/savouries\/?$/, 'the old link still opens, without a 404')
  assert.equal(await run("document.querySelectorAll('a[href*=\"savour\" i]').length"), 0, 'no link to savouries')
  assert.doesNotMatch(await run('document.body.innerText'), /savour|snack|murukku|mixture|namkeen/i)
})

// WebKit starts audio only inside a user gesture: once the audio context exists, the click itself must start the chime.
test('the click chime builds no audio while idle, builds it after the first click, and plays later clicks inside the click', { timeout: 60_000 }, async t => {
  const origin = await serveSite(t)
  const { send, run, wait } = await openChrome(t, { limit: 15_000 })
  await send('Page.enable')
  // A fine pointer turns the feather cursor on, and a fake AudioContext notes whether each call came during a click.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('kanagadhara.cookie-choice.v1', 'essential')
    sessionStorage.setItem('sks-welcomed', '1')
    const realMatchMedia = window.matchMedia.bind(window)
    window.matchMedia = query => realMatchMedia(query === '(hover: hover) and (pointer: fine)' ? 'all' : query)
    const chime = window.chimeLog = []
    const when = () => window.inClick ? 'in the click' : 'later'
    window.addEventListener('pointerdown', () => { window.inClick = true }, true)
    window.AudioContext = class {
      constructor() { chime.push('create ' + when()); this.state = 'suspended'; this.currentTime = 0; this.destination = {} }
      // Like Safari: resume() starts the sound only inside a click.
      resume() { chime.push('resume ' + when()); if (window.inClick) this.state = 'running'; return Promise.resolve() }
      createOscillator() { return { frequency: { setValueAtTime() {} }, connect() {}, start() { chime.push('start ' + when()) }, stop() {} } }
      createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} } }
    }` })
  await send('Page.navigate', { url: origin + '/no-such-page' })
  await wait("document.body?.classList.contains('feather-cursor-enabled') && Boolean(document.querySelector('#not-found-title'))")
  // Added after the cursor's own listener, so it runs after it: the click's synchronous dispatch ends here.
  await run("window.addEventListener('pointerdown', () => { window.inClick = false }); true")
  const log = async () => JSON.parse(await run('JSON.stringify(chimeLog)'))
  const click = async () => {
    const [x, y] = JSON.parse(await run("JSON.stringify((box => [box.x + box.width / 2, box.y + box.height / 2])(document.querySelector('#not-found-title').getBoundingClientRect()))"))
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
  }
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.deepEqual(await log(), [], 'no audio while idle')
  await click()
  await wait("chimeLog.some(call => call.startsWith('start'))")
  const first = await log()
  assert.deepEqual(first.filter(call => call.startsWith('create')), ['create later'], 'the first click builds the audio once, after the click')
  await click()
  await wait('chimeLog.length > ' + first.length)
  assert.equal((await log())[first.length], 'resume in the click', 'the second click starts the chime inside the click, where Safari allows sound')
})

test('with reduced motion the About story stays plain text and fetches no footage or story code', { timeout: 60_000 }, async t => {
  const chunk = readdirSync(resolve('server/data/checkout-browser-dist/assets')).find(name => /^storyTimeline-.*\.js$/.test(name))
  assert.ok(chunk, 'the build has the story chunk this test watches for')
  const origin = await serveSite(t)
  const { ws, send, run, wait } = await openChrome(t, { limit: 15_000 })
  const requested = []
  ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data)
    if (message.method === 'Network.requestWillBeSent') requested.push(message.params.request.url)
  })
  await send('Network.enable')
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  await send('Page.navigate', { url: origin + '/our-story' })
  await wait("document.readyState === 'complete' && document.querySelectorAll('.ks-kitchen__chapter').length === 6")
  // Near the screen after load is when the footage would start loading.
  await run("document.querySelector('.ks-kitchen').scrollIntoView()")
  await run('new Promise(resolve => { let frames = 0; const frame = () => ++frames < 20 ? requestAnimationFrame(frame) : resolve(); requestAnimationFrame(frame) })')
  await delay(500)
  assert.deepEqual(requested.filter(url => url.includes('/assets/storyTimeline-') || /\.mp4($|\?)/.test(url)), [], 'no story code or footage was fetched')
  assert.equal(await run("document.querySelector('.ks-kitchen').classList.contains('ks-kitchen--plain') && !document.querySelector('.ks-kitchen video')"), true, 'the story is plain, with no video')
  assert.equal(await run(`[...document.querySelectorAll('.ks-kitchen__chapter')].every(chapter => {
    const style = getComputedStyle(chapter)
    return chapter.innerText.trim().length > 20 && chapter.offsetHeight > 0 && style.visibility === 'visible' && style.opacity !== '0'
  })`), true, 'all six chapters show as text')
})

test('under Save-Data the About story follows the scroll with posters and fetches no footage', { timeout: 60_000 }, async t => {
  const origin = await serveSite(t)
  const { ws, send, run, wait } = await openChrome(t, { limit: 15_000 })
  const requested = []
  ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data)
    if (message.method === 'Network.requestWillBeSent') requested.push(message.params.request.url)
  })
  await send('Network.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
  await send('Emulation.setDataSaverOverride', { dataSaverEnabled: true }) // navigator.connection.saveData is true
  await send('Page.navigate', { url: origin + '/our-story' })
  const stills = "[...document.querySelectorAll('.ks-kitchen__canvas img')]"
  await wait(`document.querySelector('.ks-kitchen--live') && ${stills}.length === 7 && ${stills}.every(still => still.complete && still.naturalWidth > 0)`)
  // Halfway through the story, a later poster has faded in, as the footage would.
  await run("(track => scrollTo(0, track.getBoundingClientRect().top + scrollY + track.offsetHeight / 2))(document.querySelector('.ks-kitchen__track'))")
  await wait(`${stills}.slice(1).some(still => Number(getComputedStyle(still).opacity) > 0.5)`)
  await delay(500)
  assert.equal(await run("document.querySelectorAll('.ks-kitchen video').length"), 0, 'no video element')
  assert.deepEqual(requested.filter(url => /\.mp4($|\?)/.test(url)), [], 'no footage was fetched')
})

test('over the About footage the glass nav keeps its links readable (WCAG AA)', { timeout: 60_000 }, async t => {
  const origin = await serveSite(t)
  const { send, run, wait } = await openChrome(t, { limit: 15_000 })
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
  // Each visible nav control's colour against the glass laid over black, the darkest the footage can be: text needs
  // 4.5:1, icons 3:1. Returns the ones that fall short.
  const shortfalls = `(() => {
    const rgb = value => value.match(/[\\d.]+/g).map(Number)
    const luminance = ([r, g, b]) => [r, g, b].map(c => (c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
      .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0)
    const frame = document.querySelector('.ks-header .ks-nav-frame')
    const [r, g, b, a = 1] = rgb(getComputedStyle(frame).backgroundColor)
    const glass = luminance([r * a, g * a, b * a])
    return [...frame.querySelectorAll('a, button')].filter(control => control.getClientRects().length
      && getComputedStyle(control).visibility === 'visible' && !control.closest('[hidden], .ks-shop-options'))
      .map(control => {
        const text = control.innerText.trim(), ink = luminance(rgb(getComputedStyle(control).color))
        const ratio = (Math.max(glass, ink) + 0.05) / (Math.min(glass, ink) + 0.05)
        return { name: text || control.getAttribute('aria-label'), ratio: Math.round(ratio * 100) / 100, need: text ? 4.5 : 3 }
      }).filter(({ ratio, need }) => ratio < need)
  })()`
  for (const [width, height, mobile] of [[1280, 800, false], [375, 812, true]]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
    await send('Page.navigate', { url: origin + '/our-story' })
    await wait("document.readyState === 'complete' && Boolean(document.querySelector('.ks-kitchen--live'))")
    for (const [where, top] of [['top of page', '0'], ['mid-story', "(track => track.getBoundingClientRect().top + scrollY + track.offsetHeight / 2)(document.querySelector('.ks-kitchen__track'))"]]) {
      await run(`scrollTo({ top: ${top}, behavior: 'instant' })`)
      await wait("!document.querySelector('.ks-header .ks-nav-frame').getAnimations().length")
      // The footage really is under the bar here, or this check would prove nothing.
      assert.equal(await run("(bar => document.elementsFromPoint(innerWidth / 2, bar.bottom - 4).some(element => element.closest('.ks-kitchen__stage')))(document.querySelector('.ks-header .ks-nav-frame').getBoundingClientRect())"), true, `${width} px, ${where}: the story is under the bar`)
      assert.deepEqual(await run(shortfalls), [], `${width} px, ${where}`)
    }
  }
})

// Cloudflare's widget, faked: it counts each draw and hands its callbacks to the test.
const fakeTurnstile = "window.turnstile = { render(element, options) { window.drawn = (window.drawn ?? 0) + 1; window.pass = options.callback; window.tick = options['before-interactive-callback']; window.fail = options['error-callback']; window.ticked = options['after-interactive-callback']; return 'w' }, remove() {} }"

test('the enquiry security check retries in place, and once drawn never says it did not load', { timeout: 60_000 }, async t => {
  assert.ok(process.env.SKS_TEST_CHROME)
  const dist = resolve('server/data/checkout-browser-dist')
  const web = express()
  web.use(express.static(dist))
  web.get(/.*/, (_req, res) => res.sendFile(join(dist, 'index.html')))
  const server = web.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  const { ws, send, run, wait } = await openChrome(t)
  // Cloudflare's script hangs until the test answers it; nothing leaves this machine.
  const paused = []
  ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data)
    if (message.method === 'Fetch.requestPaused') paused.push(message.params.requestId)
  })
  await send('Fetch.enable', { patterns: [{ urlPattern: '*challenges.cloudflare.com*' }] })
  await send('Page.enable')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('kanagadhara.cookie-choice.v1', 'essential')
    sessionStorage.setItem('sks-welcomed', '1')
    const realTimeout = window.setTimeout // the check's 20 s load limit, shortened to 1 s
    window.setTimeout = (callback, ms, ...rest) => realTimeout(callback, ms === 20000 ? 1000 : ms, ...rest)
    const realFetch = window.fetch
    window.fetch = (input, options) => String(input).startsWith('/api/v1/inquiries/captcha')
      ? Promise.resolve(new Response('{"data":{"siteKey":"fixture-site-key"}}', { headers: { 'Content-Type': 'application/json' } }))
      : realFetch(input, options)` })
  await send('Page.navigate', { url: 'http://127.0.0.1:' + server.address().port + '/contact' })
  const status = "document.querySelector('main form .ks-captcha-status')"
  await wait(`${status}?.textContent.includes('didn’t load')`)
  assert.equal(await run("document.querySelectorAll('main form [role=alert]').length"), 0, 'one message, not two')
  assert.equal(await run("document.querySelector('main form [type=submit]').disabled"), true)
  // What the customer typed survives the retry, which a page refresh would lose.
  await run("document.querySelector('main form input:not([type=hidden])').focus()")
  await send('Input.insertText', { text: 'Meena' })
  await run(`${status}.querySelector('button').click()`)
  assert.equal(await run(`document.activeElement === ${status}`), true, 'focus stays on the line as the button goes')
  assert.equal(await run(`${status}.textContent`), 'Waiting for the security check…')
  // The script arrives; the widget draws, and its box may now wait for the customer for any length of time.
  for (let i = 0; !paused.length && i < 50; i++) await pause()
  await send('Fetch.fulfillRequest', { requestId: paused[0], responseCode: 200,
    responseHeaders: [{ name: 'Content-Type', value: 'text/javascript' }], body: Buffer.from(fakeTurnstile).toString('base64') })
  await wait('window.drawn === 1')
  await delay(1500) // past the shortened load limit
  assert.equal(await run(`${status}.textContent`), 'Waiting for the security check…', 'once drawn, it never says it did not load')
  // Cloudflare wants a tick: the line says so, and goes back to waiting once the box is ticked.
  await run('window.tick()')
  await wait(`${status}.textContent === 'Tick the box above to continue.'`)
  await run('window.ticked()')
  await wait(`${status}.textContent === 'Waiting for the security check…'`)
  // LV-1: Cloudflare reports an error, then its own retry draws a box to tick. The box is there, so "didn't load" goes.
  await run('window.fail()')
  await wait(`${status}.textContent.startsWith('The security check didn’t load.')`)
  // R14-2: a keyboard user is on Try again when that retry draws the box; the button goes, and focus moves to the line.
  await run(`${status}.querySelector('button').focus()`)
  await run('window.tick()')
  await wait(`${status}.textContent === 'Tick the box above to continue.'`)
  assert.equal(await run(`document.activeElement === ${status}`), true, 'focus moves to the status line, not the page')
  assert.equal(await run("document.querySelector('main form [type=submit]').disabled"), true, 'no token yet, so the enquiry cannot be sent')
  await run('window.ticked()')
  await wait(`${status}.textContent === 'Waiting for the security check…'`)
  await run("window.pass('fixture-token')")
  await wait(`${status}.textContent === ''`)
  assert.equal(await run("document.querySelector('main form input:not([type=hidden])').value"), 'Meena')
})

test('the admin security check draws while the session check still waits for a sleeping server', { timeout: 60_000 }, async t => {
  assert.ok(process.env.SKS_TEST_CHROME)
  const dist = resolve('server/data/checkout-browser-dist')
  const web = express()
  web.use(express.static(dist))
  web.get(/.*/, (_req, res) => res.sendFile(join(dist, 'index.html')))
  const server = web.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  const { ws, send, run, wait } = await openChrome(t)
  const paused = []
  ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data)
    if (message.method === 'Fetch.requestPaused') paused.push(message.params.requestId)
  })
  await send('Fetch.enable', { patterns: [{ urlPattern: '*challenges.cloudflare.com*' }] })
  await send('Page.enable')
  // Render asleep: the session check never answers, while Vercel's CDN already has the public site key.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('kanagadhara.cookie-choice.v1', 'essential')
    sessionStorage.setItem('sks-welcomed', '1')
    const realFetch = window.fetch
    window.fetch = (input, options) => String(input).startsWith('/api/v1/auth/me') ? new Promise(() => {})
      : String(input).startsWith('/api/v1/auth/captcha')
        ? Promise.resolve(new Response('{"data":{"siteKey":"fixture-site-key"}}', { headers: { 'Content-Type': 'application/json' } }))
        : realFetch(input, options)` })
  await send('Page.navigate', { url: 'http://127.0.0.1:' + server.address().port + '/adminofkanagadhara' })
  for (let i = 0; !paused.length && i < 120; i++) await pause()
  assert.ok(paused.length, 'the security check loads while the session check waits')
  await send('Fetch.fulfillRequest', { requestId: paused[0], responseCode: 200,
    responseHeaders: [{ name: 'Content-Type', value: 'text/javascript' }], body: Buffer.from(fakeTurnstile).toString('base64') })
  await wait('window.drawn === 1')
  const login = "document.querySelector('.ks-admin-login')"
  assert.equal(await run(`${login}.querySelector('.tl__message')?.textContent`), 'Checking your session', 'drawn before the server answers')
  await run('window.tick()')
  await wait(`${login}.querySelector('.ks-captcha-status').textContent === 'Tick the box above to continue.'`)
})
