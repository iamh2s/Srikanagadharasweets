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

test('the enquiry editor keeps +91 fixed for Indian numbers and leaves an older foreign number as stored', () => {
  const editor = phone => renderToString(createElement(admin.EnquiryEditor, {
    item: phone === undefined ? null : { ...enquiry('E1', 'admin'), phone }, csrfToken: 'token', save: () => {}, close: () => {},
  }))
  const phoneInput = html => html.match(/<input name="phone"[^>]*>/)[0]
  for (const html of [editor(undefined), editor(null)]) {
    assert.match(html, /class="ks-field-prefix">\+91</, 'a new enquiry is always +91')
    assert.doesNotMatch(phoneInput(html), /value="[^"]/)
  }
  const indian = editor('+919876543210')
  assert.match(indian, /class="ks-field-prefix">\+91</)
  assert.match(phoneInput(indian), /value="9876543210"/, 'a stored Indian number shows its 10 digits')
  assert.match(phoneInput(indian), /pattern="\[6-9\]\[0-9\]\{9\}"/)
  const foreign = editor('+6591234567')
  assert.doesNotMatch(foreign, /ks-field-prefix/)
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
