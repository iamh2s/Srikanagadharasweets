import assert from 'node:assert/strict'
import { test } from 'node:test'
import { stat } from 'node:fs/promises'
import { buyerFirstName, classify, HEADER_IMAGES, orderParameters, readWhatsAppConfig, sanitize, sendTemplate, startWhatsAppLoop, templatePoster } from './dist/server/infrastructure/whatsapp.js'
import { once } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import express from 'express'
import { createClient } from 'redis'
import { codesToday, customerOwner, FORM_CODES_PER_DAY, FORM_CODES_PER_PHONE_DAY, formWhatsAppCodes, knownEnquiryKey, knownKey, knownNumbers, readVerifyLimits, verifiedWhatsApp, whatsappVerifyRoutes } from './dist/server/infrastructure/whatsappVerify.js'
import { inquiryRoutes } from './dist/server/inquiries.js'

// A fake token shape only; never a real one.
const token = 'EAAfixture' + 'x'.repeat(40)
const full = { WHATSAPP_ORDER_MESSAGES: '1', WHATSAPP_PHONE_NUMBER_ID: '1234567890', WHATSAPP_ACCESS_TOKEN: token }

// Meta fetches these after it accepted the message: a missing file would lose the message, with no second try.
test('every header picture lies in the public folder', async () => {
  for (const file of Object.values(HEADER_IMAGES)) assert.ok((await stat('public/brand/' + file)).size > 10_000, file)
})

test('WhatsApp config is off unless switched on and fully valid, and never logs a value', t => {
  const warn = t.mock.method(console, 'warn', () => {})
  assert.equal(readWhatsAppConfig({}), undefined)
  assert.equal(readWhatsAppConfig({ ...full, WHATSAPP_ORDER_MESSAGES: 'true' }), undefined)
  assert.equal(warn.mock.callCount(), 0, 'switched off is not a warning')
  const headerImageBase = 'https://raw.githubusercontent.com/iamh2s/Srikanagadharasweets/main/public/brand/'
  assert.deepEqual(readWhatsAppConfig({ ...full, WHATSAPP_TEMPLATE_NAME: 'order_confirmed' }),
    { phoneNumberId: '1234567890', templateName: 'sks_order_confirmed', language: 'en', token, headerImageBase }, 'the old plain name is ignored')
  assert.deepEqual(readWhatsAppConfig({ ...full, WHATSAPP_CONFIRMED_TEMPLATE: 'sks_order_confirmed_v2', WHATSAPP_TEMPLATE_LANGUAGE: 'en_US',
    WHATSAPP_HEADER_IMAGE_BASE_URL: 'https://images.example.test/brand/' }), { phoneNumberId: '1234567890', templateName: 'sks_order_confirmed_v2',
    language: 'en_US', token, headerImageBase: 'https://images.example.test/brand/' })
  for (const bad of ['http://images.example.test/brand/', 'https://images.example.test/brand', 'not a url/', 'javascript:alert(1)/']) {
    assert.equal(readWhatsAppConfig({ ...full, WHATSAPP_HEADER_IMAGE_BASE_URL: bad }).headerImageBase, headerImageBase, bad)
  }
  const broken = [
    { WHATSAPP_PHONE_NUMBER_ID: undefined }, { WHATSAPP_PHONE_NUMBER_ID: '12345abc' }, { WHATSAPP_ACCESS_TOKEN: undefined },
    { WHATSAPP_ACCESS_TOKEN: token + ' x' }, { WHATSAPP_ACCESS_TOKEN: '********' }, { WHATSAPP_CONFIRMED_TEMPLATE: 'Order Confirmed' },
    { WHATSAPP_TEMPLATE_LANGUAGE: 'english' }, { WHATSAPP_TEMPLATE_LANGUAGE: 'fil' },
  ]
  for (const values of broken) assert.equal(readWhatsAppConfig({ ...full, ...values }), undefined, JSON.stringify(Object.keys(values)))
  assert.equal(warn.mock.callCount(), broken.length)
  for (const call of warn.mock.calls) {
    assert.deepEqual(JSON.parse(call.arguments[0]), { event: 'whatsapp_config_invalid', code: 'WHATSAPP_CONFIG_INVALID' })
  }
})

test('the buyer name is the first part with a letter that is not a title, split on spaces and dots; no dot survives; else "there"', () => {
  const names = [
    ['Priya Devi', 'Priya'], ['S. Ramesh', 'Ramesh'], ['K.S. Ramesh', 'Ramesh'], ['S Ramesh', 'Ramesh'], ['Ramesh S', 'Ramesh'],
    ['J. Kumar', 'Kumar'], ['Anne-Marie Rao', 'Anne-Marie'], ["O'Neil", "O'Neil"], ["  O'Brien-Smith  Jr.", "O'Brien-Smith"],
    ['ராஜேஷ் குமார்', 'ராஜேஷ்'], ['An\u200Bna', 'Anna'], ['\u202Eevil\u202C Name', 'evil'], ['S.\u2066Ramesh', 'Ramesh'],
    ['evil.com', 'evil'], ['www.evil.example', 'www'], ['https://evil.example', 'example'], ['www.evil.example/x', 'www'], ['😀 Ravi', 'Ravi'],
    // A part needs a letter, and titles are skipped.
    ['-- Ramesh', 'Ramesh'], ["'' Priya", 'Priya'], ['Dr. Priya Devi', 'Priya'], ['DR Priya', 'Priya'], ['Smt. Lakshmi', 'Lakshmi'],
    ['Thiru K. Murugan', 'Murugan'], ['Sri Kanagadhara Sweets', 'Kanagadhara'], ['Mrs.Selvi Rani', 'Selvi'], ['Selvi', 'Selvi'], ['Selvi Rani', 'Selvi'], ['Tamil Selvi', 'Tamil'], ['Prof Miss Ms Mr Shri Anand', 'Anand'],
    // Hangul fillers look blank in many apps, so they split like spaces (WA-4); Tamil-script titles are skipped.
    ['Your\u3164order', 'Your'], ['Your\uFFA0order', 'Your'], ['Your\u115Forder', 'Your'], ['Your\u1160order', 'Your'],
    ['திரு. முருகன்', 'முருகன்'], ['திருமதி லட்சுமி', 'லட்சுமி'], ['திருமலை', 'திருமலை'],
  ]
  for (const [name, first] of names) {
    assert.equal(buyerFirstName(name), first, name)
    assert.doesNotMatch(buyerFirstName(name), /[.\s]/u)
  }
  for (const name of [null, undefined, '', '   ', 'S', 'S.', 'K.S.', 'Ravi2', 'R@vi', '<b>Ravi</b>', 'A'.repeat(31), '+919000000001', 'Dr.', '--', "'-'", 'Mr Smt', '\u3164\u3164', 'திரு.', '\u2028\t']) {
    assert.equal(buyerFirstName(name), 'there', String(name))
  }
})

