const { RENDER_API_KEY: token, RENDER_SERVICE_ID: serviceId, INSPECT_SHA: sha } = process.env
if (!token || !/^srv-[a-z0-9-]+$/i.test(serviceId ?? '') || !/^[0-9a-f]{40}$/.test(sha ?? '')) {
  throw new Error('Render diagnostic configuration is incomplete.')
}
async function read(path, query) {
  const url = new URL(path, 'https://api.render.com')
  if (query) url.search = new URLSearchParams(query)
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000), headers: { Authorization: 'Bearer ' + token } })
  if (!response.ok) return { apiStatus: response.status }
  return response.json()
}
const servicePath = '/v1/services/' + serviceId
const [service, list] = await Promise.all([read(servicePath), read(servicePath + '/deploys', { limit: '15' })])
if (!Array.isArray(list) || service.id !== serviceId ||
    service.serviceDetails?.url?.replace(/\/$/, '') !== 'https://srikanagadharasweets.onrender.com') {
  throw new Error('Render service metadata unavailable. HTTP ' + (service.apiStatus ?? list.apiStatus ?? '200'))
}
const deploys = list.map(item => item.deploy)
const failed = deploys.find(item => item?.commit?.id === sha)
const live = deploys.find(item => item?.status === 'live')
const allowedStates = new Set(['created', 'queued', 'build_in_progress', 'pre_deploy_in_progress', 'update_in_progress', 'live',
  'deactivated', 'build_failed', 'pre_deploy_failed', 'update_failed', 'canceled'])
const renderDetails = service.serviceDetails
const commands = renderDetails.envSpecificDetails ?? renderDetails
const status = allowedStates.has(failed?.status) ? failed.status : 'unavailable'
console.log(JSON.stringify({
  diagnostic: 'render_deploy', status,
  previousLiveSha: /^[0-9a-f]{40}$/.test(live?.commit?.id ?? '') ? live.commit.id : null,
  migratesDuringBuild: /npm run db:migrate|prisma migrate deploy/.test(commands.buildCommand ?? ''),
  migratesDuringPreDeploy: /npm run db:migrate|prisma migrate deploy/.test(commands.preDeployCommand ?? renderDetails.preDeployCommand ?? ''),
  migratesDuringStartup: /npm run db:migrate|prisma migrate deploy/.test(commands.startCommand ?? ''),
  startsApi: /npm run start:api|server\/dist\/server\/index/.test(commands.startCommand ?? ''),
  correctHealthPath: renderDetails.healthCheckPath === '/health/ready',
}))
if (!failed) process.exit(0)
const ownerId = service.ownerId ?? service.owner?.id
if (typeof ownerId !== 'string') {
  console.log(JSON.stringify({ diagnostic: 'render_logs', outcome: 'workspace metadata unavailable' }))
  process.exit(0)
}
const signals = new Map()
const fingerprint = [
  ['migration started', /Applying migration .20261205000100_multiple_super_admins/i],
  ['migrations completed', /All migrations have been successfully applied|No pending migrations/i],
  ['migration failure', /\bP(?:3005|3009|3014|3018)\b/],
  ['database connectivity or authentication', /\bP(?:1000|1001|1002|1003|1010|1011|1017)\b/],
  ['Redis unavailable', /redis_connection_(?:error|closed|timeout)|redis.{0,80}(?:ECONNREFUSED|ENOTFOUND)/i],
  ['database schema missing', /column.{0,100} does not exist|relation.{0,100} does not exist|\bP202[12]\b/i],
  ['DDL permission denied', /permission denied for (?:schema|table|sequence)|must be owner of (?:table|relation|sequence)|insufficient_privilege|\b42501\b/i],
  ['SQL constraint conflict', /already exists|violates check constraint|duplicate key value|\b23(?:505|514)\b/i],
  ['database lock timeout', /could not obtain lock|canceling statement due to lock timeout|\b55P03\b/i],
  ['health check timeout', /health check.{0,80}(?:failed|timed out)|no open ports detected|port scan timeout/i],
  ['npm dependency installation', /npm (?:ERR!|error).{0,75}(?:ERESOLVE|EBADENGINE|E401|E403|E404|ECONNRESET|ETIMEDOUT)/i],
  ['compiler error', /\berror TS\d{4}\b/],
  ['out of memory or disk', /out of memory|JavaScript heap|ENOSPC|Killed\b/i],
  ['startup command launched', /Running .{0,15}npm run start:api|> kanagadhara-sweets@.+ start:api/i],
  ['invalid runtime configuration', /Invalid server configuration/],
  ['commit checkout', /Checking out commit/],
]
const results = await Promise.all(['build', 'app'].map(type => read('/v1/logs', {
  ownerId, resource: serviceId, type, direction: 'backward', limit: '100',
  startTime: new Date(Date.parse(failed.startedAt ?? failed.createdAt) - 15000).toISOString(),
  endTime: new Date(Math.min(Date.now(), Date.parse(failed.finishedAt ?? new Date().toISOString()) + 25000)).toISOString(),
})))
for (const [index, result] of results.entries()) {
  const lines = Array.isArray(result.logs) ? result.logs : Array.isArray(result) ? result : []
  let readiness
  for (const line of lines) {
    const message = line.message ?? line.log?.message ?? ''
    if (typeof message !== 'string') continue
    for (const [label, pattern] of fingerprint) if (pattern.test(message)) signals.set(label, (signals.get(label) ?? 0) + 1)
    try {
      const parsed = JSON.parse(message)
      if (!readiness && parsed.event === 'foundation_readiness') {
        readiness = { postgresReady: parsed.postgresReady === true, redisReady: parsed.redisReady === true }
      }
    } catch { }
  }
  console.log(JSON.stringify({ diagnostic: 'render_logs', source: index === 0 ? 'build' : 'app', http: result.apiStatus ?? 200,
    count: lines.length, more: result.hasMore === true, readiness }))
}
console.log(JSON.stringify({ diagnostic: 'render_signals', signals: Object.fromEntries(signals) }))
