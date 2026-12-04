// Read-only workflow diagnostic. Keep provider credentials confined to api.vercel.com.
const { VERCEL_ORG_ID, VERCEL_PROJECT_ID, VERCEL_TOKEN, INSPECT_SHA } = process.env
if (!/^[0-9a-f]{40}$/.test(INSPECT_SHA ?? '') || !VERCEL_ORG_ID || !VERCEL_PROJECT_ID || !VERCEL_TOKEN) {
  throw new Error('Provide the full tested SHA and the configured Vercel repository secrets.')
}

async function metadata(path, query = {}) {
  const url = new URL(path, 'https://api.vercel.com')
  if (VERCEL_ORG_ID.startsWith('team_')) url.searchParams.set('teamId', VERCEL_ORG_ID)
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: { Authorization: 'Bearer ' + VERCEL_TOKEN } })
  if (!response.ok) throw new Error('Vercel metadata HTTP ' + response.status)
  return response.json()
}

const list = await metadata('/v6/deployments', { projectId: VERCEL_PROJECT_ID, target: 'production', limit: '100' })
const match = list.deployments.find(item => item.meta?.releaseSha === INSPECT_SHA && (item.readyState ?? item.state) === 'READY')
if (!match || !/^dpl_[a-z0-9]+$/i.test(match.uid ?? match.id)) throw new Error('No matching ready deployment in this project.')
const selected = await metadata('/v13/deployments/' + (match.uid ?? match.id))
if (selected.projectId !== VERCEL_PROJECT_ID || selected.meta?.releaseSha !== INSPECT_SHA || selected.target !== 'production' ||
    !/^[a-z0-9-]+\.vercel\.app$/.test(selected.url)) throw new Error('Deployment verification failed.')
const [live, project] = await Promise.all([
  metadata('/v13/deployments/srikanagadharasweets.vercel.app'),
  metadata('/v9/projects/' + encodeURIComponent(VERCEL_PROJECT_ID), { rollbackInfo: 'true' }),
])
if (live.projectId !== VERCEL_PROJECT_ID || project.id !== VERCEL_PROJECT_ID) throw new Error('Production project mismatch.')
const last = project.lastAliasRequest
const states = ['failed', 'in-progress', 'pending', 'skipped', 'succeeded']
if (last && !states.includes(last.jobStatus)) throw new Error('Unknown Vercel promotion state.')
console.log('Vercel alias matches inspected deployment: ' + (live.id === selected.id))
console.log('Vercel last alias request: ' + (last?.jobStatus ?? 'none') +
  ', targets inspected deployment: ' + (last?.toDeploymentId === selected.id))
console.log('Vercel production commit: ' + ([live.meta?.releaseSha, live.meta?.githubCommitSha]
  .find(value => /^[0-9a-f]{40}$/.test(value ?? '')) ?? 'unavailable'))
const origin = 'https://' + selected.url
console.log('Verified staged hostname ' + selected.url)
const page = await fetch(origin + '/adminofkanagadhara', { redirect: 'manual', signal: AbortSignal.timeout(20000) })
const location = page.headers.get('location')
let redirect = 'none'
if (location) {
  const destination = new URL(location, origin)
  redirect = destination.origin === 'https://vercel.com' && ['/sso-api', '/login'].includes(destination.pathname)
    ? 'Vercel authentication ' + destination.pathname
    : destination.origin === origin ? 'same-origin' : 'other-origin'
}
console.log('Staged administrator document HTTP ' + page.status + ', redirect ' + redirect)
await page.body?.cancel()