test('template parameters follow the spec: buyer name, order id, rupees, the checkout date and slot text', () => {
  assert.equal(sanitize('  Ravi\tKumar \n\n Sweets  ', 60), 'Ravi Kumar Sweets')
  assert.equal(sanitize('a\u2028b\u2029c\u0007d\u0085e', 60), 'a b c d e')
  assert.equal(sanitize('x'.repeat(100), 30), 'x'.repeat(30))
  const order = {
    id: '3f0d6d1e-5a4b-4c3d-8e2f-0a1b2c3d4e5f', totalPaise: 124950, dispatchDate: new Date('2026-12-12T00:00:00Z'),
    deliverySlot: 'morning', buyerName: 'Priya Devi',
  }
  assert.deepEqual(orderParameters(order), ['Priya', order.id, '1,249.50', '12 December 2026', '09:00–12:00 IST'])
  assert.deepEqual(orderParameters({ ...order, totalPaise: 12494900, deliverySlot: 'afternoon', dispatchDate: new Date('2026-01-05T00:00:00Z') })
    .slice(2), ['1,24,949', '5 January 2026', '14:00–18:00 IST'])
  assert.equal(orderParameters({ ...order, buyerName: null })[0], 'there')
  for (const parameter of orderParameters({ ...order, deliverySlot: 'x\n\n\n\n\n\ny' })) assert.doesNotMatch(parameter, /[\n\t]| {5}/)
})
// docs/delivery-charges-spec.md: a dispatched order says when it should arrive and when it left, in the approved wording.
test('a dispatched order names its arrival window and dispatch date; local and older orders read as before', () => {
  const order = { id: '3f0d6d1e-5a4b-4c3d-8e2f-0a1b2c3d4e5f', totalPaise: 124950, dispatchDate: new Date('2026-12-12T00:00:00Z'),
    deliverySlot: 'dispatch', buyerName: 'Priya Devi', deliveryMinDays: 3, deliveryMaxDays: 6 }
  assert.deepEqual(orderParameters(order).slice(3), ['15–18 December 2026', 'after dispatch on 12 December 2026'])
  assert.deepEqual(orderParameters({ ...order, deliveryMinDays: 2, deliveryMaxDays: 2 }).slice(3), ['14 December 2026', 'after dispatch on 12 December 2026'])
  assert.equal(orderParameters({ ...order, deliveryMinDays: 17, deliveryMaxDays: 22 })[3], '29 December 2026 – 3 January 2027')
  assert.equal(orderParameters({ ...order, dispatchDate: new Date('2026-11-28T00:00:00Z'), deliveryMinDays: 2, deliveryMaxDays: 5 })[3], '30 November – 3 December 2026')
  for (const parameter of orderParameters({ ...order, deliveryMinDays: 30, deliveryMaxDays: 30 })) assert.ok(parameter.length <= 60)
  assert.deepEqual(orderParameters({ ...order, deliverySlot: 'morning', deliveryMinDays: null, deliveryMaxDays: null }).slice(3),
    ['12 December 2026', '09:00–12:00 IST'])
})

test('Graph API answers map to sent, retry, auth or failed, with codes from the fixed list only', () => {
  const codes = new Set(['NOT_WHATSAPP_USER', 'INVALID_NUMBER', 'TEMPLATE_ERROR', 'RATE_LIMITED', 'PROVIDER_ERROR', 'AUTH_ERROR', 'TIMEOUT', 'NOT_ELIGIBLE', 'GAVE_UP'])
  const cases = [
    [200, { messages: [{ id: 'wamid.HBgMOTE5+/=' }] }, { kind: 'sent', id: 'wamid.HBgMOTE5+/=' }],
    [200, {}, { kind: 'fail', code: 'PROVIDER_ERROR', accepted: true }],
    [429, {}, { kind: 'retry', code: 'RATE_LIMITED' }],
    [400, { error: { code: 131056, message: 'pair rate limit +919000000001' } }, { kind: 'retry', code: 'RATE_LIMITED' }],
    [400, { error: { code: 130429 } }, { kind: 'retry', code: 'RATE_LIMITED' }],
    [400, { error: { code: 4 } }, { kind: 'retry', code: 'RATE_LIMITED' }],
    [503, 'not json', { kind: 'retry', code: 'PROVIDER_ERROR' }],
    [401, { error: { code: 190, message: 'token EAA...' } }, { kind: 'auth', code: 'AUTH_ERROR' }],
    [403, { error: { code: 10 } }, { kind: 'auth', code: 'AUTH_ERROR' }],
    [400, { error: { code: 200 } }, { kind: 'auth', code: 'AUTH_ERROR' }],
    [401, {}, { kind: 'auth', code: 'AUTH_ERROR' }],
    [400, { error: { code: 131026, message: 'not on WhatsApp' } }, { kind: 'fail', code: 'NOT_WHATSAPP_USER' }],
    [400, { error: { code: 132001 } }, { kind: 'fail', code: 'TEMPLATE_ERROR' }],
    [400, { error: { code: 132999 } }, { kind: 'fail', code: 'TEMPLATE_ERROR' }],
    [400, { error: { code: 'x"; DROP' } }, { kind: 'fail', code: 'PROVIDER_ERROR' }],
    [404, null, { kind: 'fail', code: 'PROVIDER_ERROR' }],
  ]
  for (const [status, body, expected] of cases) {
    const outcome = classify(status, body)
    assert.deepEqual(outcome, expected, status + ' ' + JSON.stringify(body))
    if (outcome.code) assert.ok(codes.has(outcome.code))
  }
})

test('the sender loop never overlaps itself, waits after each run, and stops cleanly', async t => {
  t.mock.method(console, 'warn', () => {})
  let active = 0
  let most = 0
  let runs = 0
  const stop = startWhatsAppLoop(async () => {
    runs++
    active++
    most = Math.max(most, active)
    await new Promise(resolve => setTimeout(resolve, 30))
    active--
    if (runs === 2) throw new Error('database unavailable')
  }, 5)
  // A loaded machine fires timers late: wait for three runs, up to 10 s, rather than a fixed window.
  for (const deadline = Date.now() + 10_000; runs < 3 && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 10))
  await stop()
  const finished = runs
  assert.equal(most, 1)
  assert.ok(finished >= 3, 'a failed run does not stop the loop')
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(runs, finished, 'no run after stop')
  assert.equal(active, 0)
})

