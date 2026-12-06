import assert from 'node:assert/strict'
import { test } from 'node:test'
import { annotation, eventReasons, failedDeploysToInspect, httpsOrigin, logSignals, logTokens, logWindow, requestPromotion, smoke } from '../scripts/release-production.mjs'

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
    'connecting to mysql://app:x-ERR_SECRET9-y@db',
  ]
  assert.deepEqual(logTokens(messages), ['P3009', '20261205000100_multiple_super_admins', 'database error 42P07',
    'ERR_MODULE_NOT_FOUND', 'ECONNREFUSED', 'P1001', '20261206000100_mariadb_baseline', 'database error 1419'])
  assert.ok(!logTokens(messages).some(token => /EXAMPLESECRETVALUE|P2025|not_a_migration|ERR_SECRET9/.test(token)))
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

test('Render log signals print fixed labels, counts and allowlisted extras only', () => {
  const messages = [
    'Applying migration `20261205000100_multiple_super_admins`',
    'Error: P3018 A migration failed to apply. Database error code: 1419 secret-text',
    'Error: P3009 migrate found failed migrations',
    'Error: Invalid server configuration: DATABASE_URL, REDIS_URL, lower_case, https://user:pw@host',
    'Error: TRUSTED_PROXY_IPS requires explicit IP addresses.',
    '{"event":"api_listening","port":10000}',
    '{"event":"api_listener_error","code":"EADDRINUSE"}',
    '\n[API] Shutdown requested: SERVER_ERROR',
    '[API] Shutdown requested: hunter2',
    'Error [ERR_MODULE_NOT_FOUND]: Cannot find module at file:///app/server/dist/server/index.js:42:7',
    'sh: 1: prisma: command not found',
    'No pending migrations to apply.',
  ]
  const lines = logSignals(messages)
  assert.deepEqual(lines, [
    'migration applying 20261205000100 x1',
    'migration failure x2 P3018 P3009',
    'Invalid server configuration x1 DATABASE_URL REDIS_URL',
    'TRUSTED_PROXY_IPS invalid x1',
    'api_listening x1',
    'api_listener_error x1 EADDRINUSE',
    'shutdown requested x2 SERVER_ERROR',
    'entrypoint missing x1 ERR_MODULE_NOT_FOUND index.js:42',
    'command not found x1 prisma',
    'migrations completed x1',
  ])
  assert.ok(!lines.some(line => /secret|hunter2|lower_case|https|pw@/.test(line)))
  assert.deepEqual(logSignals(undefined), [])
})

test('Render log window spans the deploy from 15 s before start to 25 s after finish', () => {
  const now = Date.parse('2026-12-06T01:00:00Z')
  assert.deepEqual(logWindow({ createdAt: '2026-12-06T00:50:00Z', startedAt: '2026-12-06T00:54:10Z', finishedAt: '2026-12-06T00:55:30Z' }, now),
    { startTime: '2026-12-06T00:53:55.000Z', endTime: '2026-12-06T00:55:55.000Z' })
  assert.deepEqual(logWindow({ createdAt: '2026-12-06T00:59:00Z' }, now),
    { startTime: '2026-12-06T00:58:45.000Z', endTime: '2026-12-06T01:00:00.000Z' })
  assert.deepEqual(logWindow({}, now), { startTime: '2026-12-06T00:00:00.000Z', endTime: '2026-12-06T01:00:00.000Z' })
})

test('P3009 follow-up inspects earlier failed deploys since the live one, oldest first, at most four', () => {
  const sha = c => c.repeat(40)
  const deploys = [
    { id: 'dep-current', status: 'update_failed', commit: { id: sha('7') } },
    { id: 'dep-e', status: 'update_failed', commit: { id: sha('e') } },
    { id: 'dep-canceled', status: 'canceled', commit: { id: sha('c') } },
    { id: 'dep-d', status: 'update_failed', commit: { id: sha('d') } },
    { id: 'dep-bad', status: 'update_failed', commit: { id: 'not-a-sha' } },
    { id: 'dep-c', status: 'update_failed', commit: { id: sha('3') } },
    { id: 'dep-b', status: 'update_failed', commit: { id: sha('b') } },
    { id: 'dep-a', status: 'update_failed', commit: { id: sha('a') } },
    { id: 'dep-live', status: 'live', commit: { id: sha('8') } },
    { id: 'dep-old', status: 'update_failed', commit: { id: sha('0') } },
  ]
  assert.deepEqual(failedDeploysToInspect(deploys, 'dep-current').map(item => item.id), ['dep-a', 'dep-b', 'dep-c', 'dep-d'])
  assert.deepEqual(failedDeploysToInspect(deploys.slice(0, 2), 'dep-current').map(item => item.id), ['dep-e'])
  assert.deepEqual(failedDeploysToInspect(null, 'dep-current'), [])
})

test('start-phase labels show how far the Render start got without printing hosts or other commands', () => {
  const lines = logSignals([
    '> kanagadhara-sweets@0.0.0 db:migrate',
    'Loaded Prisma config from prisma.config.ts.',
    'Datasource "db": PostgreSQL database "sks", schema "public" at "dpg-secret-host.oregon-postgres.render.com:5432"',
    'sh: 1: prisma: not found',
    'sh: 1: secretcmd: not found',
    'bash: npx: command not found',
  ])
  assert.deepEqual(lines, [
    'migrate command launched x1',
    'prisma config loaded x1',
    'prisma datasource line x1',
    'command not found x3 prisma npx',
  ])
  assert.ok(!lines.some(line => /secret|dpg|render\.com|sks/.test(line)))
})

test('npm labels print only a safe script name or error code', () => {
  assert.deepEqual(logSignals([
    'npm error Missing script: "db:"',
    'npm error code ELIFECYCLE',
  ]), ['npm missing script x1 db:', 'npm error code x1 ELIFECYCLE'])
  const dropped = logSignals([
    'npm error Missing script: "db: migrate --url=postgres://u:pw@host"',
    'npm ERR! code e-secret/value',
  ])
  assert.deepEqual(dropped, ['npm missing script x1', 'npm error code x1'])
})

test('hostile 200 KB log lines finish quickly (RR-6)', () => {
  const lines = [
    '> kanagadhara-sweets@' + 'a'.repeat(200_000),
    '> kanagadhara-sweets@ '.repeat(9_000),
    'sh: 1: '.repeat(28_000),
    'Missing script: "'.repeat(11_000),
    'npm error code '.repeat(13_000),
    'Database error code:' + ' '.repeat(200_000),
    '"event":' + ' '.repeat(200_000),
    'Invalid server configuration: ' + 'A,'.repeat(100_000),
    'redis ' + 'x'.repeat(200_000),
    'Error: '.repeat(28_000),
  ]
  for (const line of lines) {
    const started = performance.now()
    logSignals([line])
    logTokens([line])
    const took = performance.now() - started
    assert.ok(took < 200, line.slice(0, 24) + ' took ' + Math.round(took) + ' ms')
  }
})
