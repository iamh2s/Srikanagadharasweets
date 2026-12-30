import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { readFile } from 'node:fs/promises'
import { createServer } from 'vite'

// Builds read VITE_* settings from the environment: a test Clarity project, a test Tag Manager container and no Firebase Analytics.
process.env.VITE_CLARITY_PROJECT_ID = 'testproject1'
process.env.VITE_GTM_ID = 'GTM-TEST123'
process.env.VITE_FIREBASE_ANALYTICS = '0'

let vite
let consent
let gtm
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
  define('window', { location: { pathname: '/', hostname: 'www.shop.example.in', reload: () => { browser.reloads++ } }, dispatchEvent: () => true })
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
  gtm = await vite.ssrLoadModule('/src/data/googleTagManager.ts')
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

// Short enough that both buttons show on a small phone; the rest stands on the cookie policy page.
test('the consent banner names each optional service and what it does, and that nothing starts without a yes', async () => {
  assert.equal(consent.analyticsNotice, 'Only if you allow it, Google Analytics (through Google Tag Manager) counts visits and Microsoft Clarity records your visit (clicks and scrolling), to improve the shop. You can change this any time in Cookie settings.')
  assert.doesNotMatch(consent.analyticsNotice, /Firebase/, 'only configured services are named')
  const { topics } = await vite.ssrLoadModule('/shared/supportTopics.ts')
  const policy = topics.cookies.entries.map(entry => entry[1]).join(' ')
  for (const words of ['keeps data linked to your browser for 2 months', 'keeps recordings for 30 days, or 9 months', 'heatmap data for 9 months', 'Cookie settings in the footer', 'withdraws consent']) assert.ok(policy.includes(words), words)
})

test('only a well-formed Tag Manager container ID is accepted', () => {
  assert.equal(gtm.validGtmId('GTM-5MGSWRJH'), 'GTM-5MGSWRJH')
  assert.equal(gtm.validGtmId(' GTM-ABCD '), 'GTM-ABCD')
  for (const bad of ['', 'G-ABC123', 'gtm-5mgswrjh', 'GTM-ABC', 'GTM-ABCDEFGHIJKLM', 'GTM-AB CD', 'GTM-AB&id=x', 'https://x/GTM-ABCD', undefined]) {
    assert.equal(gtm.validGtmId(bad), '', String(bad))
  }
  assert.equal(gtm.gtmAvailable, true, 'the test container is well formed')
})