test('staging sends WhatsApp only to the allowlist, and an empty list sends nothing', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const staging = { ...full, CHECKOUT_MODE: 'staging', WHATSAPP_ALLOWED_TO: ' 919000000001,+919000000002' }
  assert.deepEqual(readWhatsAppConfig(staging).allowedTo, ['919000000001', '919000000002'])
  for (const bad of [undefined, '', '919000000001,not-a-number', '0123456789', Array(21).fill('919000000001').join(',')]) {
    assert.deepEqual(readWhatsAppConfig({ ...staging, WHATSAPP_ALLOWED_TO: bad }).allowedTo, [], 'fail closed: ' + bad)
  }
  assert.equal('allowedTo' in readWhatsAppConfig({ ...full, CHECKOUT_MODE: 'live' }), false)
  // Set without staging (for example checkout off), the list still applies, and a bad one still sends nothing.
  assert.deepEqual(readWhatsAppConfig({ ...full, WHATSAPP_ALLOWED_TO: '919000000001' }).allowedTo, ['919000000001'])
  assert.deepEqual(readWhatsAppConfig({ ...full, CHECKOUT_MODE: 'live', WHATSAPP_ALLOWED_TO: 'x' }).allowedTo, [])
  const calls = []
  const request = async () => { calls.push(1); return Response.json({ messages: [{ id: 'wamid.allow' }] }) }
  const config = readWhatsAppConfig(staging)
  assert.deepEqual(await sendTemplate(config, request, '+919000000003', 'sks_order_confirmed', []), { kind: 'fail', code: 'NOT_ELIGIBLE' })
  assert.deepEqual(await sendTemplate({ ...config, allowedTo: [] }, request, '+919000000001', 'sks_order_confirmed', []),
    { kind: 'fail', code: 'NOT_ELIGIBLE' })
  assert.equal(calls.length, 0)
  assert.deepEqual(await sendTemplate(config, request, '+919000000001', 'sks_order_confirmed', []), { kind: 'sent', id: 'wamid.allow' })
  assert.deepEqual(warn.mock.calls.map(call => JSON.parse(call.arguments[0]).code), ['WHATSAPP_NOT_ALLOWLISTED', 'WHATSAPP_ALLOWLIST_EMPTY'])
})

const redisUrl = process.env.SKS_RATE_LIMIT_TEST_REDIS_URL
// A stand-in for the picture host and Meta: `answers` holds the next answers per step; without one the step succeeds.
function pictureWorld(t, { answers = {}, settings = {}, clock } = {}) {
  const warn = t.mock.method(console, 'warn', () => {})
  const steps = []
  const sends = []
  let uploads = 0
  const request = async (target, init = {}) => {
    const step = target.endsWith('/media') ? 'upload' : target.endsWith('/messages') ? 'send' : 'read'
    steps.push(step)
    if (step === 'send') {
      const [first] = JSON.parse(init.body).template.components
      sends.push(first.type === 'header' ? first.parameters[0].image : first.type)
    }
    const answer = answers[step]?.shift()
    if (answer instanceof Error) throw answer
    if (typeof answer === 'function') return answer(target, init)
    if (answer) return answer
    if (step === 'read') return new Response('fixture picture', { headers: { 'Content-Type': 'image/jpeg' } })
    return Response.json(step === 'upload' ? { id: '90' + ++uploads } : { messages: [{ id: 'wamid.picture' }] })
  }
  const config = { ...readWhatsAppConfig({ ...full, WHATSAPP_HEADER_IMAGE_BASE_URL: 'https://images.example.test/brand/' }), ...settings }
  const post = templatePoster(config, request, clock)
  const send = (header = HEADER_IMAGES.confirmed, to = '+919000000001') => post(to, 'sks_order_confirmed', ['there'], { header })
  return { steps, sends, send, post, events: () => warn.mock.calls.map(call => call.arguments) }
}
const link = { link: 'https://images.example.test/brand/whatsapp-confirmed.jpg' }
const unavailable = [['{"event":"whatsapp_picture_upload_failed"}']]
const refused = code => Response.json({ error: { code, message: 'Fixture provider text' } }, { status: 400 })

test('a header picture is uploaded once and goes by its id; each picture has its own, renewed after 25 days', async t => {
  let read, upload, now = Date.now()
  const world = pictureWorld(t, { clock: () => now, answers: {
    read: [async (target, init) => { read = [target, init]; return new Response('fixture picture', { headers: { 'Content-Type': 'image/jpeg' } }) }],
    upload: [async (target, init) => { upload = [target, init]; return Response.json({ id: '900' }) }] } })
  assert.deepEqual(await world.send(), { kind: 'sent', id: 'wamid.picture' })
  assert.deepEqual([world.steps, world.sends], [['read', 'upload', 'send'], [{ id: '900' }]])
  assert.deepEqual([read[0], read[1].redirect], [link.link, 'error'])
  assert.equal(read[1].headers, undefined, 'the picture host never sees the token')
  const [target, { method, headers, body, redirect }] = upload
  assert.deepEqual([target, method, headers, redirect],
    ['https://graph.facebook.com/v23.0/1234567890/media', 'POST', { Authorization: 'Bearer ' + token }, 'error'])
  assert.deepEqual([body.get('messaging_product'), body.get('type'), body.get('file').type, await body.get('file').text()],
    ['whatsapp', 'image/jpeg', 'image/jpeg', 'fixture picture'])

  now += 24 * 86_400_000
  await world.send()
  assert.deepEqual([world.steps.slice(3), world.sends[1]], [['send'], { id: '900' }], 'the kept id, no upload')
  await world.send(HEADER_IMAGES.cancelled)
  assert.deepEqual([world.steps.slice(4), world.sends[2]], [['read', 'upload', 'send'], { id: '901' }])
  now += 2 * 86_400_000
  await world.send()
  assert.deepEqual([world.steps.slice(7), world.sends[3]], [['read', 'upload', 'send'], { id: '902' }], 'past 25 days')
  assert.deepEqual(world.events(), [])
})

test('two sends at once upload the picture once', async t => {
  const world = pictureWorld(t)
  await Promise.all([world.send(), world.send()])
  assert.deepEqual([world.steps.filter(step => step !== 'send'), world.sends], [['read', 'upload'], [{ id: '901' }, { id: '901' }]])
})

test('a fault with the picture sends the link, logs a fixed event only, and a later message tries again', async t => {
  const picture = (body, type = 'image/jpeg', status = 200) => new Response(body, { status, headers: { 'Content-Type': type } })
  for (const [name, answers] of Object.entries({
    'host down': { read: [new Error('getaddrinfo images.example.test')] }, 'not found': { read: [picture('none', 'image/jpeg', 404)] },
    'not a picture': { read: [picture('<html>', 'text/html')] }, 'empty': { read: [picture('')] },
    'too large': { read: [picture(new Uint8Array(5 * 1024 * 1024 + 1))] },
    'upload refused': { upload: [refused(100)] }, 'upload timed out': { upload: [Object.assign(new Error('slow'), { name: 'TimeoutError' })] },
    'no id': { upload: [Response.json({})] }, 'odd id': { upload: [Response.json({ id: 'a b"' })] },
  })) await t.test(name, async t => {
    const world = pictureWorld(t, { answers })
    assert.deepEqual(await world.send(), { kind: 'sent', id: 'wamid.picture' })
    await world.send()
    assert.deepEqual(world.sends[0], link)
    assert.match(world.sends[1].id, /^90\d$/, 'the next message has its picture by id')
    assert.deepEqual(world.events(), unavailable)
  })
})

