import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buyerFirstName, classify, orderParameters, readWhatsAppConfig, sanitize, sendTemplate, startWhatsAppLoop } from './dist/server/infrastructure/whatsapp.js'
import { once } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import express from 'express'
import { createClient } from 'redis'
import { FORM_CODES_PER_DAY, FORM_CODES_PER_PHONE_DAY, formWhatsAppCodes, readVerifyLimits, verifiedWhatsApp, whatsappVerifyRoutes } from './dist/server/infrastructure/whatsappVerify.js'
import { inquiryRoutes } from './dist/server/inquiries.js'

// A fake token shape only; never a real one.
const token = 'EAAfixture' + 'x'.repeat(40)
const full = { WHATSAPP_ORDER_MESSAGES: '1', WHATSAPP_PHONE_NUMBER_ID: '1234567890', WHATSAPP_ACCESS_TOKEN: token }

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
    [200, {}, { kind: 'fail', code: 'PROVIDER_ERROR' }],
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
  const customer = (req, res, next) => { res.locals.customerSession = req.get('X-Session') ?? ''; next() }
  const serve = async (configured, limits) => {
    const server = express().use('/verify', whatsappVerifyRoutes(redis, customer, configured, 'sks_whatsapp_code', undefined,
      { ...readVerifyLimits({}), ...limits }, request)).listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    return 'http://127.0.0.1:' + server.address().port + '/verify'
  }
  const call = async (base, path, session, body) => {
    const response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session': session },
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
  assert.equal(await verifiedWhatsApp(redis)({ locals: { customerSession: session } }), mine)
  assert.equal(await verifiedWhatsApp(redis)({ locals: { customerSession: randomUUID() } }), undefined)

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

  const day = Number(await redis.get('sks:wa-cap:day') ?? 0)
  const [status, started] = await call(base + '/whatsapp/start', { phone })
  assert.equal(status, 202)
  const { verificationId } = started.data
  assert.match(verificationId, /^[A-Za-z0-9_-]{43}$/)
  assert.deepEqual(started.data, { status: 'sent', verificationId, resendInSeconds: 60 })
  assert.equal(Number(await redis.get('sks:wa-cap:day')), day + 1, 'counted in the shared day')
  const code = lastCode()
  const wrong = code === '000000' ? '000001' : '000000'
  assert.deepEqual((await call(base + '/whatsapp/check', { verificationId, phone, code: wrong }))[2].details, { triesLeft: 4 })
  assert.deepEqual((await call(base + '/whatsapp/check', { verificationId, phone: '+919000061112', code }))[1], 'WRONG_CODE', 'another phone')
  assert.deepEqual((await call(base + '/whatsapp/check', { verificationId: 'x'.repeat(43), phone, code })).slice(0, 2), [410, 'CODE_EXPIRED'])
  assert.deepEqual((await call(base + '/whatsapp/check', { verificationId, phone, code })).slice(0, 2), [200, { data: { verified: true } }])
  assert.deepEqual((await call(base + '/whatsapp/check', { verificationId, phone, code }))[1], 'CODE_EXPIRED', 'single use')
  // A form proof never counts for checkout; Redis holds the id only as a hash.
  assert.equal(await verifiedWhatsApp(redis)({ locals: { customerSession: verificationId } }), undefined)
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
  await redis.set('sks:wa-verified:' + session, JSON.stringify({ phone, at: Date.now() }), { EX: 60 })
  assert.equal(await codes.spend(session, phone, randomUUID()), false)

  // At most 30 form codes a day; a refused form code uses up none of the shared day.
  await redis.set('sks:wa-cap:form-day', String(FORM_CODES_PER_DAY), { PX: 60_000 })
  const dayBefore = await redis.get('sks:wa-cap:day')
  const [capped, cappedCode, cappedError] = await call(base + '/whatsapp/start', { phone: '+919000061113' })
  assert.deepEqual([capped, cappedCode], [429, 'TOO_MANY_CODES'])
  assert.ok(cappedError.details.retryAfterSeconds > 0)
  assert.equal(await redis.get('sks:wa-cap:day'), dayBefore)
  await redis.del(['sks:wa-cap:form-day', 'sks:wa-verified:' + session])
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
