import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { createServer } from 'vite'

let vite
let admin

before(async () => {
  vite = await createServer({
    configFile: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { resolve: { externalConditions: ['node', 'module-sync'] } },
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: 'custom',
  })
  admin = await vite.ssrLoadModule('/src/pages/AdminPage.tsx')
})

after(async () => { await vite?.close() })

const enquiry = (id, source) => ({ id, source, name: 'Asha', email: 'asha@example.test', subject: `Topic ${id}`, message: 'Hello', status: 'New', createdAt: '2026-12-01T10:00:00Z' })

test('only enquiries an admin created can be edited; customer enquiries keep the status control', () => {
  const items = [enquiry('E1', 'admin'), enquiry('E2', 'contact'), enquiry('E3', undefined)]
  const html = renderToString(createElement(admin.Queue, {
    items, stages: ['New', 'In review', 'Resolved'], update: () => {}, remove: () => {}, restore: () => {},
    pending: false, archived: false, edit: () => {},
  }))
  assert.equal(html.match(/>Edit<\/button>/g)?.length, 1, 'one Edit button, for the admin enquiry only')
  const rows = html.split('class="ks-admin-row"').slice(1)
  assert.match(rows[0], />Edit<\/button>/)
  assert.doesNotMatch(rows[1], />Edit</, 'contact enquiry')
  assert.doesNotMatch(rows[2], />Edit</, 'a missing source counts as contact')
  for (const id of ['E1', 'E2', 'E3']) assert.match(html, new RegExp(`name="inquiry-status-${id}"`), `status control for ${id}`)
})

test('a message with an order number offers "Open this order"', async () => {
  const { orderNumberIn } = await vite.ssrLoadModule('/src/data/orderNumber.ts')
  for (const text of ['Please cancel my order ABCDEF12.', 'Order reference: abcdef12\nwrong sweets', 'order no. abcdef12-3456-4789-8abc-def012345678']) assert.equal(orderNumberIn(text), 'ABCDEF12', text)
  for (const text of ['I want to order sweets', 'order 9876543210', 'ABCDEF12']) assert.equal(orderNumberIn(text), null, text)
  const items = [{ ...enquiry('E1', 'contact'), message: 'Please cancel my order ABCDEF12.' }, enquiry('E2', 'contact')]
  const html = renderToString(createElement(admin.Queue, {
    items, stages: ['New'], update: () => {}, remove: () => {}, restore: () => {}, pending: false, archived: false, openOrder: () => {},
  }))
  assert.equal(html.match(/>Open this order<\/button>/g)?.length, 1)
})

test('a message with a phone number can be answered on WhatsApp with one tap', () => {
  const items = [{ ...enquiry('E1', 'contact'), name: 'Asha Kumar', phone: '+919876543210', message: 'Please cancel my order ABCDEF12.' },
    { ...enquiry('E2', 'contact'), phone: '+6591234567' }, enquiry('E3', 'contact')]
  const draw = archived => renderToString(createElement(admin.Queue, {
    items, stages: ['New'], update: () => {}, remove: () => {}, restore: () => {}, pending: false, archived,
  }))
  const chats = [...draw(false).matchAll(/href="(https:\/\/wa\.me\/[^"]*)"/g)].map(([, href]) => decodeURIComponent(href))
  assert.deepEqual(chats, ['https://wa.me/919876543210?text=Hello Asha, thank you for your message to Sri Kanagadhara Sweets about your order ABCDEF12. ',
    'https://wa.me/6591234567?text=Hello Asha, thank you for your message to Sri Kanagadhara Sweets. '])
  assert.doesNotMatch(draw(true), /wa\.me/, 'not on archived messages')
})