test('an id that Meta refuses is forgotten, and the message goes once more with the link', async t => {
  const world = pictureWorld(t, { answers: { send: [undefined, refused(131009)] } })
  await world.send()
  assert.deepEqual(await world.send(), { kind: 'sent', id: 'wamid.picture' })
  assert.deepEqual(world.sends, [{ id: '901' }, { id: '901' }, link])
  await world.send()
  assert.deepEqual(world.sends[3], { id: '902' }, 'uploaded again')
  // The longest way: id refused, then a template with a text header.
  const longest = pictureWorld(t, { answers: { send: [refused(131009), refused(132012)] } })
  assert.deepEqual(await longest.send(), { kind: 'sent', id: 'wamid.picture' })
  assert.deepEqual([longest.steps, longest.sends], [['read', 'upload', 'send', 'send', 'send'], [{ id: '901' }, link, 'body']])
})

test('with a picture id every other answer is handled as before: no second send with the link', async t => {
  for (const [name, answer, sends, outcome] of [
    ['template', refused(132012), [{ id: '901' }, 'body'], { kind: 'sent', id: 'wamid.picture' }],
    ['not on WhatsApp', refused(131026), [{ id: '901' }], { kind: 'fail', code: 'NOT_WHATSAPP_USER' }],
    ['token', refused(190), [{ id: '901' }], { kind: 'auth', code: 'AUTH_ERROR' }],
    ['busy', new Response('', { status: 429 }), [{ id: '901' }], { kind: 'retry', code: 'RATE_LIMITED' }],
    ['down', new Response('', { status: 503 }), [{ id: '901' }], { kind: 'retry', code: 'PROVIDER_ERROR' }],
    // Meta took it but its answer was unreadable: a second send could reach the customer twice.
    ['accepted, unclear', Response.json({}), [{ id: '901' }], { kind: 'fail', code: 'PROVIDER_ERROR', accepted: true }],
  ]) await t.test(name, async t => {
    const world = pictureWorld(t, { answers: { send: [answer] } })
    assert.deepEqual(await world.send(), outcome)
    assert.deepEqual(world.sends, sends)
  })
})

test('nothing is uploaded for a message without a picture, a code, or a number off the list', async t => {
  const world = pictureWorld(t, { settings: { allowedTo: ['919000000001'] } })
  await world.post('+919000000001', 'sks_new_order', ['8F3C2A71'])
  assert.deepEqual(await world.send(HEADER_IMAGES.confirmed, '+919000000002'), { kind: 'fail', code: 'NOT_ELIGIBLE' })
  assert.deepEqual(world.steps, ['send'])
})

