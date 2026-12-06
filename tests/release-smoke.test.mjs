import assert from 'node:assert/strict'
import { test } from 'node:test'
import { annotation, httpsOrigin, requestPromotion, smoke } from '../scripts/release-production.mjs'

const origin = 'https://fixture.vercel.app'
const admin = origin + '/adminofkanagadhara'
const signIn = new URL('https://vercel.com/sso-api')
signIn.searchParams.set('url', admin)

test('promotion accepts the Vercel API acknowledgement and reports redacted rejection or ambiguous failure', async t => {
  let reply = new Response(null, { status: 202 })
  const url = new URL('https://api.vercel.com/v10/projects/prj_fixture/promote/dpl_fixture')
  t.mock.method(globalThis, 'fetch', async (target, options) => {
    assert.equal(target.href, url.href)
    assert.equal(options.method, 'POST')
    assert.equal(options.redirect, 'error')
    if (!reply) throw new Error('private diagnostic fixture')
    return reply
  })
  await requestPromotion(url, 'fixture')
  reply = Response.json({ error: { code: 'forbidden', message: 'private diagnostic fixture' } }, { status: 403 })
  await assert.rejects(requestPromotion(url, 'fixture'), { message: 'Vercel promotion HTTP 403 (forbidden).' })
  reply = null
  await assert.rejects(requestPromotion(url, 'fixture'), { message: 'Vercel promotion request outcome is unknown' })
})

test('recognizes the Vercel authentication redirect only on the verified staging path', async t => {
  let location = signIn.href
  const requests = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, admin)
    assert.equal(options.redirect, 'manual')
    return new Response(null, { status: 302, headers: { server: 'Vercel', location } })
  })
  await smoke(origin, { staged: true })
  await assert.rejects(smoke(origin), /HTTP 302/)
  for (const unexpected of ['https://example.invalid/login', 'https://vercel.com/login', 'https://vercel.com/sso-api?url=https://example.invalid']) {
    location = unexpected
    await assert.rejects(smoke(origin, { staged: true }), /HTTP 302/)
  }
  assert.equal(requests.mock.callCount(), 5)
})

test('requires working storefront security, catalog, offers, CAPTCHA and anonymous session on production', async t => {
  const data = new Map([
    ['/api/v1/products', []], ['/api/v1/special-offers', []],
    ['/api/v1/auth/captcha', { siteKey: 'fixture' }], ['/api/v1/auth/me', null],
  ])
  let csp = "frame-ancestors 'none'"
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === admin) return new Response('<html></html>', {
      headers: { 'content-type': 'text/html', 'content-security-policy': csp },
    })
    const path = new URL(url).pathname
    assert.ok(data.has(path))
    return Response.json({ data: data.get(path) })
  })
  await smoke(origin)
  data.set('/api/v1/special-offers', null)
  await assert.rejects(smoke(origin), /Offers proxy/)
  csp = ''
  await assert.rejects(smoke(origin), /security policy/)
})

test('VITE_SITE_URL preflight accepts only an https origin, like the storefront build', () => {
  for (const ok of ['https://srikanagadharasweets.vercel.app', 'https://shop.shakshagroupllp.in/']) assert.equal(httpsOrigin(ok), true, ok)
  for (const bad of [undefined, '', 'srikanagadharasweets.vercel.app', 'http://shop.example', 'https://shop.example/path',
    'https://shop.example/?q=1', 'https://shop.example/#x', 'https://user:pw@shop.example']) assert.equal(httpsOrigin(bad), false, String(bad))
})

test('annotations stay on one line so a message cannot inject another workflow command', () => {
  assert.equal(annotation('error', 'Release failed', 'Render deploy failed (build_failed)'),
    '::error title=Release failed::Render deploy failed (build_failed)')
  assert.equal(annotation('notice', 'Release', '100%\r\n::error::x'), '::notice title=Release::100%25%0D%0A::error::x')
})
