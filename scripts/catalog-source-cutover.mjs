const repository = 'iamh2s/Srikanagadharasweets'
const branch = 'refs/heads/codex/catalog-source-cutover'
const priorSha = '2e242b374bea081424a4d2b3a5f80902bf65c0b0'
const approvedSha = '6e9645596e4984754c2c8878845de68f2ebb7775'
const backend = 'https://srikanagadharasweets.onrender.com'
const { GITHUB_REPOSITORY, GITHUB_REF, GITHUB_ACTOR, RENDER_API_KEY, RENDER_SERVICE_ID, CATALOG_OPERATION } = process.env
const allowed = ['catalog-source-set', 'catalog-source-status', 'catalog-source-restore-bundled', 'catalog-source-restore-unset']
const assert = (condition, message) => { if (!condition) throw Error(message) }
assert(GITHUB_REPOSITORY === repository && GITHUB_REF === branch && GITHUB_ACTOR === 'iamh2s' &&
  process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && allowed.includes(CATALOG_OPERATION), 'Unexpected catalog operation context.')
assert(RENDER_API_KEY && /^srv-[a-z0-9-]+$/.test(RENDER_SERVICE_ID ?? ''), 'Render credentials are unavailable.')
const serviceUrl = 'https://api.render.com/v1/services/' + RENDER_SERVICE_ID
const pending = new Set(['created', 'queued', 'build_in_progress', 'pre_deploy_in_progress', 'update_in_progress'])
const flag = '/env-vars/CATALOG_SOURCE'
async function request(path, method = 'GET', payload, allowMissing = false) {
  const response = await fetch(serviceUrl + path, {
    method, redirect:'error', signal:AbortSignal.timeout(20000),
    headers:{ Authorization:'Bearer ' + RENDER_API_KEY, Accept:'application/json',
      ...(payload === undefined ? {} : {'Content-Type':'application/json'}) },
    body:payload === undefined ? undefined : JSON.stringify(payload),
  }).catch(() => { throw Error('Render API network request failed.') })
  if (response.status === 404 && allowMissing) return null
  assert(response.ok, 'Render API ' + method + ' returned HTTP ' + response.status)
  const body = await response.text()
  if (!body) return null
  try { return JSON.parse(body) } catch { throw Error('Render API returned an invalid response.') }
}
async function source() {
  const config = await request(flag, 'GET', undefined, true)
  const value = config?.envVar?.value ?? config?.value
  assert(config === null || ['bundled','postgres'].includes(value), 'Unexpected existing catalog setting.')
  return value ?? 'unset'
}
async function deployments() {
  const items = await request('/deploys?limit=30')
  assert(Array.isArray(items), 'Invalid Render deployment list.')
  const live = items.find(item => item.deploy.status === 'live')?.deploy
  assert([priorSha, approvedSha].includes(live?.commit?.id), 'Unexpected Render revision.')
  return { live, hasPending:items.some(item => pending.has(item.deploy.status)) }
}
const service = await request('')
assert(service.branch === 'main' && service.type === 'web_service' &&
  service.repo?.replace(/\.git\/?$/, '').replace(/\/$/, '').toLowerCase() === ('https://github.com/' + repository).toLowerCase() &&
  service.serviceDetails?.url?.replace(/\/$/, '') === backend, 'Render credentials identify a different target.')
function autoDeployMode(settings) {
  if (['off','commit','checksPass'].includes(settings.autoDeployTrigger)) return settings.autoDeployTrigger
  if (settings.autoDeploy === 'no') return 'off'
  if (settings.autoDeploy === 'yes') return 'commit'
  return 'unknown'
}
const autoDeploy = autoDeployMode(service)
const before = await source()
const { live, hasPending } = await deployments()
console.log(JSON.stringify({ operation: CATALOG_OPERATION, liveCommit: live.commit.id, pending:hasPending, source:before, renderAutoDeploy:autoDeploy }))
if (CATALOG_OPERATION === 'catalog-source-set') {
  assert(live.commit.id === priorSha && !hasPending, 'The expected existing deployment is not idle.')
  const ready = await fetch(backend + '/health/ready',{ signal:AbortSignal.timeout(25000) }).catch(() => null)
  assert(ready?.ok && (await ready.json()).status === 'ready', 'Current Render readiness failed.')
  assert(autoDeploy !== 'unknown', 'Render auto-deploy state is unknown.')
  if (autoDeploy !== 'off') {
    await request('', 'PATCH', {autoDeployTrigger:'off'})
    assert(autoDeployMode(await request('')) === 'off', 'Independent Render deployments must be disabled.')
    console.log(JSON.stringify({ previousRenderAutoDeploy:autoDeploy, desiredRenderAutoDeploy:'off' }))
    assert(!(await deployments()).hasPending, 'A Render deployment started unexpectedly.')
  }
  if (before !== 'postgres') await request(flag, 'PUT', {value:'postgres'})
  assert(await source() === 'postgres', 'Render catalog setting did not update.')
  const after = await deployments()
  assert(after.live.id === live.id && !after.hasPending, 'A Render deployment started unexpectedly.')
  console.log(JSON.stringify({ previousCatalogSource:before, desiredCatalogSource:'postgres', deploymentStarted:false }))
} else if (CATALOG_OPERATION !== 'catalog-source-status') {
  assert(!hasPending, 'Wait for the in-progress deployment or rollback before restoring settings.')
  const restore = CATALOG_OPERATION === 'catalog-source-restore-unset' ? 'unset' : 'bundled'
  if (restore === 'unset') {
    if (before !== 'unset') await request(flag, 'DELETE', undefined, true)
  } else if (before !== restore) await request(flag, 'PUT', {value:restore})
  assert(await source() === restore, 'Render did not restore its catalog setting.')
  console.log(JSON.stringify({ restoredCatalogSource:restore }))
}