test('the enquiry editor keeps +91 fixed for Indian numbers and leaves an older foreign number as stored', () => {
  const editor = phone => renderToString(createElement(admin.EnquiryEditor, {
    item: phone === undefined ? null : { ...enquiry('E1', 'admin'), phone }, csrfToken: 'token', save: () => {}, close: () => {},
  }))
  const phoneInput = html => html.match(/<input name="phone"[^>]*>/)[0]
  for (const html of [editor(undefined), editor(null)]) {
    assert.match(html, /aria-label="Country code, India \+91"/, 'a new enquiry starts at +91')
    assert.doesNotMatch(phoneInput(html), /value="[^"]/)
  }
  const indian = editor('+919876543210')
  assert.match(indian, /aria-label="Country code, India \+91"/)
  assert.match(phoneInput(indian), /value="9876543210"/, 'a stored Indian number shows its 10 digits')
  assert.match(phoneInput(indian), /pattern="\[6-9\]\[0-9\]\{9\}"/)
  const foreign = editor('+6591234567')
  assert.match(foreign, /aria-label="Country code, not chosen"/, 'an older foreign number shows no code until one is picked')
  assert.match(foreign, /Phone with country code/)
  assert.match(phoneInput(foreign), /value="\+6591234567"/, 'an older foreign number is kept as stored')
  assert.match(phoneInput(foreign), /pattern="\\\+\[1-9\]\[0-9\]\{7,14\}"/)
})

test('an order shows its WhatsApp confirmation as sent, waiting, failed with the code, or not chosen', () => {
  assert.equal(admin.whatsAppLabel({ state: 'SENT', lastError: null }), 'Sent')
  assert.equal(admin.whatsAppLabel({ state: 'QUEUED', lastError: null }), 'Waiting')
  assert.equal(admin.whatsAppLabel({ state: 'SENDING', lastError: null }), 'Waiting')
  assert.equal(admin.whatsAppLabel({ state: 'QUEUED', lastError: 'TIMEOUT' }), 'Waiting', 'a retry still waits')
  assert.equal(admin.whatsAppLabel({ state: 'FAILED', lastError: 'NOT_WHATSAPP_USER' }), 'Failed (NOT_WHATSAPP_USER)')
  assert.equal(admin.whatsAppLabel({ state: 'FAILED', lastError: null }), 'Failed')
  assert.equal(admin.whatsAppLabel(null), 'Not chosen')
})

// Super Admin "Delete a customer's data" (docs/customer-data-deletion-spec.md §8), built against fakes shaped like §5.
// Fixture identifiers only (example.test, a made-up number); masked values as the server would send them.
const erasure = () => vite.ssrLoadModule('/src/pages/AdminCustomerErasure.tsx')
const infoPage = () => vite.ssrLoadModule('/src/data/hashAnchor.ts')
const plain = html => html.replaceAll('<!-- -->', '')
const preview = (fields = {}) => ({
  customers: [
    { ref: 'c1', maskedEmail: 'as***@example.test', maskedPhone: '******4321', createdAt: '2026-11-01T04:00:00.000Z', orders: 4, openOrders: 0, addresses: 2, signIn: 'google', largeOrders: 1, blocked: null },
    { ref: 'c2', maskedEmail: null, maskedPhone: '******4321', createdAt: '2026-11-05T04:00:00.000Z', orders: 1, openOrders: 1, addresses: 0, signIn: 'phone', largeOrders: 0,
      blocked: { code: 'OPEN_ORDER', orders: ['ABCDEF12'] } },
  ],
  enquiries: [{ id: 'e1', createdAt: '2026-11-02T04:00:00.000Z', maskedEmail: 'as***@example.test', maskedPhone: null, source: 'contact', blocked: null }],
  giftOrders: [{ id: 'g1', orderNumber: '1234ABCD', createdAt: '2026-11-03T04:00:00.000Z', maskedPhone: '******4321', open: false, large: false, adminNote: true, blocked: null }],
  erase: [], keep: [], blocked: null, erasuresLeftToday: 3, previewHash: 'hash-fixture', ...fields,
})
const none = { customers: [], enquiries: [], giftOrders: [] }

test('the identifier is an email or a 10-digit Indian mobile number; anything else is refused before any lookup', async () => {
  const { identifierProblem } = await erasure()
  for (const ok of ['asha@example.test', ' Asha.R+shop@Example.test ', '9876543210', '+91 98765 43210', '098765 43210']) assert.equal(identifierProblem(ok), '', ok)
  for (const bad of ['', 'asha', '12345', '5876543210', '+1 9876543210', 'asha@', '98765 4321 0 1']) {
    assert.equal(identifierProblem(bad), 'Enter an email address or a 10-digit mobile number.', bad)
  }
})

