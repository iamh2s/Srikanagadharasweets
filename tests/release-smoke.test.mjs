import assert from 'node:assert/strict'
import { test } from 'node:test'
import { annotation, eventReasons, httpsOrigin, logTokens, requestPromotion, smoke } from '../scripts/release-production.mjs'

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

test('Render log diagnostics keep only error codes and migration names', () => {
  const messages = [
    'Error: P3009 migrate found failed migrations in the target database. The `20261205000100_multiple_super_admins` migration started at 2026-12-05',
    'Database error code: 42P07 relation exists; postgresql://user:hunter2@db.example/prod',
    'Error [ERR_MODULE_NOT_FOUND]: Cannot find package; connect ECONNREFUSED 10.0.0.1:5432 token=abcdef123',
    'password EXAMPLESECRETVALUE rejected',
    "Error: P3009 again; code: 'P1001'",
    'Migration name: 20261206000100_mariadb_baseline',
    'Database error code: 1419 You do not have the SUPER privilege',
    'connecting to mysql://app:Xk9-P2025-q@db and 20990101000000_not_a_migration_label in a URL',
  ]
  assert.deepEqual(logTokens(messages), ['P3009', '20261205000100_multiple_super_admins', 'database error 42P07',
    'ERR_MODULE_NOT_FOUND', 'ECONNREFUSED', 'P1001', '20261206000100_mariadb_baseline', 'database error 1419'])
  assert.ok(!logTokens(messages).some(token => /EXAMPLESECRETVALUE|P2025|not_a_migration/.test(token)))
  assert.deepEqual(logTokens(undefined), [])
  assert.equal(logTokens(Array.from({ length: 30 }, (_, i) => 'Error: P' + (1000 + i))).length, 20)
})

test('Render event diagnostics print only allowlisted reasons for this deploy', () => {
  const events = [
    { event: { type: 'deploy_started', details: { deployId: 'dep-a', trigger: { manual: true } } } },
    { event: { type: 'server_failed', details: { reason: { nonZeroExit: 1, unhealthy: 'secret text here', oomKilled: { memoryLimit: '512Mi' } } } } },
    { event: { type: 'deploy_ended', details: { deployId: 'dep-a', deployStatus: 'failed', reason: { failure: { timedOutSeconds: 900 } } } } },
    { event: { type: 'deploy_ended', details: { deployId: 'dep-other', deployStatus: 'succeeded' } } },
    { event: { type: 'Bad Type!', details: {} } },
  ]
  assert.deepEqual(eventReasons(events, 'dep-a'),
    ['server_failed nonZeroExit 1 oomKilled unhealthy', 'deploy_ended failed failure timedOutSeconds 900'])
  assert.deepEqual(eventReasons(null, 'dep-a'), [])
})