test('WhatsApp number check: codes, tries, sessions, phones and caps', { skip: !redisUrl && 'requires disposable Redis' }, async t => {
  const redis = createClient({ url: redisUrl })
  await redis.connect()
  t.after(() => redis.quit())
  await redis.del('sks:wa-cap:day')
  const logs = []
  for (const method of ['log', 'info', 'warn', 'error']) t.mock.method(console, method, (...args) => { logs.push(args.map(String).join(' ')) })
  const config = readWhatsAppConfig(full)
  let answer = () => Response.json({ messages: [{ id: 'wamid.code' }] })
  const sent = []
  const request = async (_target, init) => { sent.push(JSON.parse(init.body)); return answer() }
  // A signed-in customer whose session key comes from a header; without one, no session.
  const customer = (req, res, next) => { res.locals.customerSession = req.get('X-Session') ?? ''; res.locals.customerUid = req.get('X-Uid') || res.locals.customerSession; next() }
  const serve = async (configured, limits, captcha) => {
    const server = express().use('/verify', whatsappVerifyRoutes(redis, customer, configured, 'sks_whatsapp_code', undefined,
      { ...readVerifyLimits({}), ...limits }, request, captcha)).listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    return 'http://127.0.0.1:' + server.address().port + '/verify'
  }
  const call = async (base, path, session, body, uid = '') => {
    const response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session': session, 'X-Uid': uid, 'X-Captcha-Token': 'fixture' },
      body: JSON.stringify(body) })
    const json = await response.json()
    return [response.status, json.error ? json.error.code : json, json.error]
  }
  const lastCode = () => sent.at(-1).template.components[0].parameters[0].text
  const phone = () => '+9190000' + String(Math.floor(10_000 + Math.random() * 89_999))

  // The global day cap first, on its own counter.
  const capped = await serve(config, { perDay: 1 })
  assert.equal((await call(capped, '/start', randomUUID(), { phone: phone() }))[0], 202)
  const [dayStatus, dayCode, dayError] = await call(capped, '/start', randomUUID(), { phone: phone() })
  assert.deepEqual([dayStatus, dayCode], [429, 'TOO_MANY_CODES'])
  assert.ok(dayError.details.retryAfterSeconds > 0)
  await redis.del('sks:wa-cap:day')
  // A code needs the security check, as on the forms; asking for a known number or checking a code does not.
  let human = false
  const guarded = await serve(config, { perSession: 50, perAddress: 100 }, { siteKey: 'fixture', verify: async (token, action) => human && token === 'fixture' && action === 'inquiry' })
  const before = sent.length
  assert.deepEqual((await call(guarded, '/start', 'guard', { phone: phone() })).slice(0, 2), [403, 'CAPTCHA_REQUIRED'])
  assert.deepEqual([(await call(guarded, '/known', 'guard', { phone: phone() }))[0], sent.length], [200, before])
  human = true
  // At most 40 a day from one address, whoever signs in there.
  for (let i = 0; i < 40; i++) assert.equal((await call(guarded, '/start', randomUUID(), { phone: phone() }))[0], 202, String(i))
  assert.deepEqual((await call(guarded, '/start', randomUUID(), { phone: phone() })).slice(0, 2), [429, 'RATE_LIMITED'])
  assert.equal(sent.length, before + 40)
  await redis.del('sks:wa-cap:day')

  // One account can't use up the shop's day: at most 10 codes in 24 hours, also after a new sign-in; others go on.
  const buyer = randomUUID()
  const roomy = await serve(config, { perSession: 1, perAddress: 100 })
  for (let i = 0; i < 10; i++) assert.equal((await call(roomy, '/start', randomUUID(), { phone: phone() }, buyer))[0], 202)
  assert.deepEqual((await call(roomy, '/start', randomUUID(), { phone: phone() }, buyer)).slice(0, 2), [429, 'TOO_MANY_CODES'])
  assert.equal((await call(roomy, '/start', randomUUID(), { phone: phone() }))[0], 202)
  assert.equal(await redis.get('sks:wa-cap:day'), '11', 'a refused code uses up nothing of the day')
  assert.deepEqual(await codesToday(redis, 170)(), { today: 11, limit: 170 })
  assert.equal((await redis.keys('sks:wa-cap:customer-day:*' + buyer + '*')).length, 0)
  await redis.del('sks:wa-cap:day')

  const base = await serve(config, {})
  assert.deepEqual((await call(await serve(undefined, {}), '/start', randomUUID(), { phone: phone() })).slice(0, 2), [409, 'WHATSAPP_OFF'])
  assert.deepEqual((await call(base, '/start', '', { phone: phone() })).slice(0, 2), [401, 'SIGN_IN_REQUIRED'])
  assert.deepEqual((await call(base, '/start', 'a', { phone: '98765' })).slice(0, 2), [422, 'INVALID_PHONE'])
  assert.deepEqual((await call(base, '/start', 'a', { phone: '+14155550100' })).slice(0, 2), [422, 'WHATSAPP_INDIA_ONLY'])
  assert.deepEqual((await call(base, '/start', 'a', { phone: phone(), extra: 1 })).slice(0, 2), [422, 'INVALID_INPUT'])

  // Start: a 6-digit code in the body and the copy-code button; only its HMAC is stored, for 5 minutes.
  const session = randomUUID(), mine = phone(), other = phone()
  assert.deepEqual((await call(base, '/start', session, { phone: mine })).slice(0, 2), [202, { data: { status: 'sent', resendInSeconds: 60 } }])
  const code = lastCode()
  assert.match(code, /^\d{6}$/)
  assert.deepEqual(sent.at(-1).template, { name: 'sks_whatsapp_code', language: { code: 'en' }, components: [
    { type: 'body', parameters: [{ type: 'text', text: code }] },
    { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] }] })
  const stored = await redis.hGetAll('sks:wa-code:' + session)
  assert.ok(!JSON.stringify(stored).includes(code) && !JSON.stringify(stored).includes(mine.slice(3)))
  assert.ok((await redis.ttl('sks:wa-code:' + session)) > 290)
  // A wrong code, the right code for another phone, the right code in another session: all fail.
  const wrong = code === '000000' ? '000001' : '000000'
  assert.deepEqual(await call(base, '/check', session, { phone: mine, code: wrong }), [422, 'WRONG_CODE', { code: 'WRONG_CODE', message: 'That code is not right.', details: { triesLeft: 4 } }])
  assert.equal((await call(base, '/check', session, { phone: other, code }))[2].details.triesLeft, 3)
  assert.deepEqual((await call(base, '/check', randomUUID(), { phone: mine, code })).slice(0, 2), [410, 'CODE_EXPIRED'])
  assert.deepEqual((await call(base, '/check', session, { phone: mine, code })).slice(0, 2), [200, { data: { verified: true } }])
  assert.deepEqual((await call(base, '/check', session, { phone: mine, code })).slice(0, 2), [410, 'CODE_EXPIRED'], 'no replay')
  assert.equal(await verifiedWhatsApp(redis)({ locals: { customerUid: session } }, mine), true)
  assert.equal(await verifiedWhatsApp(redis)({ locals: { customerUid: session } }, other), false)
  assert.equal(await verifiedWhatsApp(redis)({ locals: { customerUid: randomUUID() } }, mine), false)

  // A resend replaces the code; 5 wrong tries lock it, even for the right code after.
  const again = randomUUID(), number = phone()
  await call(base, '/start', again, { phone: number })
  const old = lastCode()
  await call(base, '/start', again, { phone: number })
  const fresh = lastCode()
  if (old !== fresh) assert.equal((await call(base, '/check', again, { phone: number, code: old }))[1], 'WRONG_CODE')
  const bad = fresh === '999999' ? '999998' : '999999'
  for (let i = old !== fresh ? 2 : 1; i < 5; i++) assert.equal((await call(base, '/check', again, { phone: number, code: bad }))[1], 'WRONG_CODE')
  assert.deepEqual((await call(base, '/check', again, { phone: number, code: bad })).slice(0, 2), [429, 'TOO_MANY_ATTEMPTS'])
  assert.deepEqual((await call(base, '/check', again, { phone: number, code: fresh })).slice(0, 2), [410, 'CODE_EXPIRED'], 'locked')
  // Expiry.
  const late = randomUUID(), latePhone = phone()
  await call(base, '/start', late, { phone: latePhone })
  await redis.pExpire('sks:wa-code:' + late, 1)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual((await call(base, '/check', late, { phone: latePhone, code: lastCode() })).slice(0, 2), [410, 'CODE_EXPIRED'])

  // Per session and per phone caps.
  const busy = randomUUID()
  const limited = await serve(config, { perSession: 2, perPhone: 2 })
  for (let i = 0; i < 2; i++) assert.equal((await call(limited, '/start', busy, { phone: phone() }))[0], 202)
  assert.deepEqual((await call(limited, '/start', busy, { phone: phone() })).slice(0, 2), [429, 'TOO_MANY_CODES'])
  const shared = phone()
  for (let i = 0; i < 2; i++) assert.equal((await call(limited, '/start', randomUUID(), { phone: shared }))[0], 202)
  assert.deepEqual((await call(limited, '/start', randomUUID(), { phone: shared })).slice(0, 2), [429, 'TOO_MANY_CODES'])

  // One answer whether or not the number is on WhatsApp; other provider errors are generic, and the code is removed.
  answer = () => Response.json({ error: { code: 131026 } }, { status: 400 })
  assert.deepEqual((await call(base, '/start', randomUUID(), { phone: phone() }))[0], 202)
  answer = () => Response.json({ error: { code: 1 } }, { status: 500 })
  const failed = randomUUID()
  assert.deepEqual((await call(base, '/start', failed, { phone: phone() })).slice(0, 2), [502, 'WHATSAPP_SEND_FAILED'])
  assert.equal(await redis.exists('sks:wa-code:' + failed), 0)

  // Logs carry codes only: no code and no phone.
  const codes = sent.map(body => body.template.components[0].parameters[0].text)
  const phones = sent.map(body => body.to.slice(2))
  for (const line of logs) for (const secret of [...codes, ...phones]) assert.ok(!line.includes(secret), line)
})