test('the erase and keep lists follow the ticks, and nothing is erased until something is ticked and DELETE is typed', async () => {
  const { eraseSummary, canErase, erasureBody, tooManyTicked } = await erasure()
  const ticks = { customers: [], enquiries: [], giftOrders: [] }
  assert.deepEqual(eraseSummary(preview(), ticks), { erase: [], keep: [] })
  const all = { customers: ['c1'], enquiries: ['e1'], giftOrders: ['g1'] }
  assert.deepEqual(eraseSummary(preview(), all), {
    erase: ['name, email and phone on 1 account', '2 saved addresses', '1 enquiry', 'contact details on 5 orders', 'sign-in account'],
    keep: ['5 orders: items, amounts, dates, state and PIN, for tax records', 'payments and refunds',
      'on 1 order of ₹50,000 or more: the buyer’s name and address, until the tax retention ends'],
  })
  const gifts = { customers: [], enquiries: [], giftOrders: ['g1'] }
  const large = preview({ giftOrders: [{ ...preview().giftOrders[0], large: true }] })
  assert.deepEqual(eraseSummary(large, gifts).keep, ['1 order: items, amounts, dates, state and PIN, for tax records', 'payments and refunds',
    'on 1 gift order of ₹50,000 or more: the delivery address, until the tax retention ends'], 'a receiver’s erasure keeps only the delivery address')
  assert.equal(tooManyTicked({ customers: Array(21).fill('c'), enquiries: [], giftOrders: [] }), true, 'the server takes at most 20 in each list')
  assert.equal(tooManyTicked({ customers: Array(20).fill('c'), enquiries: Array(20).fill('e'), giftOrders: Array(20).fill('g') }), false)
  assert.equal(canErase(ticks, 'DELETE'), false, 'nothing ticked')
  assert.equal(canErase(all, 'delete'), false, 'the text must match exactly')
  assert.equal(canErase(all, ' DELETE'), false)
  assert.equal(canErase(all, 'DELETE'), true)
  assert.deepEqual(erasureBody('asha@example.test', preview(), all),
    { identifier: 'asha@example.test', previewHash: 'hash-fixture', customerRefs: ['c1'], enquiryIds: ['e1'], orderIds: ['g1'], confirm: 'DELETE' })
})

test('the preview lists every match masked and unticked, says why a blocked item can’t be erased, and flags a gift order’s admin note', async () => {
  const { ErasurePreview } = await erasure()
  const html = plain(renderToString(createElement(ErasurePreview, { preview: preview(), ticks: { customers: [], enquiries: [], giftOrders: [] }, toggle: () => {} })))
  assert.equal(html.match(/type="checkbox"/g)?.length, 4)
  assert.doesNotMatch(html, /checked=""/, 'all unticked')
  for (const words of ['as***@example.test', '******4321', 'Order 1234ABCD', 'Accounts', 'Enquiries', 'Gift orders', 'Erasures left today: 3']) assert.ok(html.includes(words), words)
  assert.ok(html.includes('Open order ABCDEF12: finish or cancel it first.'))
  assert.match(html, /<input[^>]*type="checkbox"[^>]*disabled=""[^>]*name="erase-customer-c2"|name="erase-customer-c2"[^>]*disabled=""/)
  assert.ok(html.includes('Has an admin note: check it by hand.'))
  const review = plain(renderToString(createElement(ErasurePreview, { ticks: { customers: [], enquiries: [], giftOrders: [] }, toggle: () => {},
    preview: preview({ customers: [{ ...preview().customers[0], blocked: { code: 'PAYMENT_IN_REVIEW', orders: ['ABCDEF12', '1234ABCD'] } }] }) })))
  assert.ok(review.includes('Payment or refund still being checked on order ABCDEF12, 1234ABCD: wait until it is settled.'))
  const guard = plain(renderToString(createElement(ErasurePreview, { ticks: { customers: [], enquiries: [], giftOrders: [] }, toggle: () => {},
    preview: preview({ customers: [{ ...preview().customers[0], blocked: { code: 'ADMIN_ACCOUNT' } }] }) })))
  assert.ok(guard.includes('This is an admin account: remove it in Super Admin management first.'))
  assert.ok(html.includes('Tick only what the confirmed requester owns.'))
  const empty = plain(renderToString(createElement(ErasurePreview, { preview: preview(none), ticks: { customers: [], enquiries: [], giftOrders: [] }, toggle: () => {} })))
  assert.ok(empty.includes('Nothing matches. Tell the person we hold no data we could confirm as theirs.'))
})

