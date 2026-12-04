
const { RENDER_API_KEY: token, RENDER_SERVICE_ID: serviceId } = process.env
if (!token || !/^srv-[a-z0-9-]+$/.test(serviceId ?? '')) throw Error('Render credentials unavailable')
const origin = 'https://api.render.com'
async function render(path, optional = false) {
  const r = await fetch(origin + '/v1' + path, { redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' } })
  if (r.status === 404 && optional) return null
  if (!r.ok) throw Error('Render preflight HTTP ' + r.status)
  return r.json()
}
const service = await render('/services/' + serviceId)
if (service.branch !== 'main' || service.serviceDetails?.url?.replace(/\/$/, '') !== 'https://srikanagadharasweets.onrender.com' ||
  service.repo?.replace(/\.git$/, '').toLowerCase() !== 'https://github.com/iamh2s/srikanagadharasweets') throw Error('Render service mismatch')
const details = service.serviceDetails
const commands = [details.envSpecificDetails?.buildCommand, details.envSpecificDetails?.startCommand,
  details.envSpecificDetails?.preDeployCommand, details.preDeployCommand, details.buildCommand, details.startCommand]
const config = await render('/services/' + serviceId + '/env-vars?limit=100')
const env = new Map(config.map(row => [row.envVar.key, row.envVar.value]))
const database = URL.parse(env.get('DATABASE_URL') ?? '')
const direct = URL.parse(env.get('DIRECT_URL') ?? '')
const host = database?.hostname ?? ''
const match = /^(dpg-[a-z0-9]+)(?:-[a-z0-9]+)?(?:\.|$)/.exec(host)
const live = (await render('/services/' + serviceId + '/deploys?limit=10')).map(entry => entry.deploy).find(entry => entry.status === 'live')
console.log(JSON.stringify({ sourceBundled: !env.get('CATALOG_SOURCE') || env.get('CATALOG_SOURCE') === 'bundled',
  adminEnabled: env.get('POSTGRES_ADMIN_ENABLED') === '1', redisConfigured: Boolean(env.get('REDIS_URL')),
  databaseConfigured: Boolean(database), managedPostgres: Boolean(match), externalHost: host.includes('.'),
  separateDirect: Boolean(direct && (direct.hostname !== database?.hostname || direct.pathname !== database?.pathname)),
  migrationCommandConfigured: commands.some(command => /prisma migrate deploy|npm (?:run )?db:migrate/.test(command ?? '')),
  supportedPlan: ['free','starter','standard','pro','proPlus'].includes(details.plan) ? details.plan : 'other',
  backendSha: /^[a-f0-9]{40}$/.test(live?.commit?.id ?? '') ? live.commit.id : null }))
if (match) {
  const databaseId = host.split('.')[0]
  let db = await render('/postgres/' + databaseId, true)
  if (!db && databaseId !== match[1]) db = await render('/postgres/' + match[1], true)
  const connections = db && await render('/postgres/' + db.id + '/connection-info', true)
  const url = URL.parse(connections?.externalConnectionString ?? connections?.externalConnectionUrl ?? '')
  const region = ['frankfurt', 'oregon', 'ohio', 'singapore', 'virginia'].find(value => url?.hostname === host + '.' + value + '-postgres.render.com')
  console.log(JSON.stringify({ externalRegion: region ?? null, databaseMatched: Boolean(db), plan: ['free','starter','standard','pro','proPlus','basic-256mb','basic-1gb'].includes(db?.plan) ? db.plan : 'other',
    externalConnectionAvailable: Boolean(connections?.externalConnectionString ?? connections?.externalConnectionUrl),
    earliestRecoveryTimeAvailable: Boolean(db?.earliestRecoveryTime) }))
}

const approved = '2e242b374bea081424a4d2b3a5f80902bf65c0b0'
const baseline = '9d2b86b120b9f5cee7b399f664aab95c5a0dd359'
if (process.env.INSPECT_SHA !== approved || !process.env.RELEASE_GITHUB_TOKEN || live?.commit?.id !== baseline ||
    !database || !match || !env.get('REDIS_URL') || (env.get('CATALOG_SOURCE') ?? 'bundled') !== 'bundled' ||
    env.get('LOCAL_FIREBASE_ADMIN') === '1' || env.get('ORDER_TEST_DATA') === '1' || env.get('PAYMENT_TEST_DATA') === '1' ||
    !(service.autoDeployTrigger === 'off' || (service.autoDeployTrigger === undefined && service.autoDeploy === 'no')) ||
    !commands.some(command => /prisma migrate deploy|npm (?:run )?db:migrate/.test(command ?? ''))) {
  throw Error('Render release preconditions changed')
}
const repo = 'https://api.github.com/repos/iamh2s/Srikanagadharasweets'
async function head(branch) {
  const response = await fetch(repo + '/git/ref/heads/' + branch, { redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Bearer ' + process.env.RELEASE_GITHUB_TOKEN } })
  if (!response.ok) throw Error('GitHub release check HTTP ' + response.status)
  return (await response.json()).object?.sha
}
if (await head('main') !== baseline || await head('codex/production-admin-workspace') !== approved) {
  throw Error('GitHub approved revision changed')
}
const pending = (await render('/services/' + serviceId + '/deploys?limit=10')).map(entry => entry.deploy)
  .some(item => ['created','queued','build_in_progress','pre_deploy_in_progress','update_in_progress'].includes(item.status))
if (pending) throw Error('Render already has a deployment in progress')
if (env.get('POSTGRES_ADMIN_ENABLED') !== '1') {
  const update = await fetch(origin + '/v1/services/' + serviceId + '/env-vars/POSTGRES_ADMIN_ENABLED', {
    method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: '1' }),
  })
  if (!update.ok) throw Error('Render dashboard configuration HTTP ' + update.status)
  await update.body?.cancel()
}
const verified = await render('/services/' + serviceId + '/env-vars?limit=100')
if (!verified.some(item => item.envVar.key === 'POSTGRES_ADMIN_ENABLED' && item.envVar.value === '1')) {
  throw Error('Render dashboard flag could not be verified')
}
console.log('Render dashboard flag verified for the next deployment')
