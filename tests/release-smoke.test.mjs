import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import failedTests from '../scripts/ci-failed-tests.mjs'
import { annotation, apiRouteHeaderProblem, buildSummary, stageTimer, eventReasons, failedDeploysToInspect, httpsOrigin, ingestionDelay, logSignals, logSummary, logTimeline, logTokens,
  logWindow, oldestFirst, provisionAlert, readLogPages, renderDiagnostics, renderSettingsCheck, requestPromotion, smoke, vercelIdle, vercelRecovery, vercelRollbackTarget } from '../scripts/release-production.mjs'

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
    'event x2 api_listening api_listener_error EADDRINUSE',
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

test('P3009 follow-up inspects earlier failed deploys since the live one, oldest first, at most two', () => {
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
  assert.deepEqual(failedDeploysToInspect(deploys, 'dep-current').map(item => item.id), ['dep-a', 'dep-b'])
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
    'npm script x1 db:migrate',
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

// Release diagnostics v3.
const secret = /hunter2|s3cr3t|pw@|user:|dpg-|render\.com|DATABASE_URL=|token=|mysql:\/\/|postgres(?:ql)?:\/\//

test('v3 labels print fixed names and allowlisted extras only, even on hostile lines', () => {
  const lines = [
    "==> Running 'DATABASE_URL=mysql://user:hunter2@db npm run db:migrate && exec npm run start:api'",
    'Node.js v24.22.1',
    '> kanagadhara-sweets@0.0.0 db:migrate',
    '> kanagadhara-sweets@0.0.0 start:api token=s3cr3t',
    '3 migrations found in server/prisma/migrations',
    '{"event":"redis_connection_unavailable","url":"redis://user:hunter2@cache"}',
    '{"event":"Bad Name!"}',
    'PrismaClientInitializationError [P1001]: cannot reach postgresql://user:hunter2@dpg-x.render.com',
    'Uncaught TypeError: secret hunter2 is not a function',
    "node:events:497 Unhandled 'error' event",
    '    at start (file:///opt/render/project/src/server/dist/server/index.js:251:9)',
    '    at Object.<anonymous> (/opt/render/project/src/node_modules/@prisma/client/runtime/library.js:1:1)',
    '    at evil (/tmp/user:hunter2@host/x.js:1:1)',
    '==> Exited with status 1',
    '==> Exited with status 1 token=s3cr3t',
  ]
  const timeline = logTimeline(lines)
  assert.deepEqual(timeline, [
    'render running migrate y start:api y node n exec y',
    'node version v24.22.1',
    'npm script db:migrate',
    'prisma migrations found 3',
    'event redis_connection_unavailable',
    'database connectivity or authentication',
    'error class PrismaClientInitializationError',
    'error class TypeError',
    'unhandled error event',
    'stack frame index.js:251',
    'stack frame @prisma/client',
    'render exit status 1 x2',
  ])
  assert.ok(!timeline.concat(logSignals(lines)).some(line => secret.test(line)), timeline.join('; '))
})

test('the owner provisioning event prints ok, an allowlisted stage and a safe code only', () => {
  const line = (ok, stage, code) => JSON.stringify({ event: 'super_admin_provision', ok, stage, code })
  const allowed = [
    [false, 'postgres_owner_provisioning', 'OWNER_UID_MISMATCH'],
    [false, 'firebase_owner_lookup', 'app/invalid-credential'],
    [false, 'firebase_owner_lookup', 'auth/user-not-found'],
    [false, 'postgres_owner_provisioning', 'P1001'],
    [false, 'postgres_owner_provisioning', 'PrismaClientInitializationError'],
    [false, 'configuration', 'CONFIGURATION_INVALID'],
    [true, 'postgres_owner_repair', 'OWNER_UID_REPAIRED'],
    [false, 'postgres_owner_repair', 'OWNER_REPAIR_CONFLICT'],
    [false, 'postgres_owner_repair', 'OWNER_REPAIR_DENIED'],
    [true, 'postgres_owner_provisioning', 'OWNER_VERIFIED'],
  ]
  const expected = allowed.map(([ok, stage, code]) => 'event super_admin_provision ok ' + ok + ' stage ' + stage + ' code ' + code)
  // P1001 also keeps its existing connectivity label.
  expected.splice(3, 0, 'database connectivity or authentication')
  assert.deepEqual(logTimeline(allowed.map(entry => line(...entry))), expected)
  const hostile = [
    line(false, 'postgres_owner_provisioning', 'https://user:hunter2@dpg-x.render.com/db'),
    line(false, 'postgres_owner_provisioning', 'hunter2 s3cr3t'),
    line(false, 'postgres_owner_provisioning', 'A'.repeat(41)),
    line(false, 'postgres_owner_provisioning', 'x'.repeat(200)),
    line(false, 'postgres_owner_provisioning', 'auth/user:hunter2'),
    line(false, 'postgres_owner_provisioning', 'OWNER_MISSING token=abc'),
    line(false, 'postgres_owner_provisioning', 'Error'),
    line(false, 'secret_stage', 'UNKNOWN'),
    line(false, 'stage_s3cr3t', 'UNKNOWN'),
    line('s3cr3t', 'configuration', 'mysql://user:pw@db'),
  ]
  assert.deepEqual(logTimeline(hostile), [
    'event super_admin_provision ok false stage postgres_owner_provisioning x7',
    'event super_admin_provision ok false code UNKNOWN x2',
    'event super_admin_provision stage configuration',
  ])
  assert.deepEqual(logTimeline([JSON.stringify({ event: 'super_admin_provision', ok: false, stage: 'configuration', code: 'CONFIGURATION_INVALID', blocking: false }),
    JSON.stringify({ event: 'super_admin_provision', ok: false, stage: 'configuration', code: 'OWNER_INACTIVE', blocking: 'yes s3cr3t' })]),
    ['event super_admin_provision ok false stage configuration code CONFIGURATION_INVALID blocking false',
      'event super_admin_provision ok false stage configuration code OWNER_INACTIVE'])
  // Other events keep their old output.
  assert.deepEqual(logTimeline(['{"event":"api_listening","ok":true,"stage":"configuration","code":"X_Y"}']), ['event api_listening'])
  assert.ok(!logSignals(hostile).concat(logTimeline(hostile)).some(text => secret.test(text)))
})

test('after the deploy is live, the newest owner provisioning event raises an error only when ok is false', () => {
  const at = (s, event) => ({ timestamp: '2026-12-06T02:00:' + s + 'Z', message: JSON.stringify({ event: 'super_admin_provision', ...event }) })
  const failed = at('05', { ok: false, stage: 'firebase_owner_lookup', code: 'REDIS_TIMEOUT', blocking: false })
  const verified = at('09', { ok: true, stage: 'postgres_owner_provisioning', code: 'OWNER_VERIFIED' })
  // Render pages newest first; the newest event decides.
  assert.deepEqual(provisionAlert([verified, failed]), { level: 'ok', text: 'Owner provisioning ok true stage postgres_owner_provisioning code OWNER_VERIFIED' })
  assert.deepEqual(provisionAlert([{ ...failed, timestamp: '2026-12-06T02:00:10Z' }, verified]), { level: 'error',
    text: 'Owner provisioning failed after the deploy went live: ok false stage firebase_owner_lookup code REDIS_TIMEOUT blocking false' })
  assert.deepEqual(provisionAlert([{ timestamp: '2026-12-06T02:00:01Z', message: '\x1b[31m{"event":"super_admin_provision","ok":false,"stage":"postgres_owner_provisioning","code":"OWNER_UID_MISMATCH"}\x1b[0m' },
    { timestamp: '2026-12-06T02:00:02Z', message: '{"event":"api_listening"}' }]), { level: 'error',
    text: 'Owner provisioning failed after the deploy went live: ok false stage postgres_owner_provisioning code OWNER_UID_MISMATCH' })
  // RG-3: colour codes inside a value are stripped before the allowlist, not left to break it.
  assert.deepEqual(provisionAlert([{ timestamp: '2026-12-06T02:00:01Z',
    message: '{"event":"super_admin_provision","ok":false,"stage":"post\x1b[1mgres_owner_provisioning","code":"OWNER\x1b[31m_INACTIVE"}' }]),
    { level: 'error', text: 'Owner provisioning failed after the deploy went live: ok false stage postgres_owner_provisioning code OWNER_INACTIVE' })
  assert.deepEqual(provisionAlert([at('01', { ok: 's3cr3t', stage: 'secret_stage', code: 'https://user:hunter2@db' })]), { level: 'error',
    text: 'Owner provisioning failed after the deploy went live: no allowlisted detail' })
  for (const empty of [[], null, [{ message: '{"event":"api_listening"}' }]]) {
    assert.deepEqual(provisionAlert(empty), { level: 'notice', text: 'Owner provisioning event not found in the new app log' })
  }
})

test('the app timeline runs oldest first and collapses consecutive repeats', () => {
  const at = (s, message) => ({ timestamp: '2026-12-06T01:00:' + s + 'Z', message, labels: [{ name: 'instance', value: 'srv-x-' + s.slice(0, 1) }] })
  // Render returns pages newest first.
  const logs = [
    at('09', '==> Exited with status 1'),
    at('08', '{"event":"shutdown_complete"}'),
    at('07', '{"event":"redis_connection_ready"}'),
    at('06', '{"event":"redis_connection_ready"}'),
    at('05', '{"event":"redis_connection_ready"}'),
    at('04', 'Error: P3009 migrate found failed migrations'),
    at('03', '> kanagadhara-sweets@0.0.0 db:migrate'),
  ]
  assert.deepEqual(oldestFirst(logs).map(entry => entry.timestamp.slice(-3, -1)), ['03', '04', '05', '06', '07', '08', '09'])
  assert.equal(logSummary('Render app log', logs), 'Render app log (7 lines, instances 1, oldest to newest): npm script db:migrate; ' +
    'migration failure P3009; event redis_connection_ready x3; event shutdown_complete; render exit status 1 | codes P3009')
  // Without timestamps the page order is reversed.
  assert.deepEqual(oldestFirst([{ message: 'b' }, { message: 'a' }]).map(entry => entry.message), ['a', 'b'])
  // 60 distinct entries: the first 15, a marker and the last 24.
  const capped = logTimeline(Array.from({ length: 60 }, (_, i) => i % 2 ? 'Node.js v24.0.' + i : '> kanagadhara-sweets@1.0.0 build'))
  assert.equal(capped.length, 40)
  assert.equal(capped[15], '... 21 more')
  assert.equal(capped.at(-1), 'node version v24.0.59')
})

test('log paging stops on no more pages, an empty page, a repeated cursor or the page cap', async () => {
  const window = { startTime: '2026-12-06T01:00:00.000Z', endTime: '2026-12-06T01:10:00.000Z' }
  const pageOf = (n, more = true) => ({ logs: [{ message: 'line ' + n }], hasMore: more,
    nextStartTime: '2026-12-06T01:00:00.000Z', nextEndTime: new Date(Date.parse(window.endTime) - (n + 1) * 60_000).toISOString() })
  let calls = []
  const pager = pages => async w => { calls.push(w); return pages[calls.length - 1] }
  assert.deepEqual(await readLogPages(pager([pageOf(0, false)]), window, 5), { logs: [{ message: 'line 0' }], pages: 1 })
  calls = []
  assert.equal((await readLogPages(pager([pageOf(0), { logs: [], hasMore: true }]), window, 5)).pages, 2)
  calls = []
  const result = await readLogPages(pager([0, 1, 2, 3, 4, 5, 6].map(n => pageOf(n))), window, 3)
  assert.equal(result.pages, 3)
  assert.equal(result.logs.length, 3)
  assert.equal(calls[1].endTime, '2026-12-06T01:09:00.000Z')
  calls = []
  const stuck = { logs: [{ message: 'x' }], hasMore: true, nextStartTime: window.startTime, nextEndTime: window.endTime }
  assert.equal((await readLogPages(pager([stuck, stuck]), window, 5)).pages, 1)
  calls = []
  assert.equal((await readLogPages(pager([{ logs: [{ message: 'x' }], hasMore: true, nextStartTime: 'bad' }]), window, 5)).pages, 1)
})

test('logs are read once Render has had 40 s to ingest them, never waiting more than 60 s', () => {
  const now = Date.parse('2026-12-06T01:00:00Z')
  assert.equal(ingestionDelay({ finishedAt: '2026-12-06T00:59:54Z' }, now), 34_000)
  assert.equal(ingestionDelay({ finishedAt: '2026-12-06T00:58:00Z' }, now), 0)
  assert.equal(ingestionDelay({ finishedAt: '2026-12-06T01:05:00Z' }, now), 60_000)
  assert.equal(ingestionDelay({}, now), 40_000)
})

test('a simulated failing release emits at most eight notices', async () => {
  const sha = c => c.repeat(40)
  const deploy = { id: 'dep-current', createdAt: '2026-12-06T00:54:00Z', startedAt: '2026-12-06T00:54:10Z', finishedAt: '2026-12-06T00:55:30Z' }
  const crowded = { logs: Array.from({ length: 100 }, (_, i) => ({ timestamp: new Date(Date.parse('2026-12-06T00:55:29Z') - i * 100).toISOString(),
    message: i % 3 ? 'GET /health/ready 200 DATABASE_URL=mysql://user:hunter2@db' : 'Error: P3009 migrate found failed migrations',
    labels: [{ name: 'instance', value: 'srv-x-' + (i % 2) }] })), hasMore: true,
    nextStartTime: '2026-12-06T00:53:55Z', nextEndTime: '2026-12-06T00:55:00Z' }
  const waits = []
  let pages = 0
  const notes = await renderDiagnostics(deploy, {
    events: async () => [{ event: { type: 'server_failed', details: { reason: { nonZeroExit: 1 } } } }],
    page: async () => { pages++; return { ...crowded, nextEndTime: new Date(Date.parse(crowded.nextEndTime) - pages * 1000).toISOString() } },
    deployments: async () => [
      { id: 'dep-current', status: 'update_failed', commit: { id: sha('7') } },
      { id: 'dep-b', status: 'update_failed', commit: { id: sha('b') } },
      { id: 'dep-a', status: 'update_failed', commit: { id: sha('a') } },
      { id: 'dep-old', status: 'update_failed', commit: { id: sha('c') } },
      { id: 'dep-live', status: 'live', commit: { id: sha('8') } },
    ],
    wait: async ms => { waits.push(ms) }, now: () => Date.parse('2026-12-06T00:56:00Z'),
  })
  // Plus the settings, live-before-release and deploy-started notices: 3 + 5 = 8.
  assert.ok(notes.length <= 5, notes.join(' / '))
  assert.equal(notes.length, 5)
  assert.deepEqual(waits, [10_000])
  assert.equal(pages, 3 + 5 + 5 + 5)
  assert.equal(notes[0], 'Render events: server_failed nonZeroExit 1')
  assert.match(notes[1], /^Render build log \(300 lines\): codes P3009 \| signals migration failure x102 P3009$/)
  assert.match(notes[2], /^Render app log \(500 lines, instances 2, oldest to newest\): /)
  // Oldest first: dep-old, then dep-a.
  assert.match(notes[3], /^Render failed deploy ccccccc app log \(500 lines, instances 2, oldest to newest\): migration failure P3009 x170 \| codes P3009$/)
  assert.match(notes[4], /^Render failed deploy aaaaaaa app log /)
  assert.ok(!notes.some(note => secret.test(note) || note.includes('\n')))
  const failing = await renderDiagnostics(deploy, { events: async () => { throw new Error('x') }, page: async () => { throw new Error('y') },
    deployments: async () => [], wait: async () => {}, now: Date.now })
  assert.deepEqual(failing, ['Render events unavailable', 'Render build log unavailable', 'Render app log unavailable'])
})

test('Render settings print flags only and stop a start command that skips the migration', () => {
  const service = (startCommand, extra = {}) => ({ serviceDetails: { healthCheckPath: '/health/ready', plan: 'free', runtime: 'node', numInstances: 1,
    envSpecificDetails: { startCommand, buildCommand: 'npm ci --include=dev && npm run build:api' }, ...extra } })
  const settings = 'build documented (include=dev y, build:api y) | pre-deploy unset | health documented | plan free | runtime node | instances 1'
  // Startup policy A: migrate, then the owner check, then the API.
  assert.deepEqual(renderSettingsCheck(service('npm run db:migrate && npm run db:provision-admin && exec npm run start:api')), { startOk: true,
    startWarning: undefined, line: 'Render settings: start documented (migrate y, provision y, start:api y, exec y) | ' + settings })
  // Without exec it passes with a warning, so the owner's current command needs no change for release 1.
  assert.equal(renderSettingsCheck(service('\nnpm run db:migrate && npm run db:provision-admin && exec npm run start:api\r\n')).startOk, true)
  assert.deepEqual(renderSettingsCheck(service('npm run db:migrate  &&  npm run db:provision-admin &&  npm run start:api')), { startOk: true,
    startWarning: 'Render start command should exec npm run start:api (graceful shutdown)',
    line: 'Render settings: start documented (migrate y, provision y, start:api y, exec n) | ' + settings })
  for (const bad of [
    // The two-step form skips the owner check.
    'npm run db:migrate && exec npm run start:api', 'npm run db:migrate && npm run start:api',
    'npm run db: migrate && npm run db:provision-admin && exec npm run start:api', 'exec npm run start:api', 'npm run start:api && npm run db:migrate',
    'npm run db:provision-admin && npm run db:migrate && exec npm run start:api', 'npm run db:migrate && exec npm run db:provision-admin && npm run start:api',
    'npm run db:migrate; npm run db:provision-admin && npm run start:api', 'npm run db:migrate && npm run db:provision-admin; npm run start:api',
    'npm run db:migrate && npm run db:provision-admin || npm run start:api', 'npm run db:migrate && npm run db:provision-admin & npm run start:api',
    'npm run db:migrate || true && npm run db:provision-admin && npm run start:api', 'npm run db:migrate && npm run db:provision-admin || true && npm run start:api',
    'npm run db:migrate && npm run db:provision-admin && npm run start:api && curl x',
    // A prefix that turns the migration into an argument or skips it.
    'echo npm run db:migrate && npm run db:provision-admin && exec npm run start:api',
    'true || npm run db:migrate && npm run db:provision-admin && exec npm run start:api',
    'A=x;true npm run db:migrate && npm run db:provision-admin && exec npm run start:api',
    'npx prisma migrate deploy && npm run db:provision-admin && exec npm run start:api',
    // RG-1: a line break ends the command in sh, so a bare exec would run and then the API whatever the owner check returned.
    'npm run db:migrate && npm run db:provision-admin && exec\nnpm run start:api', 'npm run db:migrate && npm run db:provision-admin && exec\r\nnpm run start:api',
    'npm run db:migrate && npm run db:provision-admin &&\nnpm run start:api', 'npm run db:migrate\n&& npm run db:provision-admin && npm run start:api']) {
    const check = renderSettingsCheck(service(bad))
    assert.equal(check.startOk, false, bad)
    assert.equal(check.startWarning, undefined, bad)
  }
  const absent = renderSettingsCheck({ serviceDetails: {} })
  // DV-1: a missing or non-string start command fails closed.
  assert.deepEqual(absent, { startOk: false, startWarning: undefined,
    line: 'Render settings: start not reported | build not reported | pre-deploy unset | health unset | plan unknown | runtime unknown | instances unknown' })
  for (const odd of [undefined, null, '', '   ', 42, ['npm run db:migrate && npm run db:provision-admin && npm run start:api']]) {
    const check = renderSettingsCheck(service(odd))
    assert.equal(check.startOk, false, String(odd))
    assert.match(check.line, /^Render settings: start not reported \| /)
  }
  const hostile = renderSettingsCheck(service('DATABASE_URL=mysql://user:hunter2@db npm run db:migrate && npm run db:provision-admin && exec npm run start:api',
    { healthCheckPath: '/health?token=s3cr3t', plan: 'Pro Plan s3cr3t', runtime: 'node; hunter2', numInstances: '2' }))
  // An env prefix is refused too: allowing VAR=value would also allow VAR=x;true.
  assert.equal(hostile.startOk, false)
  assert.equal(hostile.line, 'Render settings: start differs (migrate y, provision y, start:api y, exec y) | build documented (include=dev y, build:api y) | ' +
    'pre-deploy unset | health differs | plan unknown | runtime unknown | instances unknown')
  assert.ok(!secret.test(hostile.line))
})

test('colour-coded Render lines and bare errors still get labels', () => {
  // DV-5: Render may wrap its own lines in ANSI colour codes.
  assert.deepEqual(logTimeline(['\x1b[31m==> Exited with status 1\x1b[0m', '\x1b[1;33mError: secret hunter2 broke startup\x1b[0m',
    'Error: P3009 migrate found failed migrations', 'Error: TRUSTED_PROXY_IPS requires explicit IP addresses.']),
    ['render exit status 1', 'error class Error', 'migration failure P3009', 'TRUSTED_PROXY_IPS invalid'])
  assert.deepEqual(logTimeline(['Uncaught Exception [ERR_X]: hunter2', '  Error: indented', 'AppError: x', 'Errors: none', 'NoError here']),
    ['error class Exception', 'error class Error', 'error class AppError'])
})

test('v3 label patterns stay fast on hostile 200 KB lines', () => {
  const lines = [
    "==> Running '" + 'a'.repeat(200_000),
    'Node.js v1.1.1' + ' '.repeat(200_000) + 'x',
    '> kanagadhara-sweets@' + '1.'.repeat(100_000),
    '  at ' + 'x'.repeat(200_000),
    '  at ' + 'node_modules/'.repeat(15_000),
    '  Uncaught ' + 'A'.repeat(200_000),
    '"event":"' + 'a'.repeat(200_000),
    '9'.repeat(200_000) + ' migrations found in ',
  ]
  for (const line of lines) {
    const started = performance.now()
    logSignals([line])
    logTimeline([line])
    logTokens([line])
    const took = performance.now() - started
    assert.ok(took < 200, line.slice(0, 24) + ' took ' + Math.round(took) + ' ms')
  }
})

// VR-1: a Vercel Git build can be running when the release starts (5f8023b, run 48502406601).
const fakeClock = () => {
  let t = 0
  return { now: () => t, wait: async ms => { t += ms; await new Promise(resolve => setImmediate(resolve)) }, waits: () => t }
}
const vercelState = (deployments, jobStatus = 'succeeded') => ({ project: { id: 'prj_fixture', lastAliasRequest: { jobStatus } }, deployments })
const own = 'a'.repeat(40)
const gitBuild = state => ({ uid: 'dpl_git', readyState: state, meta: { githubCommitSha: 'a'.repeat(40) } })

test('a Vercel Git build in progress is waited out until it is ready (VR-1)', async () => {
  const clock = fakeClock()
  const states = [vercelState([gitBuild('QUEUED')]), vercelState([gitBuild('BUILDING')]), vercelState([gitBuild('READY')])]
  let reads = 0
  let notices = 0
  const state = await vercelIdle(async () => states[reads++], 'prj_fixture', own, { wait: clock.wait, now: clock.now, onWait: () => notices++ })
  assert.equal(reads, 3)
  assert.equal(notices, 1, 'one notice when the wait starts, not one per poll')
  assert.equal(state, states[2])
  assert.equal(clock.waits(), 20_000)
})

test('a Vercel build still running after 10 minutes stops the release with a clear error (VR-1)', { timeout: 5000 }, async () => {
  const clock = fakeClock()
  let reads = 0
  await assert.rejects(vercelIdle(async () => { if (++reads > 100) throw new Error('runaway wait loop'); return vercelState([gitBuild('INITIALIZING')]) }, 'prj_fixture', own, { wait: clock.wait, now: clock.now }),
    { message: 'Another Vercel production deployment was still building after 10 minutes' })
  assert.equal(clock.waits(), 600_000)
  assert.equal(reads, 61)
})

test('a promotion, a rollback or another release run still stops the release at once (VR-1)', async () => {
  for (const [state, message] of [
    [vercelState([], 'in-progress'), 'Vercel promotion or rollback is already in progress'],
    [vercelState([gitBuild('READY')], 'pending'), 'Vercel promotion or rollback is already in progress'],
    [vercelState([{ uid: 'dpl_release', readyState: 'BUILDING', meta: { releaseSha: 'b'.repeat(40) } }]), 'Another Vercel production deployment is in progress'],
    [{ ...vercelState([]), project: { id: 'prj_other' } }, 'Vercel promotion or rollback is already in progress'],
  ]) {
    const clock = fakeClock()
    await assert.rejects(vercelIdle(async () => state, 'prj_fixture', own, { wait: clock.wait, now: clock.now }), { message })
    assert.equal(clock.waits(), 0)
  }
  const idle = vercelState([gitBuild('READY'), { uid: 'dpl_old', state: 'ERROR' }])
  let notices = 0
  assert.equal(await vercelIdle(async () => idle, 'prj_fixture', own, { ...fakeClock(), onWait: () => notices++ }), idle)
  assert.equal(notices, 0)
})

test('only a Git build of this release commit is waited out; any other pending deployment stops it at once (VR-1)', async () => {
  for (const pending of [
    { uid: 'dpl_old_commit', readyState: 'BUILDING', meta: { githubCommitSha: 'c'.repeat(40) } },
    { uid: 'dpl_hook_or_cli', readyState: 'QUEUED' },
    { uid: 'dpl_redeploy', readyState: 'INITIALIZING', meta: {} },
    { uid: 'dpl_rerun', readyState: 'BUILDING', meta: { releaseSha: own, githubCommitSha: own } },
  ]) {
    const clock = fakeClock()
    await assert.rejects(vercelIdle(async () => vercelState([gitBuild('BUILDING'), pending]), 'prj_fixture', own, { wait: clock.wait, now: clock.now }),
      { message: 'Another Vercel production deployment is in progress' })
    assert.equal(clock.waits(), 0)
  }
})

const releaseBuild = (uid, releaseSha, created, readyState = 'READY') => ({ uid, readyState, created, meta: { releaseSha } })
test('the Vercel rollback target is the last release when a Git build holds the domain (VR-1)', () => {
  const lastRelease = releaseBuild('dpl_last', 'd'.repeat(40), 3)
  const deployments = [gitBuild('READY'), releaseBuild('dpl_this_failed', own, 5), releaseBuild('dpl_broken', 'e'.repeat(40), 4, 'ERROR'),
    lastRelease, releaseBuild('dpl_older', 'f'.repeat(40), 1)]
  const prior = { id: 'dpl_git', readyState: 'READY', meta: { githubCommitSha: own } }
  assert.equal(vercelRollbackTarget(prior, deployments, 'd'.repeat(40)), lastRelease)
  const released = { id: 'dpl_prior', readyState: 'READY', meta: { releaseSha: 'd'.repeat(40) } }
  assert.equal(vercelRollbackTarget(released, deployments, 'd'.repeat(40)), released)
  assert.equal(vercelRollbackTarget(prior, [gitBuild('READY')], 'd'.repeat(40)), undefined)
  assert.equal(vercelRollbackTarget(prior, deployments, 'e'.repeat(40)), undefined, 'an ERROR deployment of the Render commit is no target')
})

test('a failed and rolled-back release is never the recovery target; the Render commit decides (VR-1a)', () => {
  const good = releaseBuild('dpl_good', '1'.repeat(40), 1)
  const failed = releaseBuild('dpl_failed', '2'.repeat(40), 2)
  const prior = { id: 'dpl_git', readyState: 'READY', meta: { githubCommitSha: own } }
  assert.equal(vercelRollbackTarget(prior, [gitBuild('READY'), failed, good], '1'.repeat(40)), good)
})

test('with no release of the Render commit, a Git build of that same commit holding the domain is kept (VR-1d)', () => {
  const render = 'b'.repeat(40)
  // 10 Dec: a release failed after Render went live, and Vercel's Git build of that commit held the domain.
  const paired = { id: 'dpl_git_live', readyState: 'READY', meta: { githubCommitSha: render } }
  assert.equal(vercelRollbackTarget(paired, [gitBuild('READY'), releaseBuild('dpl_failed', '2'.repeat(40), 2)], render), paired)
  const release = releaseBuild('dpl_release', render, 1)
  assert.equal(vercelRollbackTarget(paired, [release], render), release, 'a release deployment of the Render commit still comes first')
  assert.equal(vercelRollbackTarget({ ...paired, meta: { githubCommitSha: own } }, [], render), undefined, 'a Git build of another commit is never kept')
})

test('recovery after a failed promotion over a Git build restores the last release, not the Git build (VR-1)', () => {
  const git = { id: 'dpl_git' }, last = { uid: 'dpl_last' }, candidate = { id: 'dpl_candidate' }
  // Failed after promotion: the candidate is live.
  assert.equal(vercelRecovery({ live: candidate, candidate, prior: git, target: last, promotionMayBePending: false }), 'dpl_last')
  // Failed before promotion: the Git build of the new commit is still live, so it goes too.
  assert.equal(vercelRecovery({ live: git, candidate, prior: git, target: last, promotionMayBePending: false }), 'dpl_last')
  // A normal release: nothing to undo before promotion, the prior release after it.
  const prior = { id: 'dpl_prior' }
  assert.equal(vercelRecovery({ live: prior, candidate, prior, target: prior, promotionMayBePending: false }), null)
  assert.equal(vercelRecovery({ live: candidate, candidate, prior, target: prior, promotionMayBePending: false }), 'dpl_prior')
  assert.throws(() => vercelRecovery({ live: { id: 'dpl_other' }, candidate, prior: git, target: last, promotionMayBePending: false }),
    { message: 'Unknown frontend revision is live; stop automatic recovery' })
  assert.throws(() => vercelRecovery({ live: git, candidate, prior: git, target: last, promotionMayBePending: true }),
    { message: 'Vercel promotion may still be pending; verify dashboard status before rolling back Render' })
})

test('the API route sets its header from the per-request variable, and the build check refuses changes or resolved values', async () => {
  const value = 'Fixture0value0for0the0route0check0abcdefgh'
  const source = await readFile(new URL('../vercel.json', import.meta.url), 'utf8')
  assert.equal(apiRouteHeaderProblem(source, value), null)
  // The shape vercel build writes to .vercel/output/config.json (seen with the pinned CLI).
  const transform = { type: 'request.headers', op: 'set', target: { key: 'x-sks-origin-lock' }, args: '$ORIGIN_LOCK_SECRET', env: ['ORIGIN_LOCK_SECRET'] }
  const built = (change = {}, extra = []) => JSON.stringify({ version: 3, routes: [{ handle: 'filesystem' }, ...extra,
    { src: '^/api/(.*)$', dest: 'https://fixture.onrender.com/api/$1', transforms: [{ ...transform, ...change }] }] })
  assert.equal(apiRouteHeaderProblem(built(), value), null)
  assert.equal(apiRouteHeaderProblem(built(), ''), null)
  assert.equal(apiRouteHeaderProblem(built(), undefined), null)
  const changed = 'API route header transform changed'
  assert.equal(apiRouteHeaderProblem(built({ args: value }), value), changed)
  assert.equal(apiRouteHeaderProblem(built({ args: value }), ''), changed)
  assert.equal(apiRouteHeaderProblem(built({ op: 'append' }), value), changed)
  assert.equal(apiRouteHeaderProblem(built({ env: [] }), value), changed)
  assert.equal(apiRouteHeaderProblem(built({ target: { key: 'x-other' } }), value), changed)
  assert.equal(apiRouteHeaderProblem(built({ type: 'response.headers' }), value), changed)
  const noTransform = JSON.stringify({ routes: [{ src: '^/api/(.*)$', dest: 'https://fixture.onrender.com/api/$1' }] })
  assert.equal(apiRouteHeaderProblem(noTransform, value), changed)
  const twice = JSON.stringify({ routes: [{ src: '^/api/(.*)$', dest: 'https://fixture.onrender.com/api/$1', transforms: [transform, transform] }] })
  assert.equal(apiRouteHeaderProblem(twice, value), changed)
  assert.equal(apiRouteHeaderProblem(built({}, [{ src: '^/x$', headers: { 'x-leak': value } }]), value), 'resolved value in the build output')
  assert.equal(apiRouteHeaderProblem(built({}, [{ src: '^/v2/(.*)$', dest: 'https://other.example/api/$1' }]), value), 'expected one API route, found 2')
  assert.equal(apiRouteHeaderProblem('{"routes":[]}', value), 'expected one API route, found 0')
  assert.equal(apiRouteHeaderProblem('{"version":3}', value), 'expected one API route, found 0')
  assert.equal(apiRouteHeaderProblem('not json', value), 'config unreadable')
  for (const reason of [apiRouteHeaderProblem(built({ args: value }), value), apiRouteHeaderProblem(built({}, [{ src: value }]), value)]) {
    assert.ok(!reason.includes(value), 'the reason never carries the value')
  }
})

test('the release timing notice holds stage names and whole seconds only, one line for the run', () => {
  let clock = 1_000
  const timer = stageTimer(() => clock)
  timer.start()
  clock += 44_600
  timer.lap('vercel_pull_build_scan')
  clock += 5_000
  timer.start()
  clock += 121_400
  timer.lap('render_deploy_wait')
  clock += 30_000
  timer.lap('staged_upload')
  assert.equal(timer.line(), 'vercel_pull_build_scan 45s | render_deploy_wait 121s | staged_upload 30s')
  assert.equal(annotation('notice', 'Release timing', timer.line()),
    '::notice title=Release timing::vercel_pull_build_scan 45s | render_deploy_wait 121s | staged_upload 30s')
  assert.equal(stageTimer(() => 0).line(), '')
})

test('a red run on GitHub names each failed test in one public line, and a green one prints nothing', async () => {
  const fail = (name, error) => ({ type: 'test:fail', data: { name, file: 'server/a.test.mjs', line: 7, details: { error } } })
  const lines = events => Array.fromAsync(failedTests(events))
  assert.deepEqual(await lines([{ type: 'test:pass', data: { name: 'good' } }]), [])
  assert.deepEqual(await lines([fail('limits: 5, then stop', { failureType: 'testCodeFailure', cause: new Error('50% of\n10') }), fail('the group', { failureType: 'subtestsFailed' })]),
    ['::error title=Failed test%3A limits%3A 5%2C then stop::50%25 of%0A10%0Aserver/a.test.mjs:7\n'])
})