test('Clarity and Tag Manager start only after consent, never on admin pages, and leaving either reloads without them', () => {
  const clarityScripts = () => browser.scripts.filter(script => script.src?.startsWith('https://www.clarity.ms/tag/'))
  const gtmScripts = () => browser.scripts.filter(script => script.src?.startsWith('https://www.googletagmanager.com/gtm.js'))
  const commands = () => (window.dataLayer ?? []).map(entry => Array.from(entry))
  consent.configureAnalytics('/shop-all')
  assert.equal(clarityScripts().length, 0, 'no choice yet')
  assert.equal(gtmScripts().length, 0, 'no choice yet: Tag Manager is not loaded')
  assert.equal(window.dataLayer, undefined, 'no choice yet: nothing is queued either')

  consent.saveCookieChoice('analytics')
  consent.configureAnalytics('/adminofkanagadhara')
  assert.equal(clarityScripts().length, 0, 'admin pages stay untracked')
  assert.equal(gtmScripts().length, 0, 'admin pages never load Tag Manager')
  assert.notEqual(renderAdmin(), '', 'the admin page renders while no tracker is loaded')

  // The page from a payment e-mail has the payment's id after "#": no tracker may read that address.
  consent.configureAnalytics('/received')
  assert.equal(clarityScripts().length + gtmScripts().length, 0, 'the receipt page stays untracked')

  consent.configureAnalytics('/shop-all')
  consent.configureAnalytics('/products/mysore-pak')
  assert.deepEqual(clarityScripts().map(script => script.src), ['https://www.clarity.ms/tag/testproject1'])
  assert.deepEqual(window.clarity.q.at(-1), ['consentv2', { ad_Storage: 'denied', analytics_Storage: 'granted' }])
  assert.deepEqual(gtmScripts().map(script => script.src), ['https://www.googletagmanager.com/gtm.js?id=GTM-TEST123'], 'loaded once, after consent')
  assert.equal(gtmScripts()[0].async, true)
  assert.deepEqual(commands().slice(0, 2), [
    ['consent', 'default', { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied', analytics_storage: 'denied' }],
    ['consent', 'update', { analytics_storage: 'granted' }],
  ], 'the default denies everything; the update grants analytics storage only')
  assert.deepEqual(window.dataLayer[2], { 'gtm.blocklist': ['customScripts', 'customPixels', 'nonGooglePixels', 'nonGoogleScripts', 'nonGoogleIframes', 'sandboxedScripts', 'd', 'j', 'jsm'] },
    'the blocklist comes before the container starts, so no custom or third-party tag can run')
  assert.equal(window.dataLayer[3].event, 'gtm.js', 'the container starts after the consent commands and the blocklist')

  // A client-side move into admin, such as the <Navigate> from /account for a Super Admin.
  consent.configureAnalytics('/adminofkanagadhara')
  assert.equal(renderAdmin(), '', 'App shows nothing of the admin page until the reload lands')
  assert.equal(browser.reloads, 1, 'entering admin reloads without trackers')
  assert.deepEqual(window.clarity.q.slice(-2), [['consent', false], ['stop']])
  assert.deepEqual(commands().at(-1), ['consent', 'update', { analytics_storage: 'denied' }], 'leaving denies analytics storage')

  for (const name of ['_ga', '_ga_ABC', 'theme']) document.cookie = `${name}=1; path=/`
  consent.saveCookieChoice('essential')
  consent.configureAnalytics('/shop-all')
  assert.equal(browser.reloads, 2, 'withdrawing consent reloads without trackers')
  assert.equal(gtmScripts().length, 1, 'Tag Manager was never loaded a second time')
  assert.deepEqual(commands().at(-1), ['consent', 'update', { analytics_storage: 'denied' }], 'withdrawal denies analytics storage')
  assert.equal(document.cookie, 'theme=1', 'withdrawing consent expires the Google Analytics cookies')
})

test('clearGoogleCookies expires _ga and _ga_<id> on this host and on every parent domain, and leaves other cookies alone', () => {
  for (const name of ['_ga', '_ga_ABC', '_gab', 'session', 'my_ga_pref']) document.cookie = `${name}=1; path=/`
  cookieWrites.length = 0
  consent.clearGoogleCookies()
  const expire = name => [`${name}=; Max-Age=0; path=/`, ...['www.shop.example.in', 'shop.example.in', 'example.in'].map(domain => `${name}=; Max-Age=0; path=/; domain=${domain}`)]
  assert.deepEqual(cookieWrites, [...expire('_ga'), ...expire('_ga_ABC')])
  assert.equal(document.cookie, 'theme=1; _gab=1; session=1; my_ga_pref=1')
})

test('the content security policy lets Google Analytics 4 send its data, and adds nothing else', async () => {
  const policies = [
    JSON.parse(await readFile('vercel.json', 'utf8')).routes[0].headers['Content-Security-Policy'],
    (await readFile('server/staticSite.ts', 'utf8')).match(/'Content-Security-Policy': "([^"]+)"/)[1],
  ]
  for (const policy of policies) {
    const connect = policy.match(/connect-src ([^;]+)/)[1].split(' ')
    for (const host of ['https://*.google-analytics.com', 'https://*.analytics.google.com', 'https://*.googletagmanager.com']) assert.ok(connect.includes(host), host)
    const scripts = policy.match(/script-src ([^;]+)/)[1]
    assert.ok(scripts.split(' ').includes('https://www.googletagmanager.com'))
    assert.doesNotMatch(scripts, /unsafe-inline|unsafe-eval/, 'Custom HTML tags stay blocked: scripts get no inline or eval')
  }
})

test('the privacy and cookie texts name Google Analytics without a route that may not be the one in use, and say what is deleted', async () => {
  const { topics } = await vite.ssrLoadModule('/shared/supportTopics.ts')
  const text = JSON.stringify(topics)
  assert.doesNotMatch(text, /through Firebase|Google Analytics, through/, 'Firebase may not be how Google Analytics runs')
  assert.match(text, /the cookies they set on this site are deleted/)
  assert.doesNotMatch(text, /both services then stop and their cookies are deleted|both analytics services stop and their cookies are deleted/)
})