test('enquiry forms: WhatsApp code by verification id, one enquiry per proof, kept apart from checkout', { skip: !redisUrl && 'requires disposable Redis' }, async t => {
  const redis = createClient({ url: redisUrl })
  await redis.connect()
  t.after(() => redis.quit())
  await redis.del(['sks:wa-cap:day', 'sks:wa-cap:form-day'])
  const logs = []
  for (const method of ['log', 'info', 'warn', 'error']) t.mock.method(console, method, (...args) => { logs.push(args.map(String).join(' ')) })
  const sent = []
  const request = async (_target, init) => { sent.push(JSON.parse(init.body)); return Response.json({ messages: [{ id: 'wamid.form' }] }) }
  let human = true
  const captcha = { siteKey: 'fixture-site-key', verify: async () => human }
  const made = new Map()
  const store = { create: (id, fields) => made.has(id) ? 'repeat' : (made.set(id, fields), 'created') }
  const fail = (res, status, code, message) => res.status(status).json({ error: { code, message } })
  const codes = formWhatsAppCodes(redis, readWhatsAppConfig(full), 'sks_whatsapp_code', readVerifyLimits({}), request)
  const serve = async withCodes => {
    const server = express().use('/inquiries', inquiryRoutes(store, fail, captcha, undefined, undefined, withCodes ? codes : undefined))
      .listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    return 'http://127.0.0.1:' + server.address().port + '/inquiries'
  }
  const [base, off] = [await serve(true), await serve(false)]
  const call = async (target, body, headers = {}) => {
    const response = await fetch(target, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json',
      'X-Inquiry-Request': '1', 'X-Captcha-Token': 'fixture', ...headers } })
    const json = await response.json()
    return [response.status, json.error ? json.error.code : json, json.error]
  }
  const lastCode = () => sent.at(-1).template.components[0].parameters[0].text
  const phone = '+919000061111'

  // The public config tells the page whether to offer the tick.
  assert.equal((await (await fetch(base + '/captcha')).json()).data.whatsapp, true)
  assert.equal((await (await fetch(off + '/captcha')).json()).data.whatsapp, false)
  // Header, off, phone and security check, all before any code is sent.
  assert.deepEqual((await call(base + '/whatsapp/start', { phone }, { 'X-Inquiry-Request': '0' })).slice(0, 2), [403, 'ORIGIN_DENIED'])
  assert.deepEqual((await call(off + '/whatsapp/start', { phone })).slice(0, 2), [409, 'WHATSAPP_OFF'])
  assert.deepEqual((await call(base + '/whatsapp/start', { phone: '+14155550100' })).slice(0, 2), [422, 'WHATSAPP_INDIA_ONLY'])
  human = false
  assert.deepEqual((await call(base + '/whatsapp/start', { phone })).slice(0, 2), [403, 'CAPTCHA_REQUIRED'])
  human = true
  assert.equal(sent.length, 0)

  const [status, started] = await call(base + '/whatsapp/start', { phone })
  assert.equal(status, 202)
  const { verificationId } = started.data
  assert.match(verificationId, /^[A-Za-z0-9_-]{43}$/)
  assert.deepEqual(started.data, { status: 'sent', verificationId, resendInSeconds: 60 })
  assert.deepEqual([await redis.get('sks:wa-cap:day'), await redis.get('sks:wa-cap:form-day')], [null, '1'], 'counted in the forms\' own day')
  const code = lastCode()
  const wrong = code === '000000' ? '000001' : '000000'
  assert.deepEqual((await call(base + '/whatsapp/check', { verificationId, phone, code: wrong }))[2].details, { triesLeft: 4 })
  assert.deepEqual((await call(base + '/whatsapp/check', { verificationId, phone: '+919000061112', code }))[1], 'WRONG_CODE', 'another phone')
  assert.deepEqual((await call(base + '/whatsapp/check', { verificationId: 'x'.repeat(43), phone, code })).slice(0, 2), [410, 'CODE_EXPIRED'])
  assert.deepEqual((await call(base + '/whatsapp/check', { verificationId, phone, code })).slice(0, 2), [200, { data: { verified: true } }])
  assert.deepEqual((await call(base + '/whatsapp/check', { verificationId, phone, code }))[1], 'CODE_EXPIRED', 'single use')
  // A form proof never counts for checkout; Redis holds the id only as a hash.
  assert.equal(await verifiedWhatsApp(redis)({ locals: { customerUid: verificationId } }, phone), false)
  assert.equal((await redis.keys('*' + verificationId + '*')).length, 0)
  // Five wrong codes lock a form code, even for the right code after.
  const [, again] = await call(base + '/whatsapp/start', { phone })
  const lockedId = again.data.verificationId, right = lastCode(), miss = right === '999999' ? '999998' : '999999'
  for (let i = 0; i < 4; i++) assert.equal((await call(base + '/whatsapp/check', { verificationId: lockedId, phone, code: miss }))[1], 'WRONG_CODE')
  assert.deepEqual((await call(base + '/whatsapp/check', { verificationId: lockedId, phone, code: miss })).slice(0, 2), [429, 'TOO_MANY_ATTEMPTS'])
  assert.equal((await call(base + '/whatsapp/check', { verificationId: lockedId, phone, code: right }))[1], 'CODE_EXPIRED')

  const enquiry = { type: 'contact', name: 'Test Guest', phone, message: 'Please call me.', whatsappOptIn: true }
  const post = (key, body) => call(base, body, { 'Idempotency-Key': key })
  assert.deepEqual((await post(randomUUID(), enquiry)).slice(0, 2), [409, 'WHATSAPP_NOT_VERIFIED'], 'no proof')
  assert.deepEqual((await post(randomUUID(), { ...enquiry, phone: '+919000061112', whatsappVerification: verificationId })).slice(0, 2),
    [409, 'WHATSAPP_NOT_VERIFIED'], 'another phone')
  // The enquiry phone is trimmed before it is compared with the proof.
  const key = randomUUID()
  assert.equal((await post(key, { ...enquiry, phone: ' ' + phone + ' ', whatsappVerification: verificationId }))[0], 201)
  assert.equal(made.get(key).whatsappVerification, undefined, 'the proof is not stored')
  assert.equal((await post(key, { ...enquiry, whatsappVerification: verificationId }))[0], 200, 'a retry of the same enquiry')
  assert.deepEqual((await post(randomUUID(), { ...enquiry, whatsappVerification: verificationId })).slice(0, 2),
    [409, 'WHATSAPP_NOT_VERIFIED'], 'one enquiry per proof')
  assert.equal((await post(randomUUID(), { ...enquiry, whatsappOptIn: false })).at(0), 201, 'no tick needs no code')

  // A checkout proof never counts for a form, even with an id of the same shape.
  const session = 'C'.repeat(43)
  await knownNumbers(redis).remember(customerOwner(session), phone)
  assert.equal(await codes.spend(session, phone, randomUUID()), false)

  // The forms have their own day: a full checkout day stops no form code, and no form code counts for checkout.
  await redis.set('sks:wa-cap:day', '100000', { PX: 60_000 })
  assert.equal((await call(base + '/whatsapp/start', { phone: '+919000061115' }))[0], 202)
  assert.equal(await redis.get('sks:wa-cap:day'), '100000')
  await redis.set('sks:wa-cap:form-day', String(FORM_CODES_PER_DAY), { PX: 60_000 })
  const [capped, cappedCode, cappedError] = await call(base + '/whatsapp/start', { phone: '+919000061113' })
  assert.deepEqual([capped, cappedCode], [429, 'TOO_MANY_CODES'])
  assert.ok(cappedError.details.retryAfterSeconds > 0)
  await redis.del(['sks:wa-cap:day', 'sks:wa-cap:form-day', knownKey(customerOwner(session))])
  // At most 5 form codes a day to one number.
  const busy = '+919000061114'
  const hashed = createHash('sha256').update('sks:wa-phone:' + busy).digest('hex').slice(0, 32)
  await redis.set('sks:wa-cap:form-phone-day:' + hashed, String(FORM_CODES_PER_PHONE_DAY), { PX: 60_000 })
  assert.deepEqual((await call(base + '/whatsapp/start', { phone: busy })).slice(0, 2), [429, 'TOO_MANY_CODES'])
  await redis.del('sks:wa-cap:form-phone-day:' + hashed)

  // On staging, a number off the allowlist gets no message.
  const before = sent.length
  const staged = formWhatsAppCodes(redis, { ...readWhatsAppConfig(full), allowedTo: ['919000000001'] }, 'sks_whatsapp_code', readVerifyLimits({}), request)
  assert.equal((await staged.start('+919000061115', 'fixture')).code, 'WHATSAPP_SEND_FAILED')
  assert.equal(sent.length, before)

  for (const line of logs) for (const secret of [code, phone.slice(3), verificationId]) assert.ok(!line.includes(secret), line)
})

