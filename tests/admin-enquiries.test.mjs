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
