import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { createServer } from 'vite'

// Builds read VITE_* settings from the environment: a test Clarity project and no Google Analytics.
process.env.VITE_CLARITY_PROJECT_ID = 'testproject1'
process.env.VITE_FIREBASE_ANALYTICS = '0'

let vite
let consent
let App
const saved = new Map()
const browser = { scripts: [], reloads: 0 }
// A browser cookie jar: reads list name=value pairs, a write with Max-Age=0 expires the cookie.
const cookies = new Map()
const cookieWrites = []
const cookieJar = {
  get cookie() { return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ') },
  set cookie(line) {
    cookieWrites.push(line)
    const [name, value] = line.split(';')[0].split('=')
    if (/max-age=0/i.test(line)) cookies.delete(name)
    else cookies.set(name, value)
  },
}
const globals = ['window', 'document', 'localStorage'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])

before(async () => {
  const define = (name, value) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  define('localStorage', { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) })
  define('window', { location: { pathname: '/', reload: () => { browser.reloads++ } }, dispatchEvent: () => true })
  define('document', Object.defineProperties({ createElement: () => ({ dataset: {} }), head: { appendChild: script => browser.scripts.push(script) } }, Object.getOwnPropertyDescriptors(cookieJar)))
  vite = await createServer({
    configFile: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    // Load the router's ESM build, as Node does, so App and this test share one copy.
    ssr: { resolve: { externalConditions: ['node', 'module-sync'] } },
    resolve: { alias: { '@': '/src' } },
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: 'custom',
  })
  consent = await vite.ssrLoadModule('/src/data/cookiePreference.ts')
  App = (await vite.ssrLoadModule('/src/App.tsx')).default
})

const renderAdmin = () => renderToString(createElement(MemoryRouter, { initialEntries: ['/adminofkanagadhara'] }, createElement(App)))

after(async () => {
  for (const [name, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else delete globalThis[name]
  }
  await vite?.close()
})

test('the consent banner names Clarity, why it runs, how long it keeps data and how to withdraw', () => {
  assert.match(consent.analyticsNotice, /Microsoft Clarity \(session recordings and heatmaps\) to see how visitors use the shop/)
  assert.match(consent.analyticsNotice, /recordings for 30 days/)
  assert.match(consent.analyticsNotice, /withdraw at any time from Cookie settings in the footer/)
  assert.doesNotMatch(consent.analyticsNotice, /Google Analytics/, 'only configured services are named')
})

test('Clarity starts only after consent, never on admin pages, and leaving either reloads without it', () => {
  const clarityScripts = () => browser.scripts.filter(script => script.src?.startsWith('https://www.clarity.ms/tag/'))
  consent.configureAnalytics('/shop-all')
  assert.equal(clarityScripts().length, 0, 'no choice yet')

  consent.saveCookieChoice('analytics')
  consent.configureAnalytics('/adminofkanagadhara')
  assert.equal(clarityScripts().length, 0, 'admin pages stay untracked')
  assert.notEqual(renderAdmin(), '', 'the admin page renders while no tracker is loaded')

  consent.configureAnalytics('/shop-all')
  consent.configureAnalytics('/products/mysore-pak')
  assert.deepEqual(clarityScripts().map(script => script.src), ['https://www.clarity.ms/tag/testproject1'])
  assert.deepEqual(window.clarity.q.at(-1), ['consentv2', { ad_Storage: 'denied', analytics_Storage: 'granted' }])

  // A client-side move into admin, such as the <Navigate> from /account for a Super Admin.
  consent.configureAnalytics('/adminofkanagadhara')
  assert.equal(renderAdmin(), '', 'App shows nothing of the admin page until the reload lands')
  assert.equal(browser.reloads, 1, 'entering admin reloads without trackers')
  assert.deepEqual(window.clarity.q.slice(-2), [['consent', false], ['stop']])

  for (const name of ['_ga', '_ga_ABC', 'theme']) document.cookie = `${name}=1; path=/`
  consent.saveCookieChoice('essential')
  consent.configureAnalytics('/shop-all')
  assert.equal(browser.reloads, 2, 'withdrawing consent reloads without trackers')
  assert.equal(document.cookie, 'theme=1', 'withdrawing consent expires the Google Analytics cookies')
})

test('clearGoogleCookies expires _ga and _ga_<id> on this host and leaves other cookies alone', () => {
  for (const name of ['_ga', '_ga_ABC', '_gab', 'session', 'my_ga_pref']) document.cookie = `${name}=1; path=/`
  cookieWrites.length = 0
  consent.clearGoogleCookies()
  assert.deepEqual(cookieWrites, ['_ga=; Max-Age=0; path=/', '_ga_ABC=; Max-Age=0; path=/'])
  assert.equal(document.cookie, 'theme=1; _gab=1; session=1; my_ga_pref=1')
})
