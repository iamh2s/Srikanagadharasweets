import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'

const artifact = path => readFile(new URL('../dist/' + path, import.meta.url), 'utf8')
const htmlFor = path => artifact(path.replace(/^\//, '') + (path === '/' ? '' : '/') + 'index.html')
// Every JSON-LD block is one @graph; node(graph, type) picks a part of it.
const graphOf = html => JSON.parse(html.match(/<script[^>]+type="application\/ld\+json"[^>]*>([^<]+)<\/script>/)?.[1] ?? '{}')['@graph'] ?? []
const node = (graph, type) => graph.find(item => item['@type'] === type)
const unescapeHtml = text => text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&')
const sitemapPaths = async () => [...(await artifact('sitemap.xml')).matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => new URL(match[1]).pathname)
// The source modules, for what only happens in the browser (live titles and offers).
async function fromSource(t, ...files) {
  const vite = await createServer({ configFile: false, esbuild: { jsx: 'automatic' }, ssr: { resolve: { externalConditions: ['node', 'module-sync'] } }, optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: false, watch: null }, appType: 'custom' })
  t.after(() => vite.close())
  return Promise.all(files.map(file => vite.ssrLoadModule(file)))
}

test('every sitemap URL has distinct, indexable HTML with its own canonical and description', async () => {
  const xml = await artifact('sitemap.xml')
  const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => new URL(match[1]))
  assert.ok(urls.some(url => url.pathname === '/'))
  assert.ok(urls.some(url => url.pathname === '/products/mysore-pak'))
  assert.equal(new Set(urls.map(url => url.href)).size, urls.length)
  const robots = await artifact('robots.txt')
  assert.ok(robots.includes('Sitemap: ' + urls[0].origin + '/sitemap.xml'))
  // Google compares this file byte by byte.
  assert.equal(await artifact('google59f36804e7d22b3d.html'), 'google-site-verification: google59f36804e7d22b3d.html')
  const titles = new Set()
  const descriptions = new Set()
  for (const url of urls) {
    const html = await htmlFor(url.pathname)
    assert.ok(html.includes(`rel="canonical" href="${url.href}"`), url.href)
    assert.ok(html.includes(`property="og:url" content="${url.href}"`), url.href)
    assert.match(html, /<h1>[^<]+<\/h1>/)
    assert.doesNotMatch(html, /name="robots" content="noindex/)
    titles.add(html.match(/<title>([^<]+)<\/title>/)[1])
    descriptions.add(html.match(/name="description" content="([^"]+)"/)[1])
  }
  assert.equal(titles.size, urls.length)
  assert.equal(descriptions.size, urls.length)
})

test('product and local business details are available before JavaScript runs', async () => {
  // Google wants a price in a product's data. Only the browser knows it (and only while online payment is open), so it adds the product.
  for (const [path, type] of [['/contact', 'OnlineStore'], ['/products/mysore-pak', 'BreadcrumbList']]) {
    const html = await htmlFor(path)
    const schema = node(graphOf(html), type)
    assert.ok(schema, path + ' ' + type)
    assert.equal(node(graphOf(html), 'Product'), undefined, path)
    const detail = type === 'OnlineStore' ? schema.address.postalCode : '250g'
    assert.ok(html.slice(html.indexOf('<body>')).includes(detail))
  }
})

// Meta (WhatsApp) and the DPDP Act need a stable link to the data deletion steps: /privacy#delete-your-data.
test('the privacy page explains data deletion under a stable anchor before JavaScript runs', async () => {
  const html = await htmlFor('/privacy')
  const section = html.slice(html.indexOf('id="delete-your-data"'))
  assert.ok(html.includes('id="delete-your-data"'), 'the anchor exists')
  for (const words of ['How to delete your data', 'saved addresses', 'WhatsApp', 'tax', '30 days']) {
    assert.ok(section.slice(0, 2000).includes(words), words)
  }
  // Erasure keeps the WhatsApp opt-in record (with no contact left) as proof of consent, so the text must not say it is deleted (D-1).
  assert.ok(section.slice(0, 2000).includes('your enquiries, and we stop all WhatsApp messages to you.'))
  assert.ok(!section.slice(0, 2000).includes('your choice to get WhatsApp messages'))
})

// The owner, 14 Dec 2026: one offer, ASSORTED SWEETS; the signature offer and the combos are gone.
test('special offers and gift boxes pages name the one assorted sweets offer before JavaScript', async () => {
  const html = await htmlFor('/special-offers')
  assert.match(html, /<title>Special Offers/)
  for (const words of ['ASSORTED SWEETS', '1 kg box of sweets of your choice for ₹750.', 'Kaju Katli and Kaju Roll are not included.',
    'call or WhatsApp us with your choice of sweets']) assert.ok(html.includes(words), words)
  const gifts = await htmlFor('/gift-boxes')
  assert.ok(gifts.includes('ASSORTED SWEETS') && gifts.includes('₹750'))
  for (const page of [html, gifts]) {
    for (const old of [/Signature Sweets/i, /signature sweets/i, /custom combo/i, /Combo and Special/, /Chandrakala/]) assert.doesNotMatch(page, old)
  }
})

// The owner, 11 Dec 2026: the shop sells only sweets, with no savouries, snacks or mixtures.
test('the store offers only sweets: no savouries page, link or wording', async () => {
  // Old /savouries links get the sweets page, and it is no longer listed.
  assert.match(await htmlFor('/savouries'), /rel="canonical" href="[^"]+\/sweets"/)
  assert.doesNotMatch(await artifact('sitemap.xml'), /savour/i)
  const words = /savour|snack|murukku|mixture|namkeen/i
  for (const path of ['/', '/sweets', '/shop-all', '/savouries']) assert.doesNotMatch(await htmlFor(path), words, path)
  // The page copy built into the app (the hero, footer, search, bar defaults and landing line), and the public README.
  const found = spawnSync('git', ['grep', '-nIiE', words.source, '--', 'src', 'shared', 'index.html', 'scripts', 'README.md'],
    { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' })
  // git grep exits 0 when it finds the two mappings below, so any other status means the scan did not run.
  assert.equal(found.status, 0, found.stderr)
  // Only the two old-URL mappings to /sweets may still name it.
  const left = found.stdout.split('\n').filter(line => line && !/['"]\/?savouries['"][:,] ['"]\/?sweets['"]/.test(line))
  assert.deepEqual(left, [], 'no source mentions them')
})

test('aliases point to their preferred URL and private pages stay outside the sitemap', async () => {
  assert.match(await htmlFor('/about'), /rel="canonical" href="[^"]+\/our-story"/)
  // About is its own page again, with its own title, apart from the contact and help page.
  assert.match(await htmlFor('/our-story'), /<title>Our Story[^<]*<\/title>/)
  assert.doesNotMatch(await htmlFor('/contact'), /<title>Our Story/)
  for (const file of ['private.html', '404.html']) {
    assert.match(await artifact(file), /name="robots" content="noindex/)
    // No canonical address means no tag, not an empty one.
    assert.doesNotMatch(await artifact(file), /rel="canonical"/, file)
  }
  assert.doesNotMatch(await artifact('sitemap.xml'), /\/(?:account|checkout|admin|about|search|cart)(?:\/|<)/)
})

test('the API serves the built shop with the routes and headers of vercel.json', async t => {
  const { createApp } = await import('../server/dist/server/app.js')
  const serve = async dist => {
    const saved = { STOREFRONT_DIST: process.env.STOREFRONT_DIST, NODE_ENV: process.env.NODE_ENV }
    // The app reads STOREFRONT_DIST when it is created; production mode turns on HSTS.
    Object.assign(process.env, { STOREFRONT_DIST: dist, NODE_ENV: 'production' })
    let server
    try {
      server = createApp().listen(0, '127.0.0.1')
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
    await new Promise(resolve => server.once('listening', resolve))
    t.after(() => server.close())
    return path => fetch(`http://127.0.0.1:${server.address().port}${path}`, { redirect: 'manual' })
  }
  const get = await serve('dist')
  const asset = (await artifact('index.html')).match(/src="(\/assets\/[^"]+\.js)"/)[1]

  await t.test('each path answers with the same file and status as on Vercel', async () => {
    for (const [path, status, file] of [
      ['/', 200, 'index.html'],
      ['/shop-all', 200, 'shop-all/index.html'],
      ['/shop-all/', 200, 'shop-all/index.html'],
      ['/products/mysore-pak', 200, 'products/mysore-pak/index.html'],
      ['/products/no-such-sweet', 200, 'private.html'],
      ['/sweets/ghee-sweets/mysore-pak', 200, 'private.html'],
      ['/account/orders/KS-1', 200, 'private.html'],
      ['/cart/', 200, 'private.html'],
      ['/adminofkanagadhara/users', 200, 'private.html'],
      ['/festival/diwali', 200, 'festival-preorders/index.html'],
      ['/sitemap.xml', 200, 'sitemap.xml'],
      ['/robots.txt', 200, 'robots.txt'],
      ['/llms.txt', 200, 'llms.txt'],
      ['/google59f36804e7d22b3d.html', 200, 'google59f36804e7d22b3d.html'],
      [asset, 200, asset.slice(1)],
      ['/no-such-page', 404, '404.html'],
      ['/assets/missing.js', 404, '404.html'],
    ]) {
      const response = await get(path)
      assert.equal(response.status, status, path)
      assert.equal(await response.text(), await artifact(file), path)
    }
    const api = await get('/api/v1/no-such-route')
    assert.equal(api.status, 404)
    assert.match(api.headers.get('content-type'), /^application\/json/)
  })

  await t.test('shop responses carry the vercel.json headers and HSTS, API responses keep their own', async () => {
    const vercel = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'))
    const page = await get('/shop-all')
    for (const [name, value] of Object.entries(vercel.routes[0].headers)) assert.equal(page.headers.get(name), value, name)
    assert.match(page.headers.get('strict-transport-security'), /^max-age=\d+/)
    assert.equal(page.headers.get('x-robots-tag'), null)
    for (const query of ['q=laddu', 'sort=price', 'wishlist=1']) {
      assert.equal((await get('/shop-all?' + query)).headers.get('x-robots-tag'), 'noindex, follow', query)
    }
    for (const [path, cache] of [['/', 'no-cache'], ['/sitemap.xml', 'no-cache'], ['/robots.txt', 'no-cache'],
      ['/no-such-page', 'no-cache'], ['/assets/missing.js', 'no-cache'], [asset, 'public, max-age=31536000, immutable']]) {
      assert.equal((await get(path)).headers.get('cache-control'), cache, path)
    }
    const api = await get('/api/v1/categories')
    assert.equal(api.status, 200)
    assert.equal(api.headers.get('cross-origin-opener-policy'), 'same-origin')
    assert.equal(api.headers.get('x-frame-options'), 'SAMEORIGIN')
    assert.notEqual(api.headers.get('content-security-policy'), vercel.routes[0].headers['Content-Security-Policy'])
  })

  await t.test('a deploy folder below a dot directory serves the same routes', async st => {
    // send() refuses a dot segment anywhere in an absolute path, such as /srv/.builds/shop (SH-1).
    const parent = await mkdtemp(join(tmpdir(), 'sks-shop-'))
    st.after(() => rm(parent, { recursive: true, force: true }))
    const root = join(parent, '.builds', 'shop')
    for (const file of ['index.html', 'private.html', '404.html', 'festival-preorders/index.html', 'shop-all/index.html']) {
      await mkdir(dirname(join(root, file)), { recursive: true })
      await copyFile(join('dist', file), join(root, file))
    }
    const getFromDotFolder = await serve(root)
    for (const [path, status, file] of [
      ['/', 200, 'index.html'],
      ['/shop-all', 200, 'shop-all/index.html'],
      ['/cart', 200, 'private.html'],
      ['/adminofkanagadhara', 200, 'private.html'],
      ['/festival/diwali', 200, 'festival-preorders/index.html'],
      ['/no-such-page', 404, '404.html'],
    ]) {
      const response = await getFromDotFolder(path)
      assert.equal(response.status, status, path)
      assert.equal(await response.text(), await artifact(file), path)
    }
  })
})

// Many AI readers drop <noscript>, so public pages carry their text in #root. It never shows while the script runs:
// the class hides it (no flash, no jump, not read aloud), and React replaces it on its first render.
test('public pages carry their text in the root, private and 404 pages keep it in noscript', async () => {
  for (const file of ['index.html', 'private.html', '404.html', 'shop-all/index.html', 'faq/index.html', 'products/mysore-pak/index.html']) {
    const html = await artifact(file)
    const body = html.slice(html.indexOf('<body>'))
    assert.match(body, /id="store-startup" class="tl tl--waiting"/, file)
    assert.match(html, /<style>\s*\.seo-text\s*\{\s*display:\s*none;?\s*\}\s*<\/style>\s*<noscript>\s*<style>[\s\S]*?#store-startup\s*\{\s*display:\s*none[\s\S]*?\.seo-text\s*\{\s*display:\s*block/, file)
    if (['private.html', '404.html'].includes(file)) {
      assert.match(body, /<div id="root"><\/div>/, file)
      assert.match(body, /<noscript>\s*<main><h1>[^<]+<\/h1>[\s\S]*?<\/noscript>/, file)
    } else {
      assert.match(body, /<div id="root"><div class="seo-text"><main><h1>[^<]+<\/h1>[\s\S]*?<\/nav><\/div><\/div>/, file)
      assert.doesNotMatch(body, /<noscript>/, file)
    }
  }
})

test('the home and contact pages describe the online shop, with nothing invented', async () => {
  for (const path of ['/', '/contact']) {
    const store = node(graphOf(await htmlFor(path)), 'OnlineStore')
    assert.equal(store.name, 'Sri Kanagadhara Sweets', path)
    assert.equal(store.alternateName, 'Kanagadhara Sweets')
    assert.equal(store.email, 'srikanagadharasweets@gmail.com')
    assert.equal(store.telephone, '+917603945699')
    assert.equal(store.address.postalCode, '635802')
    assert.deepEqual(store.areaServed.map(area => [area['@type'], area.name]), [['State', 'Tamil Nadu'], ['Country', 'India']])
    assert.match(store.logo, /^https:\/\/.+sri-kanagadhara-logo/)
    // Nobody can visit it (owner, 30 Dec 2026).
    assert.doesNotMatch(JSON.stringify(store), /map|openingHours/i, path)
    assert.equal(store.parentOrganization.name, 'SHAKSHA GROUP LLP')
  }
  const site = node(graphOf(await htmlFor('/')), 'WebSite')
  assert.equal(site.name, 'Sri Kanagadhara Sweets')
  assert.equal(site.alternateName, 'Kanagadhara Sweets')
  // Nothing we do not have, and no price in a static file: the admin can change prices.
  for (const path of await sitemapPaths()) {
    assert.doesNotMatch(JSON.stringify(graphOf(await htmlFor(path))), /aggregateRating|"review|"geo"|foundingDate|"offers"/, path)
  }
})

test('product, category and information pages carry breadcrumbs, and lists name their sweets', async () => {
  for (const [path, names] of [
    ['/products/mysore-pak', ['Home', 'Shop the Sweets Collection', 'Mysore Pak']],
    ['/sweets/milk-sweets', ['Home', 'Shop the Sweets Collection', 'Milk Sweets']],
    ['/shipping', ['Home', 'Shipping and Delivery']],
    ['/gift-boxes', ['Home', 'Sweet Gift Boxes']],
  ]) {
    const html = await htmlFor(path)
    const trail = node(graphOf(html), 'BreadcrumbList').itemListElement
    assert.deepEqual(trail.map(item => item.name), names, path)
    assert.deepEqual(trail.map(item => item.position), names.map((_, i) => i + 1))
    assert.ok(html.includes('rel="canonical" href="' + trail.at(-1).item + '"'), path)
    assert.equal(new URL(trail[0].item).pathname, '/')
  }
  const all = node(graphOf(await htmlFor('/shop-all')), 'ItemList').itemListElement
  const products = (await sitemapPaths()).filter(path => path.startsWith('/products/'))
  assert.deepEqual(all.map(item => new URL(item.url).pathname).sort(), products.sort())
  assert.deepEqual(node(graphOf(await htmlFor('/sweets/milk-sweets')), 'ItemList').itemListElement.map(item => item.name), ['Khoya Samosa', 'Milk Cake', 'Kalakand'])
})

test('the FAQ answers the questions people ask, and its data matches the visible words', async () => {
  const html = await htmlFor('/faq')
  const visible = [...html.matchAll(/<section[^>]*><h2>([^<]+)<\/h2><p>([^<]+)<\/p><\/section>/g)].map(match => [unescapeHtml(match[1]), unescapeHtml(match[2])])
  const faq = node(graphOf(html), 'FAQPage').mainEntity
  assert.deepEqual(faq.map(item => [item.name, item.acceptedAnswer.text]), visible)
  assert.equal(visible[0][0], 'Do you deliver all over Tamil Nadu and India?')
  assert.ok((await htmlFor('/shipping')).includes('We deliver all over Tamil Nadu and the rest of India.'))
  const answer = question => visible.find(([asked]) => asked === question)?.[1] ?? ''
  for (const [question, words] of [
    ['Do you have a shop I can visit?', ['No. We sell online only', 'by courier from Ambur', '7603-945699']],
    ['How do I order?', ['pay online', '7603-945699', 'Contact page', 'When online payment is closed, order by phone on 7603-945699.']],
    ['Do you deliver all over Tamil Nadu and India?', ['every district', 'all over India', 'by email', 'not in the price']],
    ['Which sweets do you sell?', ['Mysore Pak', 'Kaju Katli', 'Kalakand', 'Sonpapdi', 'Dry Fruit Halwa']],
    ['Which sweets are made only with ghee?', ['Ghee Mysore Pak and Special Laddoo.', 'oil and a little ghee']],
    ['Do you take orders for weddings and offices?', ['Yes', 'Bulk enquiries']],
    ['What is the 1 kg assorted box?', ['₹750', 'Kaju Katli and Kaju Roll are not included']],
    ['Can I cancel my order?', ['until we send it', '20%', '80%']],
    ['Do prices include GST?', ['Yes', 'GST']],
  ]) for (const word of words) assert.ok(answer(question).includes(word), question + ' → ' + word)
})

test('Our Story says what the shop sells without JavaScript, and the FAQ has the three sweet questions', async () => {
  for (const path of ['/our-story', '/about']) assert.match(await htmlFor(path),
    /<\/h1><p>[^<]+<\/p><h2>The sweets of Ambur, sent to your home<\/h2><p>Every celebration in Tamil Nadu begins with something sweet\.[^<]+a unit of SHAKSHA GROUP LLP\.<\/p><\/main>/, path)
  const asked = node(graphOf(await htmlFor('/faq')), 'FAQPage').mainEntity.map(item => item.name)
  assert.deepEqual(asked.slice(-3), ['What is the difference between Mysore Pak and Ghee Mysore Pak?',
    'What is the difference between Chandrakala and Suryakala?', 'Which sweets have khoya inside?'])
})

test('the wedding, festival and sweet pages carry the words people search for', async () => {
  for (const [path, heading, words, old] of [
    ['/bulk-enquiry', 'Wedding and Bulk Sweets in Tamil Nadu', 'Your order is booked only after we confirm it.', 'Planning gifts for a wedding, celebration'],
    ['/festival-preorders', 'Festival Sweets for Pongal and Diwali', 'Need sweets for Pongal, Tamil New Year or Diwali?', 'awaiting confirmation'],
  ]) {
    const html = await htmlFor(path)
    assert.ok(html.includes(`<title>${heading} | Sri Kanagadhara Sweets</title>`), path)
    assert.ok(html.includes(`<h1>${heading}</h1>`), path)
    assert.ok(html.includes(words), path)
    assert.ok(!html.includes(old), path)
  }
  for (const [slug, line] of [['baatusha', 'Also called Badusha.'], ['laddu', 'Also spelled Laddoo or Ladoo. Made with oil and a little ghee. Want it made only with ghee? See our <a href="/products/special-laddoo">Special Laddoo</a>, which also has a little cashew.'], ['sonpapdi', 'Also called Soan Papdi.'],
    ['ghee-mysore-pak', 'Made only with ghee. We do not add oil or vanaspati.'], ['special-laddoo', 'Made only with ghee. We do not add oil or vanaspati.'],
    ['mysore-pak', 'Made with oil and a little ghee. Want it made only with ghee? See our <a href="/products/ghee-mysore-pak">Ghee Mysore Pak</a>.']]) {
    const html = await htmlFor('/products/' + slug)
    assert.ok(html.includes(`<p>${line}</p>`), slug)
    assert.ok(!html.match(/name="description" content="([^"]+)"/)[1].includes(line.slice(0, 12)), slug + ': the meta description stays short')
  }
  assert.doesNotMatch(await htmlFor('/products/kalakand'), /Also (called|spelled)|Made (only )?with/)
  assert.ok((await htmlFor('/products/kaju-katli')).includes('<h2>Ingredients and allergens</h2><p>Ingredients: cashew, sugar, sunflower oil, a little ghee, silver leaf.</p><p>Contains: nuts, milk.</p>'))
})

test('the answers about ghee, nuts and Pongal agree with the ingredient list and the catalogue', async t => {
  const [{ ingredientLines }, { catalogProducts }, { catalogSlug }] = await fromSource(t, '/shared/sweetIngredients.ts', '/shared/catalog.ts', '/shared/catalogSlug.ts')
  const sweets = matches => catalogProducts.filter(product => matches(ingredientLines(catalogSlug(product.name)))).map(product => product.name).sort()
  const answers = async path => Object.fromEntries([...(await htmlFor(path)).matchAll(/<section[^>]*><h2>([^<]+)<\/h2><p>([^<]+)<\/p><\/section>/g)].map(match => [match[1], match[2]]))
  const named = text => text.split('.')[0].split(/, | and /).sort()
  // For people with an allergy: every sweet whose list says nuts, and no other.
  const faq = await answers('/faq')
  assert.deepEqual(named(faq['Which sweets have nuts?']), sweets(([, contains]) => /nuts/.test(contains)))
  assert.match(faq['Which sweets have nuts?'], /any sweet may have small traces of nuts\. If you have a nut allergy, please call us before you order\.$/)
  assert.deepEqual(named(faq['Which sweets are made only with ghee?']), sweets(([ingredients]) => !/oil/.test(ingredients)))
  for (const [slug, line] of [['ghee-sweets', 'Two of our sweets are made only with ghee, with no oil: Ghee Mysore Pak and <a href="/products/special-laddoo">Special Laddoo</a>.'],
    ['dry-fruit-sweets', 'Kaju Katli and Kaju Roll are made with cashew. Dry Fruit Halwa has cashew, almond and pista.'],
    ['milk-sweets', 'Milk Cake and Kalakand are made with milk. Khoya Samosa has a khoya and cashew filling.']]) {
    assert.ok((await htmlFor('/sweets/' + slug)).includes(`<p>${line}</p><h2>Products</h2>`), slug)
  }
  assert.doesNotMatch(await htmlFor('/sweets/traditional-sweets'), /made (only )?with/)
  const pongal = await answers('/festival-preorders')
  // The date is only there until it is over; the server and the page drop it too (server/liveSeo.test.mjs, storefront-a11y.test.mjs).
  assert.equal(pongal['What is the last date to order for Pongal?'], Date.now() < Date.parse('2027-01-11T00:00:00+05:30')
    ? 'Sunday, 10 January 2027. Call 7603-945699 to order. We confirm the price and availability first.' : undefined)
  assert.equal(pongal['Which sweets can I order for Pongal?'],
    'Choose from our 16 sweets, including Ghee Mysore Pak, Special Laddoo, Kaju Katli and Halwa. Packs are 250 g, 500 g and 1 kg.')
  assert.equal(catalogProducts.length, 16)
})

test('titles name Tamil Nadu and stay short, the same when the page is live', async t => {
  const paths = (await sitemapPaths()).filter(path => /^\/(products|sweets)(\/|$)|^\/gift-boxes$/.test(path))
  assert.ok(paths.length > 15)
  for (const path of paths) {
    const title = unescapeHtml((await htmlFor(path)).match(/<title>([^<]+)<\/title>/)[1])
    assert.match(title, / Online in Tamil Nadu \| Sri Kanagadhara Sweets$/, path)
    assert.ok(title.length <= 65, title + ' is ' + title.length)
    if (!path.startsWith('/products/')) continue
    const description = unescapeHtml((await htmlFor(path)).match(/name="description" content="([^"]+)"/)[1])
    assert.ok(description.length <= 160, path + ' has ' + description.length)
  }
  assert.match(await htmlFor('/'), /<title>Traditional Tamil Nadu Sweets Online \| Sri Kanagadhara Sweets<\/title>/)
  assert.match(await htmlFor('/contact'), /<title>Contact Us \| Sri Kanagadhara Sweets<\/title>/)
  const [{ livePage }, { catalogProducts }] = await fromSource(t, '/src/usePageMetadata.ts', '/shared/catalog.ts')
  const product = { id: 1, name: 'Mysore Pak', description: 'Fixture.', category: 'Traditional Sweets', image: '/products/mysore-pak.webp', prices: { '250g': 160 } }
  assert.equal(livePage('/products/mysore-pak', '', product).title, 'Mysore Pak Online in Tamil Nadu | Sri Kanagadhara Sweets')
  // A long name drops "Online" rather than be cut off in the results.
  assert.equal(livePage('/products/x', '', { ...product, name: 'Premium Dry Fruit Halwa' }).title, 'Premium Dry Fruit Halwa in Tamil Nadu | Sri Kanagadhara Sweets')
  // The live page describes itself with the static page's words.
  assert.ok((await htmlFor('/products/mysore-pak')).includes(livePage('/products/mysore-pak', '', { ...product, description: catalogProducts.find(item => item.name === 'Mysore Pak').description }).description))
  const category = { name: 'Milk Sweets', slug: 'milk-sweets', route: 'sweets', image: '/brand/hero-slide-5.webp' }
  assert.equal(livePage('/sweets/milk-sweets', '', undefined, category).title, 'Milk Sweets Online in Tamil Nadu | Sri Kanagadhara Sweets')
})

test('a live product offers its pack prices, with the availability the shop really has', async t => {
  const [{ liveOffers, livePage }, { getHeadFields, defaultSiteOrigin }] = await fromSource(t, '/src/usePageMetadata.ts', '/shared/seoHead.ts')
  assert.equal(defaultSiteOrigin, 'https://srikanagadharasweets.shakshagroupllp.in')
  const product = { id: 1, name: 'Mysore Pak', description: 'Fixture.', category: 'Traditional Sweets', image: '/products/mysore-pak.webp',
    prices: { '250g': 170, '500g': 320, '1kg': 640 }, soldOut: ['1kg'] }
  assert.deepEqual(liveOffers(product).map(offer => [offer.weight, offer.price, offer.availability]),
    [['250g', 170, 'InStock'], ['500g', 320, 'InStock'], ['1kg', 640, 'OutOfStock']])
  // While online payment is closed nobody can buy one: the page then gets no offer.
  assert.match(await readFile(new URL('../src/usePageMetadata.ts', import.meta.url), 'utf8'), /if \(isOpen && !controller\.signal\.aborted\) applyHead\(page, liveCatalogPage, liveOffers\(product\)\)/)
  assert.ok(liveOffers({ ...product, inStock: false }).every(offer => offer.availability === 'OutOfStock'))
  const page = livePage('/products/mysore-pak', '', product)
  const schema = getHeadFields(page, 'https://shop.example', true, liveOffers(product)).schema['@graph']
  assert.deepEqual(node(schema, 'Product').offers[0], { '@type': 'Offer', name: '250g', price: 170, priceCurrency: 'INR',
    availability: 'https://schema.org/InStock', url: 'https://shop.example/products/mysore-pak',
    seller: { '@type': 'OnlineStore', '@id': 'https://shop.example/#store', name: 'Sri Kanagadhara Sweets' } })
  assert.equal(node(getHeadFields(page, 'https://shop.example', true).schema['@graph'], 'Product'), undefined, 'nothing to buy, no product')
})

test('the home, product and category descriptions say where the sweets are sent from', async () => {
  const categories = ['/sweets', '/gift-boxes']
  assert.doesNotMatch(await artifact('llms.txt'), /made in our/i)
  for (const path of await sitemapPaths()) {
    // Nothing says where the sweets are made until the owner does.
    assert.doesNotMatch(await htmlFor(path), /made in our/i, path)
    if (path !== '/' && !/^\/(products|sweets)\//.test(path) && !categories.includes(path)) continue
    const description = unescapeHtml((await htmlFor(path)).match(/<meta name="description" content="([^"]+)"/)[1])
    assert.match(description, /from Ambur by courier all over Tamil Nadu and India/, path)
  }
})

// IndexNow: Bing (and through it ChatGPT search and Copilot) reads this file before it takes our page list.
test('the IndexNow file is built next to robots.txt, with no line break', async () => {
  assert.equal(await artifact('7c1e94b2d5f84a63a0b9e27d416fc358.txt'), '7c1e94b2d5f84a63a0b9e27d416fc358')
})

test('the sitemap lists product and category pictures, with no made-up dates', async () => {
  const xml = await artifact('sitemap.xml')
  assert.ok(xml.includes('xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"'))
  assert.doesNotMatch(xml, /lastmod/)
  const entry = path => [...xml.matchAll(/<url>[\s\S]*?<\/url>/g)].map(match => match[0]).find(url => url.includes(path + '</loc>'))
  for (const [path, picture] of [['/products/mysore-pak', 'mysore-pak'], ['/sweets/milk-sweets', 'hero-slide-5'], ['/gift-boxes', 'sweetbox']]) {
    assert.match(entry(path), new RegExp('<image:image><image:loc>https://[^<]*' + picture + '[^<]*</image:loc></image:image>'), path)
  }
  // No photograph has been supplied for Milk Cake, so none is claimed.
  assert.doesNotMatch(entry('/products/milk-cake'), /image:image/)
})

test('llms.txt says who and where the shop is, how to order, and lists its pages and sweets', async () => {
  const text = await artifact('llms.txt')
  assert.match(text, /^# Sri Kanagadhara Sweets\n/)
  assert.match(text, /\nDo you have a shop I can visit\? No\. We sell online only/)
  for (const words of ['Kanagadhara Sweets', 'No. 3, Gandhi Road, Krishnapuram', '7603-945699', 'srikanagadharasweets@gmail.com',
    'How to order', 'all over India', 'by email', 'Prices can change', 'any sweet may have small traces of nuts, milk and wheat']) assert.ok(text.includes(words), words)
  // CI builds with its own address, so the links are checked against the one the build used.
  const origin = new URL((await artifact('sitemap.xml')).match(/<loc>([^<]+)<\/loc>/)[1]).origin
  for (const path of await sitemapPaths()) assert.ok(text.includes('](' + origin + path + ')'), path)
  assert.match(text, /\[Mysore Pak\]\([^)]+\/products\/mysore-pak\): 250g, 500g, 1kg\. Ingredients: gram flour, sugar, sunflower oil, a little ghee\. Contains: milk\.\r?\n/)
  assert.equal(text.match(/\. Ingredients: [^.]+\. Contains: [^.]+\.$/gm).length, (await sitemapPaths()).filter(path => path.startsWith('/products/')).length)
  // Only the box offer has a fixed price; product prices are on the pages, where the shop's own figures show.
  assert.doesNotMatch(text.slice(text.indexOf('## Sweets')), /₹/)
})

test('the startup loader names the page while the script loads', async () => {
  for (const [file, line] of [['index.html', 'Welcome to Kanagadhara Sweets'], ['our-story/index.html', 'Some recipes carry memories.'],
    ['about/index.html', 'Some recipes carry memories.'], ['shipping/index.html', 'We are here to help.'], ['shop-all/index.html', 'Fresh sweets for every celebration']]) {
    const html = await artifact(file)
    assert.match(html, new RegExp('<p class="tl__message">' + line.replace('.', '\.') + '</p>'), file)
  }
})

test('brand images load resized and compressed, while the og:image stays an absolute URL', async () => {
  const html = await artifact('index.html')
  const resized = width => 'https://res\\.cloudinary\\.com/[^/"]+/image/upload/c_limit,w_' + width + '/q_auto/f_auto/v\\d+/[^" ]*sri-kanagadhara-logo[^" ]*'
  assert.match(html, new RegExp('<link rel="icon" type="image/webp" href="' + resized(96)))
  // Phones take the 360 px copy of the logo; wide screens the 600 px one.
  assert.match(html, new RegExp('<img src="' + resized(600) + '" srcset="' + resized(360) + ' 360w, ' + resized(600) + ' 600w" sizes="[^"]+" alt="" width="120"'))
  assert.doesNotMatch(html, /\?w=\d/, 'every ?w= path was rewritten')
  assert.match(html, /<meta property="og:image" content="https:\/\/[^"]+"/)
})

test('production builds stop unless VITE_SITE_URL is the shop https origin', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const outDir = await mkdtemp(join(tmpdir(), 'sks-site-url-'))
  try {
    // An empty value overrides any local .env file, so it behaves as unset.
    for (const site of ['', 'http://srikanagadharasweets.shakshagroupllp.in', 'srikanagadharasweets.shakshagroupllp.in']) {
      const build = spawnSync(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', outDir, '--emptyOutDir'], {
        cwd: root, encoding: 'utf8', env: { ...process.env, VITE_SITE_URL: site },
      })
      assert.notEqual(build.status, 0, `build with VITE_SITE_URL="${site}" should fail`)
      assert.match(build.stdout + build.stderr, /VITE_SITE_URL.*https origin/, `build with VITE_SITE_URL="${site}" should explain the fix`)
    }
  } finally {
    await rm(outDir, { recursive: true, force: true })
  }
})

test('the page description and the footer use the full name, Sri Kanagadhara Sweets', async () => {
  const index = await readFile(new URL('../index.html', import.meta.url), 'utf8')
  const footer = await readFile(new URL('../src/components/SiteFooter.tsx', import.meta.url), 'utf8')
  assert.match(index, /content="Discover traditional Indian sweets from Sri Kanagadhara Sweets\. Made for sharing, celebrations, and little everyday joys\."/)
  assert.match(footer, /Sri Kanagadhara Sweets\. Made with a little sweetness\./)
  for (const [name, text] of [['index.html', index], ['SiteFooter.tsx', footer]]) {
    assert.doesNotMatch(text.replaceAll('Sri Kanagadhara Sweets', ''), /Kanagadhara Sweets/, name + ' has a short name left')
  }
})

// The shop's own Gmail is the only address the site shows. Another Gmail would be a stranger's or a placeholder, so this lists
// what may appear (the shop's and a form placeholder) and nothing else; it never names an address that must stay out.
test('the shop Gmail is the only real gmail.com address in the source, the entry page and the built site', async () => {
  const { readdir, stat } = await import('node:fs/promises')
  const shop = (await readFile(new URL('../shared/storeLocation.ts', import.meta.url), 'utf8')).match(/storeEmail = '([^']+)'/)?.[1]
  assert.match(shop ?? '', /^[\w.+-]+@gmail\.com$/)
  const allowed = new Set([shop, 'name@gmail.com'])
  const found = new Map()
  async function scan(path) {
    const url = new URL('../' + path, import.meta.url)
    let info
    try { info = await stat(url) } catch { return 0 }
    if (info.isDirectory()) {
      let count = 0
      for (const name of await readdir(url)) count += await scan(path.replace(/\/$/, '') + '/' + name)
      return count
    }
    if (!/\.(html|js|mjs|css|json|txt|xml|ts|tsx|webmanifest|svg)$/i.test(path)) return 0
    for (const address of (await readFile(url, 'utf8')).match(/[A-Za-z0-9._%+-]+@gmail\.com/gi) ?? []) found.set(address.toLowerCase(), path)
    return 1
  }
  const scanned = (await Promise.all(['src', 'shared', 'public', 'index.html', 'dist'].map(scan))).reduce((sum, count) => sum + count, 0)
  assert.ok(scanned > 50, 'the source and the built site were read (' + scanned + ' files)')
  assert.ok(found.has(shop), 'the shop address is on the site')
  const others = [...found].filter(([address]) => !allowed.has(address)).map(([, path]) => path)
  assert.deepEqual(others, [], 'another gmail.com address appears in these files')
})

// server/liveSeo.ts fills in the built private.html, so this must run against the real build.
test('the page of a sweet added after the build is the page the build would have made, without prices', async t => {
  const { createApp } = await import('../server/dist/server/app.js')
  const sweet = { slug: 'new-pak', name: 'New Pak', description: 'A traditional South Indian sweet with a rich, melt-in-your-mouth texture.',
    category: 'Traditional Sweets', categorySlug: 'traditional-sweets', image: '/products/mysore-pak.webp', variants: [] }
  const catalog = {
    categories: async () => [{ name: 'Traditional Sweets', slug: 'traditional-sweets', route: 'sweets/traditional-sweets', image: '/products/laddu.webp' }],
    page: async () => ({ data: [sweet], nextCursor: null }),
  }
  const saved = process.env.STOREFRONT_DIST
  process.env.STOREFRONT_DIST = 'dist'
  const server = createApp(undefined, undefined, undefined, undefined, undefined, undefined, catalog).listen(0, '127.0.0.1')
  if (saved === undefined) delete process.env.STOREFRONT_DIST
  else process.env.STOREFRONT_DIST = saved
  await new Promise(resolve => server.once('listening', resolve))
  t.after(() => server.close())
  const get = path => fetch(`http://127.0.0.1:${server.address().port}${path}`)

  const live = await (await get('/products/new-pak')).text()
  const built = (await htmlFor('/products/mysore-pak')).replaceAll('Mysore Pak', 'New Pak').replaceAll('/products/mysore-pak"', '/products/new-pak"')
  // A new sweet has no line of its own, no prices and no ingredient list in the server's HTML.
  assert.match(built, /<p>Made with oil[\s\S]*<h2>Pack sizes[\s\S]*<h2>Ingredients/)
  assert.equal(live, built.replace(/<p>Made with oil[\s\S]*?(?=<\/main>)/, ''))
  assert.equal((await get('/products/mysore-pak')).status, 404)
  assert.equal((await get('/sweets/traditional-sweets')).status, 200)
  const paths = [...(await (await get('/sitemap.xml')).text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => new URL(match[1]).pathname)
  assert.deepEqual(paths, [...(await sitemapPaths()).filter(path => !/^\/(?:products|sweets)\/./.test(path) || path === '/sweets/traditional-sweets'), '/products/new-pak'])
})

const deliveryPath = '/tamil-nadu-sweets-delivery'
const cities = ['Chennai', 'Coimbatore', 'Madurai', 'Tiruchirappalli', 'Salem', 'Tiruppur', 'Erode', 'Vellore', 'Tirunelveli', 'Thoothukudi', 'Thanjavur', 'Hosur']

test('one landing page tells all of Tamil Nadu how to get the sweets', async () => {
  const html = await htmlFor(deliveryPath)
  assert.match(html, /<h1>Sweets Delivered All Over Tamil Nadu and India<\/h1>/)
  assert.match(html, /<title>Sweets Delivery in Tamil Nadu and India \| Sri Kanagadhara Sweets<\/title>/)
  const paths = await sitemapPaths()
  assert.ok(paths.includes(deliveryPath))
  for (const words of [...cities, '7603-945699', 'Razorpay', 'When online payment is closed', 'PIN code']) assert.ok(html.includes(words), words)
  // The owner's wish: no Tamil and no amounts on this page.
  assert.doesNotMatch(html.slice(html.indexOf('<div id="root">')), /lang="ta"|[\u0B80-\u0BFF]|₹/)
  // The owner wants one button here, not the products.
  assert.match(html, /<a href="\/shop-all">Shop more sweets<\/a>/)
  assert.doesNotMatch(html, /What we send/)
  const order = ['<h1>', 'Shop more sweets', 'How to order and pay', '<h2>Delivery</h2>', 'Do you send sweets all over India?</h2>']
  const found = order.map(words => html.indexOf(words, html.indexOf('<div id="root">')))
  assert.deepEqual([...found].sort((a, b) => a - b), found, 'the shop button comes before how to order')
  const questions = [...html.matchAll(/<section><h2>([^<]+\?)<\/h2><p>([^<]+)<\/p><\/section>/g)].map(match => [unescapeHtml(match[1]), unescapeHtml(match[2])])
  assert.ok(questions.length >= 4 && questions.length <= 5, questions.length + ' questions')
  assert.deepEqual(node(graphOf(html), 'FAQPage').mainEntity.map(item => [item.name, item.acceptedAnswer.text]), questions)
  assert.deepEqual(node(graphOf(html), 'BreadcrumbList').itemListElement.map(item => item.name), ['Home', 'Sweets Delivered All Over Tamil Nadu and India'])
  for (const from of ['/', '/shipping']) assert.ok((await htmlFor(from)).includes('href="' + deliveryPath + '"'), from)
  // One page only: a copy for each city would be a doorway page, which search engines treat as spam.
  assert.deepEqual(paths.filter(path => cities.some(city => path.includes(city.toLowerCase()))), [])
})

test('the live delivery page has one shop button and no products, and the footer and shipping page link to it', async t => {
  // The shop's contact details read window when they load.
  globalThis.window = { location: { hostname: 'shop.test' } }
  const [{ DeliveryPage }, { SiteFooter }, { InfoPage }] = await fromSource(t, '/src/pages/DeliveryPage.tsx', '/src/components/SiteFooter.tsx', '/src/pages/InfoPage.tsx')
    .finally(() => { delete globalThis.window })
  const render = element => renderToString(createElement(MemoryRouter, null, element))
  const page = render(createElement(DeliveryPage)).replaceAll('<!-- -->', '')
  assert.match(page, /<h1>Sweets Delivered All Over Tamil Nadu and India<\/h1>/)
  // The owner wants one button here, not the products.
  assert.match(page, /<a class="button button-primary" href="\/shop-all"[^>]*>Shop more sweets<\/a>/)
  assert.doesNotMatch(page, /module-product|lang="ta"|₹/)
  assert.match(page, /pay online with Razorpay/)
  assert.match(page, /<a class="button button-outline" href="\/shipping"[^>]*>Delivery details<\/a>/)
  // Intro, the button, then how to order.
  const found = ['<h1>', 'Shop more sweets', 'How to order and pay', '<h2>Delivery</h2>'].map(words => page.indexOf(words))
  assert.ok(found.every((at, index) => at > (found[index - 1] ?? -1)), found.join())
  assert.match(page, /<a class="button button-primary" href="tel:\+917603945699">Call 7603-945699<\/a>/)
  assert.match(page, /<a class="button button-outline" href="\/contact"[^>]*>Contact the shop<\/a>/)
  for (const element of [createElement(SiteFooter, { onNavigate() {} }), createElement(InfoPage, { page: 'shipping' })]) {
    assert.ok(render(element).includes('href="' + deliveryPath + '"'))
  }
})

// The owner, 30 Dec 2026: "No, online only". A visit word would send people to Ambur for nothing.
test('no page asks anyone to visit the shop: a business address, phone hours and no map', async t => {
  globalThis.window = { location: { hostname: 'shop.test' } }
  const [{ phoneHoursText, storeAddress }, { InfoPage }, { SiteFooter }] = await fromSource(t, '/shared/storeLocation.ts',
    '/src/pages/InfoPage.tsx', '/src/components/SiteFooter.tsx').finally(() => { delete globalThis.window })
  assert.equal(phoneHoursText, 'Call us: every day, 8 AM to 10 PM')
  const visit = /visit (our|the|us)|our shop (is )?(in|at)\b|ambur shop|opening hours|open every day|collection options|pick ?up|google maps|google\.com\/maps|InStoreOnly|\/stores/i
  const render = element => renderToString(createElement(MemoryRouter, null, element))
  const contact = render(createElement(InfoPage, { page: 'contact' }))
  const texts = [['llms.txt', await artifact('llms.txt')], ['sitemap.xml', await artifact('sitemap.xml')], ['contact page', contact],
    ['footer', render(createElement(SiteFooter, { onNavigate() {} }))]]
  for (const path of await sitemapPaths()) texts.push([path, await htmlFor(path)])
  assert.ok(texts.length > 35)
  for (const [name, text] of texts) assert.doesNotMatch(text, visit, name)
  for (const text of [contact, await htmlFor('/'), await htmlFor('/contact'), await artifact('llms.txt')]) {
    assert.ok(text.includes('Business address') && text.includes(storeAddress) && text.includes(phoneHoursText))
  }
  // The old address leads to Contact; the live shop sends a permanent redirect (server/liveSeo.test.mjs).
  assert.match(await htmlFor('/stores'), /rel="canonical" href="[^"]+\/contact"/)
})

// Google showed the footer, glued together, as the text under the shop's result (30 December).
test('the footer, the cookie and sign-in box and the added-to-bag message never become the text under a Google result', async t => {
  // The shop's contact details read window when they load.
  globalThis.window = { location: { hostname: 'shop.test' } }
  const [{ SiteFooter }, { AddedToBagMessage }] = await fromSource(t, '/src/components/SiteFooter.tsx', '/src/components/AddedToBagMessage.tsx')
    .finally(() => { delete globalThis.window })
  const footer = renderToString(createElement(MemoryRouter, null, createElement(SiteFooter, { onNavigate() {} })))
  // Everything in the footer sits in one marked div: the footer tag itself would not count.
  assert.match(footer, /^<footer [^>]*><div data-nosnippet="">[\s\S]*<\/div><\/footer>$/)
  assert.match(renderToString(createElement(AddedToBagMessage, { message: null, onClose() {} })), /^<div class="atb-region" data-nosnippet="">/)
  const welcome = await readFile(new URL('../src/components/StoreWelcome.tsx', import.meta.url), 'utf8')
  assert.equal(welcome.match(/<section data-nosnippet=""/g).length, welcome.match(/<section\b/g).length, 'every section of the box')
  // The hidden page for search engines, and the loader: the link list and the home page's address line are marked too.
  const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8')
  assert.match(await read('index.html'), /<div id="store-startup"[^>]* data-nosnippet>/)
  for (const file of ['scripts/storefrontSeo.ts', 'server/liveSeo.ts']) assert.match(await read(file), /<div data-nosnippet><nav aria-label="Explore /, file)
  assert.match(await read('scripts/storefrontSeo.ts'), /page\.path === '\/' \? `<div data-nosnippet>\$\{shop\}<\/div>`/)
})

test('the new answers of 2 January are on their pages, and the maida, laddu and ghee ones agree with the ingredient list', async t => {
  const [{ ingredientLines, alsoListedIn }, { catalogProducts }, { catalogSlug }] = await fromSource(t, '/shared/sweetIngredients.ts', '/shared/catalog.ts', '/shared/catalogSlug.ts')
  const answers = async path => Object.fromEntries([...(await htmlFor(path)).matchAll(/<section[^>]*><h2>([^<]+)<\/h2><p>([^<]+)<\/p><\/section>/g)].map(match => [match[1], match[2]]))
  const ingredients = product => ingredientLines(catalogSlug(product.name))[0]
  const names = products => products.map(product => product.name).sort()
  const listed = text => text.split(/, | and /).sort()

  const faq = await answers('/faq')
  assert.equal(faq['Do you have cash on delivery?'], 'No. Payment is online only: UPI, card, net banking or wallet. We send your sweets only after your payment is confirmed.')
  // For people with an allergy: every sweet with maida is named, and every other one with wheat.
  const [maida, other, kitchen, call] = faq['Which sweets have maida?'].split('. ')
  assert.deepEqual(listed(maida.replace(/^Six of our sweets: /, '')), names(catalogProducts.filter(product => ingredients(product).includes('maida'))))
  assert.equal(listed(maida.replace(/^Six of our sweets: /, '')).length, 6)
  assert.deepEqual(listed(other.replace(/ are made with wheat and corn flour$/, '')),
    names(catalogProducts.filter(product => /wheat/.test(ingredients(product)) && !ingredients(product).includes('maida'))))
  for (const name of listed(other.replace(/ are made .*$/, ''))) assert.match(ingredients({ name }), /wheat, corn flour/, name)
  assert.equal(kitchen + '. ' + call, 'All our sweets are made in the same kitchen, so any sweet may have small traces of wheat. If you have a wheat allergy, please call us before you order.')
  const asked = node(graphOf(await htmlFor('/faq')), 'FAQPage').mainEntity.map(item => item.name)
  assert.equal(asked[asked.indexOf('How do I order?') + 1], 'Do you have cash on delivery?')
  assert.equal(asked[asked.indexOf('Which sweets have nuts?') + 1], 'Which sweets have maida?')
  assert.match(faq['How do I choose a pack size?'], /^Choose 250 g, 500 g or 1 kg\. Every sweet comes in these three packs\./)
  for (const product of catalogProducts) assert.deepEqual(Object.keys(product.prices), ['250g', '500g', '1kg'], product.name)

  assert.equal((await answers('/bulk-enquiry'))['How many kilos of sweets do I need for 100 guests?'], '25 kg, if you give each guest one 250 g pack. For 500 g packs, you need 50 kg.')
  assert.ok((await htmlFor('/products/ghee-mysore-pak')).includes('<h2>How many pieces are in 1 kg of Ghee Mysore Pak?</h2><p>18 to 20 pieces.</p>'))
  // The laddu line says oil and a little ghee, and that the Special Laddoo is ghee only with a little cashew.
  assert.match(ingredients({ name: 'Laddu' }), /sunflower oil, a little ghee/)
  assert.match(ingredients({ name: 'Special Laddoo' }), /^(?!.*oil).*ghee, a little cashew/)

  for (const [path, words] of [['/faq', 'Answers about courier delivery, payment, cancelling an order, ingredients and pack sizes at Sri Kanagadhara Sweets.'],
    ['/festival-preorders', 'Traditional sweets for your festival, made in Ambur and sent by courier all over Tamil Nadu and India.'],
    ['/sweets/ghee-sweets', 'Ghee Mysore Pak and Special Laddoo in 250 g, 500 g and 1 kg packs. Sent from Ambur by courier all over Tamil Nadu and India.']]) {
    const html = await htmlFor(path)
    assert.ok(html.includes(`name="description" content="${words}"`), path)
    assert.ok(html.includes(`</h1><p>${words}</p>`), path)
  }

  // Ghee Sweets lists the two ghee-only sweets, in the text and in the structured data; the laddoo stays a traditional sweet too.
  assert.deepEqual(names(catalogProducts.filter(product => alsoListedIn('ghee-sweets', catalogSlug(product.name)))), ['Ghee Mysore Pak', 'Special Laddoo'])
  assert.equal(alsoListedIn('milk-sweets', 'special-laddoo'), false)
  const ghee = await htmlFor('/sweets/ghee-sweets')
  assert.ok(ghee.includes('<h2>Products</h2><ul><li><a href="/products/special-laddoo">Special Laddoo</a></li><li><a href="/products/ghee-mysore-pak">Ghee Mysore Pak</a></li></ul>'))
  const items = async path => node(graphOf(await htmlFor(path)), 'ItemList').itemListElement.map(item => item.name)
  assert.deepEqual(await items('/sweets/ghee-sweets'), ['Special Laddoo', 'Ghee Mysore Pak'])
  assert.ok((await items('/sweets/traditional-sweets')).includes('Special Laddoo'))
})
