import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import express from 'express'
import { postgresCatalog } from './dist/server/infrastructure/postgresCatalog.js'
import { staticSite } from './dist/server/staticSite.js'

const origin = 'https://shop.example.test'
const sitemapHead = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n'
const url = (path, image = '') => `  <url><loc>${origin}${path}</loc>${image}</url>`
const files = {
  'index.html': `<title>Home</title><link rel="canonical" href="${origin}/">`,
  // The same parts, in the same order, as the built private.html (tests/seo.test.mjs checks the real one).
  'private.html': `<head>
    <title>Private</title>
<meta name="description" content="Enable JavaScript.">
<meta name="robots" content="noindex, follow">
<meta property="og:title" content="Private">
    <link rel="preconnect" href="https://res.cloudinary.com" /></head>
  <body><p class="tl__message">Welcome to Kanagadhara Sweets</p>
    <div id="root"></div>
    <noscript><main><h1>Private</h1></main></noscript></body>`,
  '404.html': 'NOT FOUND PAGE',
  'festival-preorders/index.html': 'FESTIVAL<section data-until="2027-01-11T00:00:00+05:30"><h2>Last date?</h2><p>10 January.</p></section><section><h2>Which?</h2></section>',
  'products/mysore-pak/index.html': 'BUILT MYSORE PAK',
  'products/kaju-katli/index.html': 'BUILT KAJU KATLI',
  'products/photo.webp': 'PHOTO',
  'sweets/milk-sweets/index.html': 'BUILT MILK SWEETS',
  'sweets/milk-sweets/kaju-katli/index.html': 'BUILT ALIAS',
  'sweets/gift-boxes/index.html': 'BUILT GIFT ALIAS',
  'sitemap.xml': sitemapHead + [url('/'), url('/sweets/milk-sweets'), url('/products/mysore-pak', '<image:image><image:loc>https://img.example.test/a.webp</image:loc></image:image>'),
    url('/products/kaju-katli')].join('\n') + '\n</urlset>\n',
}

const product = (slug, name, fields) => ({ slug, name, description: 'Soft and rich', category: 'Milk Sweets', categorySlug: 'milk-sweets',
  image: '/brand/indian-sweets-hero.webp', variants: [{ sku: slug, weight: '250g', pricePaise: 98765 }], ...fields })
const category = (slug, name, route = 'sweets/' + slug) => ({ slug, name, image: '/brand/indian-sweets-hero.webp', route })
const mysorePak = product('mysore-pak', 'Mysore Pak')
const kajuKatli = product('kaju-katli', 'Kaju Katli')
const milk = category('milk-sweets', 'Milk Sweets')

// The parts of postgresCatalog the pages read. Like the real one, it lists only what shoppers may see.
function fakeCatalog(products, categories = [milk, category('gift-boxes', 'Gift Boxes', 'gift-boxes')]) {
  const fake = {
    products, categories, reads: 0, fail: undefined,
    catalog: {
      categories: async () => fake.categories,
      async page(_query, _category, cursor, limit) {
        fake.reads++
        if (fake.fail) return fake.fail()
        const rows = fake.products.slice(cursor, cursor + limit)
        return { data: rows, nextCursor: cursor + limit < fake.products.length ? String(cursor + limit) : null }
      },
    },
  }
  return fake
}

async function shop(t, catalog) {
  const root = await mkdtemp(join(tmpdir(), 'sks-live-seo-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), text)
  }
  const server = express().use(staticSite(root, catalog)).listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.after(() => server.close())
  return (path, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port: server.address().port, path, method, headers }, res => {
      let body = ''
      res.setEncoding('utf8').on('data', part => { body += part }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    }).on('error', reject).end()
  })
}
const schemaOf = html => JSON.parse(html.match(/<script type="application\/ld\+json" id="store-seo-schema">([^<]*)<\/script>/)[1])['@graph']

test('an answer with an end date leaves the built page by itself when its time is over', async t => {
  const get = await shop(t)
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-10T23:59:59+05:30') })
  const bodies = async () => {
    const seen = new Set()
    for (const path of ['/festival-preorders', '/festival-preorders/', '/festival-preorders/index.html', '/festival/pongal']) {
      const { status, headers, body } = await get(path)
      assert.deepEqual([status, headers['cache-control'], headers['content-type']], [200, 'no-cache', 'text/html; charset=utf-8'], path)
      seen.add(body)
    }
    return [...seen]
  }
  assert.deepEqual(await bodies(), [files['festival-preorders/index.html']])
  t.mock.timers.setTime(Date.parse('2027-01-11T00:00:00+05:30'))
  assert.deepEqual(await bodies(), ['FESTIVAL<section><h2>Which?</h2></section>'])
})