test('the lookup form keeps the identifier out of the URL and the browser, and reminds the admin to confirm who is asking', async () => {
  const { ErasureFind } = await erasure()
  const html = plain(renderToString(createElement(ErasureFind, { value: '', change: () => {}, find: () => {}, busy: false })))
  assert.match(html, /<label[^>]*>Email or phone<\/label>/)
  assert.match(html, /<input[^>]*name="erasure-identifier"[^>]*autoComplete="off"|autoComplete="off"[^>]*name="erasure-identifier"/)
  assert.doesNotMatch(html, /<form[^>]*(action|method)=/, 'never a GET form')
  assert.match(html, /<button type="submit"[^>]*>Find<\/button>/)
  assert.ok(html.includes('Act only on a request from, or confirmed through, the email or phone on file. Confirm a phone request by a reply from that number or by calling it back, never by the caller ID of an incoming call.'))
})

test('every erasure is listed with its counts and follow-up, with Retry only where the follow-up failed', async () => {
  const { ErasureList } = await erasure()
  const html = plain(renderToString(createElement(ErasureList, { erasures: [
    { id: 'r1', createdAt: '2026-12-12T05:00:00.000Z', admin: 'Owner', customers: 1, enquiries: 2, orders: 4, followUpState: 'FAILED' },
    { id: 'r2', createdAt: '2026-12-11T05:00:00.000Z', admin: 'Owner', customers: 1, enquiries: 0, orders: 1, followUpState: 'DONE' },
    { id: 'r3', createdAt: '2026-12-10T05:00:00.000Z', admin: 'Owner', customers: 0, enquiries: 1, orders: 0, followUpState: 'PENDING' },
  ], busy: false, retry: () => {} })))
  for (const words of ['12 Dec 2026', 'Owner', '1 account, 2 enquiries, 4 orders', 'Follow-up still to finish', 'Follow-up done', 'Follow-up pending, retrying']) assert.ok(html.includes(words), words)
  assert.equal(html.match(/>Retry</g)?.length, 1)
  assert.match(html, />Retry<span class="sr-only"> the follow-up of the erasure on 12 Dec 2026, [^<]+<\/span><\/button>/)
})

test('erasure requests post with the admin headers and an Idempotency-Key; a refusal keeps the server’s code and text', async () => {
  const { erasureRequest } = await erasure()
  const real = globalThis.fetch
  const calls = []
  try {
    globalThis.fetch = async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify({ data: { ref: 'r1', customers: 1, enquiries: 1, orders: 1, followUp: 'done' } }), { status: 200 }) }
    const done = await erasureRequest('', { identifier: 'asha@example.test' }, 'csrf-fixture', 'key-1')
    assert.equal(done.followUp, 'done')
    assert.equal(calls[0].url, '/api/v1/admin/customer-erasures')
    assert.equal(calls[0].init.method, 'POST')
    assert.equal(calls[0].init.headers['X-CSRF-Token'], 'csrf-fixture')
    assert.equal(calls[0].init.headers['X-SKS-Auth'], '1')
    assert.equal(calls[0].init.headers['Idempotency-Key'], 'key-1')
    assert.ok(!calls[0].url.includes('asha'), 'never in the URL')
    await erasureRequest('/r1/retry', undefined, 'csrf-fixture')
    assert.equal(calls[1].url, '/api/v1/admin/customer-erasures/r1/retry')
    assert.equal(calls[1].init.body, undefined, 'retry takes no body')
    globalThis.fetch = async () => new Response(JSON.stringify({ error: { code: 'PREVIEW_CHANGED', message: 'Something changed. Find again.' } }), { status: 409 })
    const refused = await erasureRequest('', {}, 'c', 'key-1').then(() => null, error => error)
    assert.equal(refused.code, 'PREVIEW_CHANGED')
    assert.equal(refused.message, 'Something changed. Find again.')
  } finally { globalThis.fetch = real }
})