test('the count of today never fails or holds up its caller', async () => {
  const count = get => codesToday({ get }, 170)()
  assert.deepEqual(await count(async () => null), { today: 0, limit: 170 }, 'no code yet')
  assert.equal(await count(async () => { throw new Error('down') }), undefined)
  const started = Date.now()
  assert.equal(await count(() => new Promise(() => {})), undefined, 'no answer')
  assert.ok(Date.now() - started < 1500)
})

// Owner, 30 Dec: the same number needs no second code; a new customer, a new number or a new device does.
test('checkout asks each customer once per number, and sends nothing for a known one', { skip: !redisUrl && 'requires disposable Redis' }, async t => {
  const redis = createClient({ url: redisUrl })
  await redis.connect()
  t.after(() => redis.quit())
  await redis.del('sks:wa-cap:day')
  let sent = []
  const request = async (_target, init) => { sent.push(JSON.parse(init.body)); return Response.json({ messages: [{ id: 'wamid.known' }] }) }
  const customer = (req, res, next) => { res.locals.customerUid = req.get('X-Uid'); res.locals.customerSession = req.get('X-Session'); next() }
  const server = express().use('/verify', whatsappVerifyRoutes(redis, customer, readWhatsAppConfig(full), 'sks_whatsapp_code', undefined,
    { ...readVerifyLimits({}), perSession: 50, perPhone: 50 }, request, undefined)).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const call = async (path, uid, body) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/verify' + path, { method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'X-Uid': uid, 'X-Session': randomSession(uid) } })
    const json = await response.json()
    return [response.status, json.data ?? json.error.code]
  }
  // Every sign-in has its own session; the memory belongs to the customer.
  let signIn = 0
  const randomSession = uid => uid + '-' + signIn
  const [one, two, mine, other] = ['uid-' + randomUUID(), 'uid-' + randomUUID(), '+919000071111', '+919000071112']
  const prove = async (uid, phone) => {
    assert.equal((await call('/start', uid, { phone }))[0], 202)
    assert.equal((await call('/check', uid, { phone, code: sent.at(-1).template.components[0].parameters[0].text }))[0], 200)
  }
  const order = (uid, phone) => verifiedWhatsApp(redis)({ locals: { customerUid: uid } }, phone)

  assert.deepEqual(await call('/known', one, { phone: mine }), [200, { verified: false }], 'a new customer is asked')
  assert.equal(await order(one, mine), false)
  await prove(one, mine)
  signIn++
  sent = []
  const day = await redis.get('sks:wa-cap:day')
  assert.deepEqual(await call('/known', one, { phone: mine }), [200, { verified: true }])
  assert.deepEqual(await call('/start', one, { phone: mine }), [200, { status: 'verified' }])
  assert.equal(await order(one, mine), true)
  assert.deepEqual([sent.length, await redis.get('sks:wa-cap:day')], [0, day], 'no message and no cap used')
  // Another number, and another customer with the same number, are asked.
  assert.deepEqual([await call('/known', one, { phone: other }), await order(one, other)], [[200, { verified: false }], false])
  assert.deepEqual([await call('/known', two, { phone: mine }), await order(two, mine)], [[200, { verified: false }], false])
  assert.equal((await call('/start', two, { phone: mine }))[0], 202)
  // Both numbers of one customer stay known.
  await prove(one, other)
  assert.deepEqual([await order(one, mine), await order(one, other)], [true, true])
  assert.deepEqual(await call('/known', one, { phone: '98765' }), [422, 'INVALID_PHONE'])
  assert.deepEqual(await call('/known', one, { phone: mine, extra: 1 }), [422, 'INVALID_INPUT'])

  // Only hashes, for 180 days from the right code: use never renews it, and an older one is asked again and dropped.
  const key = knownKey(customerOwner(one)), dayMs = 86_400_000
  const stored = await redis.zRangeWithScores(key, 0, -1)
  assert.equal(stored.length, 2)
  for (const text of [key, ...stored.map(item => item.value)]) assert.ok(!text.includes(one) && !text.includes(mine.slice(3)), text)
  assert.ok(await redis.ttl(key) > 179 * 86_400)
  const [first] = stored
  await redis.zAdd(key, { value: first.value, score: Date.now() - 179 * dayMs })
  assert.deepEqual([await order(one, mine), await call('/start', one, { phone: mine })], [true, [200, { status: 'verified' }]])
  assert.ok(await redis.zScore(key, first.value) < Date.now() - 178 * dayMs)
  await redis.zAdd(key, { value: first.value, score: Date.now() - 181 * dayMs })
  assert.deepEqual([await order(one, mine), await redis.zScore(key, first.value)], [false, null])
  // Redis lost it, or the customer was deleted: asked again, and a late use does not bring it back.
  await redis.del(key)
  assert.deepEqual([await call('/known', one, { phone: other }), await order(one, other), await redis.exists(key)], [[200, { verified: false }], false, 0])
  const down = { zRemRangeByScore: async () => { throw new Error('redis unavailable') } }
  assert.equal(await verifiedWhatsApp(down)({ locals: { customerUid: one } }, mine), false, 'Redis down: asked again')
  // At most 20 numbers each, the newest. Each waits for the next millisecond: two of the same one have no order (red on GitHub, 31 Dec).
  for (let i = 0; i < 22; i++) {
    await knownNumbers(redis).remember(customerOwner(one), '+9190000720' + String(i).padStart(2, '0'))
    await new Promise(done => setTimeout(done, 2))
  }
  assert.equal(await redis.zCard(key), 20)
  assert.deepEqual([await order(one, '+919000072000'), await order(one, '+919000072021')], [false, true])
  await redis.del(key)
})