test('a product added after the build has its own indexable page and a sitemap line', async t => {
  const get = await shop(t, fakeCatalog([mysorePak, kajuKatli, product('palkova', 'Palkova', { image: '/api/v1/catalog-images/1' })]).catalog)
  for (const path of ['/products/palkova', '/products/palkova/']) {
    const page = await get(path)
    assert.equal(page.status, 200)
    assert.match(page.headers['content-type'], /^text\/html/)
    assert.equal(page.headers['cache-control'], 'no-cache')
    assert.match(page.headers['content-security-policy'], /default-src 'self'/)
    assert.equal(page.headers['x-robots-tag'], undefined)
    assert.ok(page.body.includes('<title>Palkova Online in Tamil Nadu | Sri Kanagadhara Sweets</title>'))
    assert.ok(page.body.includes(`<link rel="canonical" href="${origin}/products/palkova">`))
    assert.ok(page.body.includes('<meta name="robots" content="index, follow, max-image-preview:large">'))
    assert.ok(page.body.includes(`<meta property="og:image" content="${origin}/api/v1/catalog-images/1">`))
    assert.match(page.body, /<div id="root"><div class="seo-text"><main><h1>Palkova<\/h1><p>Soft and rich\. Palkova is [^<]+<\/p>/)
    assert.doesNotMatch(page.body, /noindex|Private|<noscript>/)
    // The browser adds the live offers; a price in the HTML could be out of date.
    assert.doesNotMatch(page.body, /987|₹|"offers"/)
    assert.deepEqual(schemaOf(page.body).map(item => item['@type']), ['BreadcrumbList'], 'no offer yet, so no product')
  }
  const sitemap = await get('/sitemap.xml')
  assert.equal(sitemap.status, 200)
  assert.match(sitemap.headers['content-type'], /^application\/xml/)
  assert.equal(sitemap.body, files['sitemap.xml'].replace('</urlset>',
    () => url('/products/palkova', `<image:image><image:loc>${origin}/api/v1/catalog-images/1</image:loc></image:image>`) + '\n</urlset>'))
  assert.equal((await get('/products/mysore-pak')).body, 'BUILT MYSORE PAK')
  assert.equal((await get('/products/photo.webp')).body, 'PHOTO')
})

test('the old page about visiting the shop moved to Contact for good', async t => {
  const get = await shop(t, fakeCatalog([mysorePak]).catalog)
  for (const path of ['/stores', '/stores/']) {
    const moved = await get(path)
    assert.equal(moved.status, 301, path)
    assert.equal(moved.headers.location, '/contact', path)
  }
})

test('a category added after the build has its own page that links to its sweets', async t => {
  const get = await shop(t, fakeCatalog([mysorePak, kajuKatli, product('ragi-laddu', 'Ragi Laddu', { categorySlug: 'millet-sweets' })],
    [milk, category('millet-sweets', 'Millet Sweets'), category('gift-boxes', 'Gift Boxes', 'gift-boxes')]).catalog)
  const page = await get('/sweets/millet-sweets')
  assert.equal(page.status, 200)
  assert.ok(page.body.includes(`<link rel="canonical" href="${origin}/sweets/millet-sweets">`))
  assert.ok(page.body.includes('<h1>Millet Sweets</h1><p>Explore our millet sweets. '))
  assert.ok(page.body.includes('<a href="/products/ragi-laddu">Ragi Laddu</a>'))
  assert.ok(!page.body.includes('/products/mysore-pak'))
  const { body } = await get('/sitemap.xml')
  assert.ok(body.includes(url('/sweets/millet-sweets') + '\n'))
  // Its page is /gift-boxes, which the build always has.
  assert.ok(!body.includes('/sweets/gift-boxes'))
  const gifts = await get('/sweets/gift-boxes')
  assert.equal(gifts.body, 'BUILT GIFT ALIAS')
  assert.equal(gifts.headers['x-robots-tag'], undefined, 'it stands for /gift-boxes, which sells the offer box')
  assert.equal((await get('/sweets/milk-sweets')).body, 'BUILT MILK SWEETS')
})