test('a refusal shows the server’s text, offers a fresh sign-in after 5 minutes, and drops a preview the refusal made stale (31679de)', async () => {
  const { refusal, fetchErasures } = await erasure()
  assert.deepEqual(refusal('REAUTH_REQUIRED', 'Sign in again.'), { text: 'Sign in again.', reauth: true, stale: false })
  for (const code of ['PREVIEW_CHANGED', 'SELECTION_INVALID', 'OPEN_ORDER', 'PAYMENT_IN_REVIEW', 'ADMIN_ACCOUNT']) assert.equal(refusal(code, 'x').stale, true, code)
  for (const code of ['RATE_LIMITED', 'ERASURE_DAILY_LIMIT', 'STARTING', 'NOT_FOUND', 'INVALID_INPUT', undefined]) assert.deepEqual(refusal(code, 'x'), { text: 'x', reauth: false, stale: false }, String(code))
  // The list read has the same sign-in guard: a 403 REAUTH_REQUIRED there also offers "Sign in again".
  const real = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ error: { code: 'REAUTH_REQUIRED', message: 'Please sign in again.' } }), { status: 403 })
    const denied = await fetchErasures().then(() => null, error => error)
    assert.deepEqual(refusal(denied.code, denied.message), { text: 'Please sign in again.', reauth: true, stale: false })
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: 'e1' }] }), { status: 200 })
    assert.deepEqual(await fetchErasures(), [{ id: 'e1' }])
  } finally { globalThis.fetch = real }
})

test('a link to an anchor on the info page survives a broken escape in the hash (#%E0%A4 does nothing, never throws)', async () => {
  const { hashAnchorId } = await infoPage()
  assert.equal(hashAnchorId('#delete-your-data'), 'delete-your-data')
  assert.equal(hashAnchorId('#delete%20data'), 'delete data')
  assert.equal(hashAnchorId('#%E0%A4'), '')
  assert.equal(hashAnchorId(''), '')
})

test('the Database page reads only a complete server answer, shows sizes in plain units and starts in a loading state', async () => {
  const { readAnswer, formatBytes, default: AdminDatabase } = await vite.ssrLoadModule('/src/pages/AdminDatabase.tsx')
  const good = { data: { version: 'PostgreSQL 16.4 on x86_64', sizeBytes: 8_400_000, tables: [{ name: 'CommerceOrder', rows: 12, sizeBytes: 16384 }], migrations: { applied: 40, unfinished: 0, newestAt: '2026-12-20T10:00:00Z' } } }
  assert.equal(readAnswer(good)?.tables[0].name, 'CommerceOrder')
  assert.equal(readAnswer({ data: { ...good.data, tables: [{ name: 'Product', rows: '3', sizeBytes: 1 }] } }), null, 'a text row count is refused')
  assert.equal(readAnswer({ data: { ...good.data, sizeBytes: -1 } }), null)
  assert.equal(readAnswer({}), null)
  assert.equal(readAnswer({ data: { ...good.data, migrations: undefined } }).migrations, null)
  assert.equal(formatBytes(512), '512 bytes')
  assert.equal(formatBytes(8_400_000), '8 MB')
  assert.equal(formatBytes(1536), '1.5 KB')
  const html = renderToString(createElement(AdminDatabase, { links: new Set(['/orders']) }))
  assert.match(html, /Look only\. Nothing can be changed here\./)
  assert.match(html, /Loading the database figures/)
  assert.doesNotMatch(html, /<table/, 'no table until the answer is there')
})
