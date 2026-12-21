import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buyerFirstName, classify, orderParameters, readWhatsAppConfig, sanitize, startWhatsAppLoop } from './dist/server/infrastructure/whatsapp.js'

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