test('a category is in the sitemap only while it has a sweet; its page stays', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const fake = fakeCatalog([product('ragi-laddu', 'Ragi Laddu', { categorySlug: 'millet-sweets' })],
    [milk, category('millet-sweets', 'Millet Sweets'), category('seasonal-fruits', 'Seasonal Fruits')])
  const get = await shop(t, fake.catalog)
  const { body } = await get('/sitemap.xml')
  assert.ok(body.includes(url('/sweets/millet-sweets')))
  // Added since the build, and built: both without a sweet now.
  assert.doesNotMatch(body, /seasonal-fruits|\/sweets\/milk-sweets/)
  for (const path of ['/sweets/seasonal-fruits', '/sweets/milk-sweets', '/sweets/milk-sweets/']) {
    const page = await get(path)
    assert.equal(page.status, 200, path)
    assert.equal(page.headers['x-robots-tag'], 'noindex, follow', path)
  }
  assert.equal((await get('/sweets/milk-sweets')).body, 'BUILT MILK SWEETS')
  assert.equal((await get('/sweets/millet-sweets')).headers['x-robots-tag'], undefined)
  fake.products = [...fake.products, product('mango-box', 'Mango Box', { categorySlug: 'seasonal-fruits' })]
  t.mock.timers.tick(5 * 60_000 + 1)
  assert.ok((await get('/sitemap.xml')).body.includes(url('/sweets/seasonal-fruits')))
  assert.equal((await get('/sweets/seasonal-fruits')).headers['x-robots-tag'], undefined)
})

test('a removed or hidden product or category answers 404 and leaves the sitemap', async t => {
  const get = await shop(t, fakeCatalog([mysorePak], [category('ghee-sweets', 'Ghee Sweets')]).catalog)
  for (const path of ['/products/kaju-katli', '/products/kaju-katli/', '/products/kaju-katli/index.html', '/products/never-made',
    '/sweets/milk-sweets', '/sweets/milk-sweets/', '/sweets/never-made', '/sweets/milk-sweets/kaju-katli', '/sweets/milk-sweets/kaju-katli/']) {
    const page = await get(path)
    assert.equal(page.status, 404, path)
    assert.equal(page.body, 'NOT FOUND PAGE', path)
    assert.equal(page.headers['cache-control'], 'no-cache', path)
  }
  const { body } = await get('/sitemap.xml')
  assert.doesNotMatch(body, /kaju-katli|milk-sweets/)
  assert.match(body, /products\/mysore-pak<\/loc><image:image>/)
  assert.ok(body.includes(url('/')))
})

test('while the database does not answer, every path is served as it was built', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const fake = fakeCatalog([mysorePak])
  const get = await shop(t, fake.catalog)
  const asBuilt = async () => {
    for (const [path, body] of [['/products/kaju-katli', 'BUILT KAJU KATLI'], ['/products/kaju-katli/', 'BUILT KAJU KATLI'],
      ['/products/palkova', files['private.html']], ['/sweets/new-kind', files['private.html']], ['/received', files['private.html']], ['/my-code', files['private.html']], ['/sitemap.xml', files['sitemap.xml']]]) {
      const page = await get(path)
      assert.equal(page.status, 200, path)
      assert.equal(page.body, body, path)
      assert.equal(page.headers['referrer-policy'], 'strict-origin-when-cross-origin', path)
    }
  }
  fake.fail = () => { throw new Error('down') }
  await asBuilt()
  assert.equal(fake.reads, 1, 'an outage is not asked again on every request')
  t.mock.timers.tick(31_000)
  fake.fail = undefined
  assert.equal((await get('/products/kaju-katli')).status, 404, 'the live list is back')
  // An empty answer is not a shop without sweets. The last good list is over an hour old, so it no longer counts.
  t.mock.timers.tick(61 * 60_000)
  fake.products = []
  await asBuilt()
  t.mock.timers.tick(31_000)
  fake.fail = () => new Promise(() => {})
  await asBuilt()
})