test('forms ask a visitor once per device, a signed-in customer once per account, and never trust a typed number', { skip: !redisUrl && 'requires disposable Redis' }, async t => {
  const redis = createClient({ url: redisUrl })
  await redis.connect()
  t.after(() => redis.quit())
  await redis.del(['sks:wa-cap:day', 'sks:wa-cap:form-day'])
  let sent = []
  const request = async (_target, init) => { sent.push(JSON.parse(init.body)); return Response.json({ messages: [{ id: 'wamid.device' }] }) }
  let human = true
  const store = { create: () => 'created' }
  const fail = (res, status, code, message) => res.status(status).json({ error: { code, message } })
  // The request limits have their own tests; here every count is the first.
  const roomy = () => ({ init() {}, increment: async () => ({ totalHits: 1, resetTime: new Date(Date.now() + 60_000) }), decrement() {}, resetKey() {} })
  const signedIn = async req => { if (req.get('X-Uid') === 'broken') throw new Error('sign-in unavailable'); return req.get('X-Uid') }
  const serve = async origin => {
    const codes = formWhatsAppCodes(redis, readWhatsAppConfig(full), 'sks_whatsapp_code', { ...readVerifyLimits({}), perPhone: 50 }, request, signedIn)
    // The day's count per number is not under test either.
    await redis.del([phone, other].map(number => 'sks:wa-cap:form-phone-day:' + createHash('sha256').update('sks:wa-phone:' + number).digest('hex').slice(0, 32)))
    const server = express().use('/inquiries', inquiryRoutes(store, fail, { siteKey: 'fixture', verify: async () => human }, roomy, origin, codes))
      .listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    return 'http://127.0.0.1:' + server.address().port + '/inquiries'
  }
  const phone = '+919000081111', other = '+919000081112'
  const [base, secure] = [await serve(), await serve('https://shop.example.test')]
  const call = async (path, body, headers = {}, target = base) => {
    const response = await fetch(target + path, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json',
      'X-Inquiry-Request': '1', 'X-Captcha-Token': 'fixture', 'Idempotency-Key': randomUUID(), ...headers } })
    const json = await response.json()
    return { status: response.status, data: json.data ?? json.error.code, cookies: response.headers.getSetCookie() }
  }
  const prove = async (number, headers, target) => {
    const { data } = await call('/whatsapp/start', { phone: number }, headers, target)
    const done = await call('/whatsapp/check', { verificationId: data.verificationId, phone: number,
      code: sent.at(-1).template.components[0].parameters[0].text }, headers, target)
    assert.deepEqual([done.status, done.cookies], [200, []], 'a code alone sets no cookie')
    return data.verificationId
  }
  const known = async (number, headers) => (await call('/whatsapp/known', { phone: number }, headers)).data
  const enquiry = (number, headers, whatsappVerification, target) => call('', { type: 'contact', name: 'Test Guest', phone: number, message: 'Please call me.',
    whatsappOptIn: true, whatsappVerification }, headers, target)
  // A code, then the enquiry it was for: the visitor's device is remembered only then.
  const proveAndSend = async (number, headers, target) => {
    const { status, cookies } = await enquiry(number, headers, await prove(number, headers, target), target)
    assert.equal(status, 201)
    return cookies
  }

  assert.deepEqual(await known(phone), { verified: false })
  const [cookie, ...more] = await proveAndSend(phone)
  assert.equal(more.length, 0)
  assert.match(cookie, /^sks_wa_device_dev=[A-Za-z0-9_-]{43}; Max-Age=15552000; Path=\/; .*HttpOnly; SameSite=Lax$/)
  const device = { Cookie: cookie.split(';')[0] }
  sent = []
  assert.deepEqual(await known(phone, device), { verified: true })
  const start = await call('/whatsapp/start', { phone }, device)
  assert.deepEqual([start.status, start.data, sent.length], [200, { status: 'verified' }, 0])
  // Known on this device: each new enquiry passes without a proof; use renews neither the number nor the cookie.
  for (let i = 0; i < 2; i++) {
    const { status, cookies } = await enquiry(phone, device)
    assert.deepEqual([status, cookies], [201, []])
  }
  // The security check stays, for the code and for the enquiry.
  human = false
  assert.equal((await call('/whatsapp/start', { phone }, device)).data, 'CAPTCHA_REQUIRED')
  assert.equal((await enquiry(phone, device)).data, 'CAPTCHA_REQUIRED')
  human = true
  // No cookie, another or a malformed device, another number: asked.
  for (const headers of [{}, { Cookie: 'sks_wa_device_dev=' + 'x'.repeat(43) }, { Cookie: 'sks_wa_device_dev=' }]) {
    assert.deepEqual([await known(phone, headers), (await enquiry(phone, headers)).data], [{ verified: false }, 'WHATSAPP_NOT_VERIFIED'])
  }
  assert.deepEqual([await known(other, device), (await enquiry(other, device)).data], [{ verified: false }, 'WHATSAPP_NOT_VERIFIED'])
  // A second number on the same device keeps the device id.
  assert.equal((await proveAndSend(other, device))[0].split(';')[0], device.Cookie)
  assert.deepEqual([await known(phone, device), await known(other, device)], [{ verified: true }, { verified: true }])
  assert.equal((await redis.keys('*' + device.Cookie.split('=')[1] + '*')).length, 0, 'the device id is kept only as a hash')

  // Signed in: the customer's memory, shared with checkout, never the device's.
  const uid = 'uid-' + randomUUID(), shopper = { ...device, 'X-Uid': uid }
  assert.deepEqual([await known(phone, shopper), (await enquiry(phone, shopper)).data], [{ verified: false }, 'WHATSAPP_NOT_VERIFIED'])
  await prove(phone, { 'X-Uid': uid })
  assert.equal(await verifiedWhatsApp(redis)({ locals: { customerUid: uid } }, phone), true)
  const own = randomUUID(), used = await enquiry(phone, { ...device, 'X-Uid': uid, 'Idempotency-Key': own })
  assert.deepEqual([await known(phone, { 'X-Uid': uid }), used.status, used.cookies, await redis.exists(knownEnquiryKey(own))], [{ verified: true }, 201, [], 0],
    'no device entry for a customer')
  // The sign-in can't be read: nothing counts as known and nothing is remembered.
  assert.deepEqual([await known(phone, { ...device, 'X-Uid': 'broken' }), await proveAndSend(phone, { ...device, 'X-Uid': 'broken' })], [{ verified: false }, []])

  // Erasing an enquiry can find the device that sent it.
  const id = randomUUID()
  await enquiry(phone, { ...device, 'Idempotency-Key': id })
  assert.equal(await redis.get(knownEnquiryKey(id)), knownKey('device:' + device.Cookie.split('=')[1]))
  assert.ok(await redis.ttl(knownEnquiryKey(id)) > 179 * 86_400)
  // Over https the cookie is host-bound and secure.
  assert.match((await proveAndSend(phone, { Origin: 'https://shop.example.test' }, secure))[0], /^__Host-sks_wa_device=.*Path=\/; .*HttpOnly; Secure; SameSite=Lax$/)
  assert.equal((await call('/whatsapp/known', { phone }, {}, secure)).data, 'ORIGIN_DENIED')
  await redis.del(knownKey(customerOwner(uid)))
})
