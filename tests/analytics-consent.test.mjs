import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createServer } from 'vite'

// Builds read VITE_* settings from the environment: a test Clarity project and no Google Analytics.
process.env.VITE_CLARITY_PROJECT_ID = 'testproject1'
process.env.VITE_FIREBASE_ANALYTICS = '0'

let vite
let clarity
let consent
const saved = new Map()
const browser = { scripts: [], reloads: 0, mask: null }
const globals = ['window', 'document', 'localStorage'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])

before(async () => {
  const define = (name, value) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  define('localStorage', { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) })
  define('window', { location: { pathname: '/', reload: () => { browser.reloads++ } }, dispatchEvent: () => true })
  define('document', {
    createElement: () => ({ dataset: {} }),
    head: { appendChild: script => browser.scripts.push(script) },
    body: { setAttribute: (_name, value) => { browser.mask = value }, removeAttribute: () => { browser.mask = null } },
  })
  vite = await createServer({
    configFile: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: 'custom',
  })
  clarity = await vite.ssrLoadModule('/src/data/clarity.ts')
  consent = await vite.ssrLoadModule('/src/data/cookiePreference.ts')
})

after(async () => {
  for (const [name, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else delete globalThis[name]
  }
  await vite?.close()
})

test('pages with personal details, including their aliases, are recorded masked', () => {
  for (const path of ['/checkout', '/account/orders/KS-1', '/bulk-orders', '/policies/grievance', '/festival/diwali']) {
    clarity.applyClarityMasking(path)
    assert.equal(browser.mask, 'True', path)
  }
  for (const path of ['/', '/shop-all', '/products/mysore-pak']) {
    clarity.applyClarityMasking(path)
    assert.equal(browser.mask, null, path)
  }
})

test('Clarity starts only after consent, never on admin pages, and leaving either reloads without it', () => {
  const clarityScripts = () => browser.scripts.filter(script => script.src?.startsWith('https://www.clarity.ms/tag/'))
  consent.configureAnalytics('/shop-all')
  assert.equal(clarityScripts().length, 0, 'no choice yet')

  consent.saveCookieChoice('analytics')
  consent.configureAnalytics('/adminofkanagadhara')
  assert.equal(clarityScripts().length, 0, 'admin pages stay untracked')

  consent.configureAnalytics('/shop-all')
  consent.configureAnalytics('/products/mysore-pak')
  assert.deepEqual(clarityScripts().map(script => script.src), ['https://www.clarity.ms/tag/testproject1'])
  assert.deepEqual(window.clarity.q.at(-1), ['consentv2', { ad_Storage: 'denied', analytics_Storage: 'granted' }])

  consent.configureAnalytics('/adminofkanagadhara')
  assert.equal(browser.reloads, 1, 'entering admin reloads without trackers')
  assert.deepEqual(window.clarity.q.slice(-2), [['consent', false], ['stop']])

  consent.saveCookieChoice('essential')
  consent.configureAnalytics('/shop-all')
  assert.equal(browser.reloads, 2, 'withdrawing consent reloads without trackers')
})