test('in an outage the last good list keeps new sweets up for an hour, and never makes a 404', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const fake = fakeCatalog([mysorePak, product('palkova', 'Palkova')])
  const get = await shop(t, fake.catalog)
  assert.equal((await get('/products/palkova')).status, 200)
  fake.fail = () => { throw new Error('down') }
  t.mock.timers.tick(6 * 60_000)
  assert.ok((await get('/products/palkova')).body.includes('<h1>Palkova</h1>'))
  assert.ok((await get('/sitemap.xml')).body.includes('/products/palkova<'))
  // Not in the old list: it may have been added since, so the built files answer.
  assert.equal((await get('/products/kaju-katli')).body, 'BUILT KAJU KATLI')
  assert.equal((await get('/products/brand-new')).body, files['private.html'])
  assert.equal(fake.reads, 2, 'an outage is not asked again on every request')
  t.mock.timers.tick(31_000)
  fake.fail = undefined
  assert.equal((await get('/products/kaju-katli')).status, 404, 'the live list is back')
  fake.fail = () => { throw new Error('down') }
  t.mock.timers.tick(61 * 60_000)
  assert.equal((await get('/products/palkova')).body, files['private.html'])
})

test('names and texts from the admin cannot add markup, attributes or scripts', async t => {
  const name = `"Royal" <script>alert('1')</script> & $& $' Pak`
  const get = await shop(t, fakeCatalog([mysorePak, product('royal-pak', name, { description: '</script><img src=x onerror=alert(1)>', image: '/x.webp?a="><b>' })],
    [milk, category('royal', name)]).catalog)
  for (const path of ['/products/royal-pak', '/sweets/royal']) {
    const { status, body } = await get(path)
    assert.equal(status, 200)
    assert.equal(body.match(/<script/g).length, 1, 'only our own data block')
    assert.doesNotMatch(body, /<img|<b>|content="[^"]*"[^>\s]/)
    const text = `&quot;Royal&quot; &lt;script&gt;alert(&#39;1&#39;)&lt;/script&gt; &amp; $&amp; $&#39; Pak`
    assert.ok(body.includes(`<h1>${text}</h1>`))
    assert.ok(body.includes(`<meta property="og:title" content="${text} in Tamil Nadu`))
    const data = body.match(/ld\+json"[^>]*>(.*)<\/script>/)[1]
    assert.ok(data.includes('\\u003cscript>') && !data.includes('<'), 'no < inside the data block')
    assert.equal(schemaOf(body).find(item => item['@type'] === 'BreadcrumbList').itemListElement.at(-1).name, name)
  }
})

test('admin-typed addresses and pictures are escaped in the sitemap', async t => {
  const get = await shop(t, fakeCatalog([mysorePak, product('one', 'One', { image: `https://img.example.test/a.webp?x=1&y='2'"><b>` }), product('two&<b>"\'', 'Two', { categorySlug: 'three&<b>"\'' })],
    [milk, category('three&<b>"\'', 'Three')]).catalog)
  const { body } = await get('/sitemap.xml')
  assert.ok(body.includes('<image:loc>https://img.example.test/a.webp?x=1&amp;y=%272%27%22%3E%3Cb%3E</image:loc>'), body)
  assert.ok(body.includes('/sweets/three') && body.includes('/products/two'))
  assert.doesNotMatch(body, /<b>|&(?!amp;|lt;|gt;|quot;|#39;)/)
  // Outside its own tags the file has no quote; every tag is one of ours.
  assert.doesNotMatch(body.slice(sitemapHead.length).replace(/<\/?(?:urlset|url|loc|image:image|image:loc)>/g, ''), /[<>"']/)
})

test('links use the origin of the build, whatever name the request gives', async t => {
  const get = await shop(t, fakeCatalog([mysorePak, product('palkova', 'Palkova')]).catalog)
  for (const path of ['/products/palkova', '/sitemap.xml']) {
    const { body } = await get(path, { headers: { Host: 'evil.example.test', 'X-Forwarded-Host': 'evil.example.test' } })
    assert.ok(body.includes(origin + '/products/palkova'))
    assert.ok(!body.includes('evil'))
  }
})

test('HEAD answers like GET without a body, and a filtered address stays out of the index', async t => {
  const get = await shop(t, fakeCatalog([mysorePak, product('palkova', 'Palkova')]).catalog)
  for (const [path, status] of [['/products/palkova', 200], ['/sitemap.xml', 200], ['/products/gone', 404]]) {
    const [head, page] = [await get(path, { method: 'HEAD' }), await get(path)]
    assert.equal(head.status, status, path)
    assert.equal(head.body, '')
    for (const name of ['content-type', 'content-length', 'cache-control', 'content-security-policy']) assert.equal(head.headers[name], page.headers[name], name)
  }
  assert.equal((await get('/products/palkova?utm_source=x')).headers['x-robots-tag'], undefined)
  const filtered = await get('/products/palkova?sort=price')
  assert.equal(filtered.status, 200)
  assert.equal(filtered.headers['x-robots-tag'], 'noindex, follow')
  assert.ok(filtered.body.includes(`href="${origin}/products/palkova"`))
  assert.equal((await get('/products/gone?utm_source=x')).status, 404)
})

test('many requests share one read, kept for five minutes; an unknown sweet asks again after 30 seconds', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const fake = fakeCatalog([mysorePak])
  const get = await shop(t, fake.catalog)
  await Promise.all(Array.from({ length: 20 }, (_, index) => get(index % 2 ? '/sitemap.xml' : '/products/bot-' + index)))
  assert.equal(fake.reads, 1)
  fake.products = [mysorePak, product('palkova', 'Palkova')]
  assert.equal((await get('/products/palkova')).status, 404)
  t.mock.timers.tick(31_000)
  await get('/products/mysore-pak')
  assert.equal(fake.reads, 1)
  assert.equal((await get('/products/palkova')).status, 200, 'a new sweet does not wait five minutes')
  assert.equal(fake.reads, 2)
  t.mock.timers.tick(5 * 60_000 + 1)
  await get('/sitemap.xml')
  assert.equal(fake.reads, 3)
})

test('many unknown sweets at the same moment cause one read, also when the list is over 30 seconds old', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const fake = fakeCatalog([mysorePak])
  const get = await shop(t, fake.catalog)
  await get('/products/mysore-pak')
  t.mock.timers.tick(31_000)
  const { page } = fake.catalog
  // Slow enough that every request arrives while the read is still running.
  fake.catalog.page = async (...query) => { await new Promise(resolve => setTimeout(resolve, 300)); return page(...query) }
  const answers = await Promise.all(Array.from({ length: 50 }, (_, index) => get('/products/bot-' + index)))
  assert.ok(answers.every(answer => answer.status === 404))
  assert.equal(fake.reads, 2)
})

test('a catalogue longer than one read page is listed whole', async t => {
  const many = Array.from({ length: 450 }, (_, index) => product('sweet-' + index, 'Sweet ' + index))
  const { body } = await (await shop(t, fakeCatalog(many).catalog))('/sitemap.xml')
  assert.equal(body.match(/\/products\/sweet-\d+</g).length, 450)
})

test('a catalogue above the size cap is not kept; the built files answer', async t => {
  const fake = fakeCatalog(Array.from({ length: 5000 }, (_, index) => product('sweet-' + index, 'Sweet')))
  const get = await shop(t, fake.catalog)
  assert.equal((await get('/sitemap.xml')).body, files['sitemap.xml'])
  assert.equal((await get('/products/kaju-katli')).body, 'BUILT KAJU KATLI')
  assert.ok(fake.reads <= 11, 'reading stops at the cap')
})

test('hidden sweets and categories never enter the list, and one hidden later leaves when it expires', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const rows = [['mysore-pak', true, true], ['hidden-sweet', false, true], ['hidden-kind', true, false]].map(([slug, active, categoryActive], index) => ({
    id: index + 1, slug, name: slug, description: 'Soft', active, media: [], variants: [], featured: false,
    category: { name: 'Kind', slug: 'kind', active: categoryActive } }))
  const kinds = [{ id: 1, name: 'Kind', slug: 'kind', active: true }, { id: 2, name: 'Old kind', slug: 'old-kind', active: false }]
  // The real catalogue code over rows in memory, which honour the active filters it asks for.
  const get = await shop(t, postgresCatalog({
    category: { findMany: async ({ where }) => kinds.filter(row => where.active === undefined || row.active === where.active) },
    product: { findMany: async ({ where }) => rows.filter(row => row.id > where.id.gt && (where.active === undefined || row.active === where.active) &&
      (where.category?.active === undefined || row.category.active === where.category.active)) },
  }))
  assert.equal((await get('/products/mysore-pak')).status, 200)
  for (const path of ['/products/hidden-sweet', '/products/hidden-kind', '/sweets/old-kind']) assert.equal((await get(path)).status, 404, path)
  assert.doesNotMatch((await get('/sitemap.xml')).body, /hidden|old-kind/)
  rows[0].active = false
  rows[1].active = true
  t.mock.timers.tick(5 * 60_000 + 1)
  assert.equal((await get('/products/mysore-pak')).status, 404)
  assert.equal((await get('/products/hidden-sweet')).status, 200)
})
