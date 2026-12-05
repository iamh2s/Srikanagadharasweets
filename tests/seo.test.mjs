import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

test('special offers page includes the signature selection and custom combo details before JavaScript', async () => {
  const html = await htmlFor('/special-offers')
  assert.match(html, /Combo and Special Offers/)
  assert.match(html, /Our Signature Sweets/)
  assert.match(html, /Chandrakala/)
  assert.match(html, /₹375/)
  assert.match(html, /Ask about a custom combo/)
})

test('aliases point to their preferred URL and private pages stay outside the sitemap', async () => {
  assert.match(await htmlFor('/about'), /rel="canonical" href="[^"]+\/our-story"/)
  for (const file of ['private.html', '404.html']) {
    assert.match(await artifact(file), /name="robots" content="noindex/)
  }
  assert.doesNotMatch(await artifact('sitemap.xml'), /\/(?:account|checkout|admin|about|search|cart)(?:\/|<)/)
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
