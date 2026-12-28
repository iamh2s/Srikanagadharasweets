import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const artifact = path => readFile(new URL('../dist/' + path, import.meta.url), 'utf8')
const htmlFor = path => artifact(path.replace(/^\//, '') + (path === '/' ? '' : '/') + 'index.html')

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
  for (const [path, type] of [['/stores', 'Store'], ['/products/mysore-pak', 'Product']]) {
    const html = await htmlFor(path)
    const schema = JSON.parse(html.match(/<script[^>]+type="application\/ld\+json"[^>]*>([^<]+)<\/script>/)[1])
    assert.equal(schema['@type'], type)
    const detail = type === 'Store' ? schema.address.postalCode : '250g'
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

test('built pages keep plain static copy out of the visible startup document', async () => {
  for (const file of ['index.html', 'shop-all/index.html', 'products/mysore-pak/index.html', 'private.html', '404.html']) {
    const html = await artifact(file)
    const body = html.slice(html.indexOf('<body>'))
    assert.match(body, /id="store-startup" class="tl tl--waiting"/, file)
    assert.match(body, /<div id="root"><\/div>/, file)
    assert.match(body, /<noscript>\s*<main><h1>[^<]+<\/h1>[\s\S]*?<\/noscript>/, file)
    assert.doesNotMatch(body.replace(/<noscript>[\s\S]*?<\/noscript>/g, ''), /<h1>|<main>/, file)
    assert.match(html, /<noscript>\s*<style>\s*#store-startup\s*\{\s*display:\s*none/, file)
  }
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
  const resized = /https:\/\/res\.cloudinary\.com\/[^/"]+\/image\/upload\/c_limit,w_600\/q_auto\/f_auto\/v\d+\/[^"]*sri-kanagadhara-logo[^"]*/
  assert.match(html, new RegExp('<link rel="icon" type="image/webp" href="' + resized.source))
  assert.match(html, new RegExp('<img src="' + resized.source + '" alt="" width="120"'))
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
