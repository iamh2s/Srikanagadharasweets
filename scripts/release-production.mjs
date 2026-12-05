import { execFile, execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEnv, promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'

const execute = promisify(execFile)
const repository = 'iamh2s/Srikanagadharasweets'
const renderOrigin = 'https://srikanagadharasweets.onrender.com'
const storefront = 'https://srikanagadharasweets.vercel.app'
const storefrontHost = new URL(storefront).hostname
const catalogBranch = 'refs/heads/codex/redeploy-postgres-catalog'
const approvedCatalogSha = 'e0b33b0340e90902dc5ac25c29931e544a35b902'
const catalogFlag = '/env-vars/CATALOG_SOURCE'
const renderPending = new Set(['created', 'queued', 'build_in_progress', 'pre_deploy_in_progress', 'update_in_progress'])
const vercelPending = new Set(['QUEUED', 'INITIALIZING', 'BUILDING'])
const secretNames = ['RENDER_API_KEY', 'RENDER_SERVICE_ID', 'VERCEL_TOKEN', 'VERCEL_ORG_ID', 'VERCEL_PROJECT_ID']

class ReleaseError extends Error {}
class PromotionRejected extends ReleaseError {}

export async function requestPromotion(url, token) {
  let response
  try {
    response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' } })
  } catch { throw new ReleaseError('Vercel promotion request outcome is unknown') }
  if ([201, 202].includes(response.status)) {
    await response.body?.cancel()
    return
  }
  const body = await response.json().catch(() => null)
  const decisions = ['forbidden', 'unauthorized', 'not_found', 'invalid_request', 'conflict', 'deployment_not_ready',
    'deployment_already_promoted', 'plan_not_supported', 'payment_required', 'missing_permission']
  const code = decisions.includes(body?.error?.code) ? ' (' + body.error.code + ')' : ''
  const providerText = String(body?.error?.message ?? '')
  const reason = /upgrade|paid plan|pro plan/i.test(providerText) ? ' Plan restriction.'
    : /permission|not authorized|access denied/i.test(providerText) ? ' Provider permission denied.'
    : /auto.assign|auto.promot/i.test(providerText) ? ' Review production domain assignment settings.' : ''
  const message = 'Vercel promotion HTTP ' + response.status + code + '.' + reason
  if ([400, 401, 402, 403, 404, 410, 422].includes(response.status)) throw new PromotionRejected(message)
  throw new ReleaseError(message)
}

const requireCondition = (condition, message) => { if (!condition) throw new ReleaseError(message) }
const describe = error => error instanceof ReleaseError ? error.message : 'Unexpected release error. Inspect the failed step.'
const fullSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
const deploymentId = deployment => deployment.id ?? deployment.uid

async function read(url, { label, token, method = 'GET', body, acceptEmpty = false } = {}) {
  let response
  try {
    response = await fetch(url, {
      method, redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { Accept: 'application/json', ...(token && { Authorization: 'Bearer ' + token }),
        ...(body && { 'Content-Type': 'application/json' }) },
      body: body ? JSON.stringify(body) : undefined,
    })
  } catch {
    throw new ReleaseError(label + ' network request failed')
  }
  requireCondition(response.ok, label + ' returned HTTP ' + response.status)
  try {
    if (!acceptEmpty) return await response.json()
    const text = await response.text()
    return text ? JSON.parse(text) : null
  } catch { throw new ReleaseError(label + ' returned an invalid response') }
}

async function until(label, timeout, action) {
  const deadline = Date.now() + timeout
  do {
    const result = await action()
    if (result) return result
    await sleep(6000)
  } while (Date.now() < deadline)
  throw new ReleaseError(label + ' timed out')
}

function checkoutSha() {
  return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
}

function migrationsCompatible(previous, current) {
  try {
    execFileSync('git', ['diff', '--quiet', previous, current, '--', 'server/prisma/migrations'], { stdio: 'ignore' })
    return fullSha(previous)
  } catch { return false }
}

function stagedProtection(page, target) {
  if (page.headers.get('server')?.toLowerCase() !== 'vercel') return false
  if ([401, 403].includes(page.status)) return true
  if (page.status !== 302) return false
  try {
    const location = new URL(page.headers.get('location'))
    return location.origin === 'https://vercel.com' && location.pathname === '/sso-api' &&
      !location.username && !location.password && location.searchParams.get('url') === target
  } catch { return false }
}

export async function smoke(origin, { staged = false } = {}) {
  const target = origin + '/adminofkanagadhara'
  let page
  try { page = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(20_000) }) }
  catch { throw new ReleaseError('Storefront admin document network request failed') }
  await page.body?.cancel()
  if (staged && stagedProtection(page, target)) {
    console.log('Staged Vercel URL is protected. Production smoke checks will run after promotion.')
    return
  }
  requireCondition(page.status === 200 && page.headers.get('content-type')?.includes('text/html'), 'Storefront admin document unavailable, HTTP ' + page.status)
  requireCondition(page.headers.get('content-security-policy')?.includes("frame-ancestors 'none'"), 'Storefront security policy missing')
  const [catalog, offers, captcha, session] = await Promise.all([
    read(origin + '/api/v1/products', { label: 'Products proxy' }),
    read(origin + '/api/v1/special-offers', { label: 'Offers proxy' }),
    read(origin + '/api/v1/auth/captcha', { label: 'CAPTCHA proxy' }),
    read(origin + '/api/v1/auth/me', { label: 'Guest session proxy' }),
  ])
  requireCondition(Array.isArray(catalog.data), 'Products proxy did not return catalog data')
  requireCondition(Array.isArray(offers.data), 'Offers proxy did not return offer data')
  requireCondition(typeof captcha.data?.siteKey === 'string' && captcha.data.siteKey.length > 0, 'CAPTCHA proxy is unavailable')
  requireCondition(session.data === null, 'Guest session response was unexpected')
}

export async function inspectCatalog(origin) {
  const [products, categories] = await Promise.all([
    read(origin + '/api/v1/products?limit=50', { label: 'Public product catalog' }),
    read(origin + '/api/v1/categories', { label: 'Public catalog categories' }),
  ])
  requireCondition(Array.isArray(products.data) && products.data.length > 0 && products.nextCursor === null &&
    Array.isArray(categories.data) && categories.data.length > 0, 'Unable to verify every public catalog item')
  const groups = new Set(categories.data.map(category => category.slug))
  const prices = new Map()
  for (const item of products.data) {
    requireCondition(Number.isSafeInteger(item.id) && groups.has(item.categorySlug) &&
      typeof item.image === 'string' && item.image && Array.isArray(item.variants) &&
      item.variants.length === 3 && new Set(item.variants.map(variant => variant.weight)).size === 3,
      'A public catalog product is incomplete')
    for (const variant of item.variants) {
      requireCondition(typeof variant.sku === 'string' && !prices.has(variant.sku) &&
        ['250g','500g','1kg'].includes(variant.weight) && Number.isSafeInteger(variant.pricePaise) && variant.pricePaise > 0,
        'A public catalog variant is invalid')
      prices.set(variant.sku, variant.pricePaise)
    }
  }
  const mysore = products.data.find(product => product.slug === 'mysore-pak')
  const price = mysore?.variants.find(variant => variant.weight === '250g')?.pricePaise
  requireCondition(Number.isSafeInteger(price), 'The public Mysore Pak price is missing')
  return { count: products.data.length, groups, prices, price }
}

export function verifyCatalog(snapshot, baseline, price) {
  requireCondition(snapshot.price === price, 'The live Mysore Pak price does not match the approved catalog')
  requireCondition([...baseline.prices.keys()].every(sku => snapshot.prices.has(sku)) &&
    [...baseline.groups].every(slug => snapshot.groups.has(slug)), 'Existing catalog products or categories disappeared')
}

async function main() {
  const env = process.env
  const catalogRedeploy = env.CATALOG_REDEPLOY === '1'
  const sha = catalogRedeploy ? approvedCatalogSha : env.GITHUB_SHA
  const missing = secretNames.filter(key => !env[key])
  requireCondition(missing.length === 0, 'Missing GitHub Actions secrets: ' + missing.join(', '))
  requireCondition(env.GITHUB_ACTIONS === 'true' && env.GITHUB_REPOSITORY === repository &&
    (catalogRedeploy ? env.GITHUB_REF === catalogBranch && env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_ACTOR === 'iamh2s'
      : env.GITHUB_REF === 'refs/heads/main') && fullSha(sha) && checkoutSha() === sha,
    'Release checkout is not the authorized tested main commit')
  requireCondition(/^srv-[a-z0-9-]+$/i.test(env.RENDER_SERVICE_ID), 'Invalid Render service ID')
  requireCondition(/^prj_[a-z0-9]+$/i.test(env.VERCEL_PROJECT_ID), 'Invalid Vercel project ID')
  requireCondition(/^(?:team_|user_)?[a-z0-9]+$/i.test(env.VERCEL_ORG_ID), 'Invalid Vercel organization ID')

  const renderBase = 'https://api.render.com/v1/services/' + env.RENDER_SERVICE_ID
  const render = (path, method = 'GET', body) => read(renderBase + path, {
    label: 'Render ' + method + (path.startsWith('/deploys') ? ' deploy' : path === '/rollback' ? ' rollback' : ' service'),
    token: env.RENDER_API_KEY, method, body, acceptEmpty: path === catalogFlag && method === 'PUT',
  })
  const catalogSetting = async () => {
    const setting = await render(catalogFlag)
    return setting?.envVar?.value ?? setting?.value
  }
  const vercelUrl = (path, query = {}) => {
    const url = new URL(path, 'https://api.vercel.com')
    if (env.VERCEL_ORG_ID.startsWith('team_')) url.searchParams.set('teamId', env.VERCEL_ORG_ID)
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
    return url
  }
  const vercel = (path, query) => read(vercelUrl(path, query), { label: 'Vercel deployment lookup', token: env.VERCEL_TOKEN })
  const vercelDeployment = async key => {
    const deploy = await vercel('/v13/deployments/' + encodeURIComponent(key))
    requireCondition(deploy.projectId === env.VERCEL_PROJECT_ID && /^dpl_[a-z0-9]+$/i.test(deploymentId(deploy)), 'Vercel deployment belongs to a different project')
    return deploy
  }
  const renderDeployments = async () => (await render('/deploys?limit=30')).map(item => item.deploy)
  const checkReady = () => until('Render foundation readiness', 120_000, async () => {
    try { return (await read(renderOrigin + '/health/ready', { label: 'Render readiness' })).status === 'ready' }
    catch { return false }
  })
  async function waitRender(id, expectedSha) {
    requireCondition(/^dep-[a-z0-9-]+$/i.test(id), 'Render supplied an invalid deployment ID')
    const deployment = await until('Render deploy', 900_000, async () => {
      const item = await render('/deploys/' + id)
      if (item.status === 'live') return item
      requireCondition(renderPending.has(item.status), 'Render deployment failed or ended before going live')
      return false
    })
    requireCondition(deployment.commit?.id === expectedSha, 'Render live commit differs from the expected commit')
    await checkReady()
    console.log('Render live commit and foundation readiness verified (PostgreSQL and Redis): ' + expectedSha)
  }
  const cliEnv = { ...env, VERCEL_TELEMETRY_DISABLED: '1', CI: '1' }
  delete cliEnv.RELEASE_GITHUB_TOKEN
  delete cliEnv.RENDER_API_KEY
  delete cliEnv.RENDER_SERVICE_ID
  delete cliEnv.VERCEL_TOKEN
  const cli = async (command, ...args) => {
    try {
      const result = await execute('npx', ['--yes', 'vercel@68.4.0', command, ...args, '--token', env.VERCEL_TOKEN], {
        env: cliEnv, timeout: 720_000, maxBuffer: 8 * 1024 * 1024,
      })
      return result.stdout.trim()
    } catch { throw new ReleaseError('Vercel CLI ' + command + ' failed. Review the project deployment event in Vercel.') }
  }
  const mainHead = () => read('https://api.github.com/repos/' + repository + '/git/ref/heads/main', { label: 'GitHub main lookup', token: env.RELEASE_GITHUB_TOKEN })
  if ((await mainHead()).object?.sha !== sha) {
    console.log('A newer push is on main. Skipping this older release.')
    return
  }

  const service = await render('')
  requireCondition(service.branch === 'main' && service.type === 'web_service' &&
    service.repo?.replace(/\.git\/?$/, '').replace(/\/$/, '').toLowerCase() === ('https://github.com/' + repository).toLowerCase() &&
    service.serviceDetails?.url?.replace(/\/$/, '') === renderOrigin, 'Render secret points to a different service or branch')
  if (service.autoDeployTrigger !== 'off' && !(service.autoDeployTrigger === undefined && service.autoDeploy === 'no')) {
    await render('', 'PATCH', { autoDeployTrigger: 'off' })
  }
  const renderSettings = await render('')
  requireCondition(renderSettings.autoDeployTrigger === 'off' ||
    (renderSettings.autoDeployTrigger === undefined && renderSettings.autoDeploy === 'no'), 'Render independent deploys are still enabled')
  console.log('Independent Render Git deployments are disabled')

  const project = await vercel('/v9/projects/' + env.VERCEL_PROJECT_ID, { rollbackInfo: 'true' })
  requireCondition(project.id === env.VERCEL_PROJECT_ID &&
    (!project.lastAliasRequest || ['failed', 'skipped', 'succeeded'].includes(project.lastAliasRequest.jobStatus)),
    'Vercel promotion or rollback is already in progress')
  const priorVercel = await vercelDeployment(storefrontHost)
  requireCondition(priorVercel.readyState === 'READY', 'Existing Vercel production deployment is not ready')
  const deployments = await vercel('/v6/deployments', { projectId: env.VERCEL_PROJECT_ID, target: 'production', limit: '30' })
  requireCondition(!deployments.deployments.some(d => vercelPending.has(d.readyState ?? d.state)), 'Another Vercel production deployment is in progress')
  const existing = catalogRedeploy ? undefined : deployments.deployments.find(d => d.meta?.releaseSha === sha && (d.readyState ?? d.state) === 'READY')

  if (catalogRedeploy || (priorVercel.meta?.releaseSha !== sha && !existing)) {
    await cli('pull', '--yes', '--environment=production')
    const settings = parseEnv(await readFile('.vercel/.env.production.local', 'utf8'))
    if (catalogRedeploy) requireCondition(settings.VITE_CATALOG_API_ENABLED !== '0', 'The production frontend has disabled public catalog API reads')
    const publicFirebaseKey = settings.VITE_FIREBASE_API_KEY
    requireCondition(/^AIza[0-9A-Za-z_-]{35}$/.test(publicFirebaseKey ?? '') &&
      ['VITE_FIREBASE_AUTH_DOMAIN', 'VITE_FIREBASE_PROJECT_ID', 'VITE_FIREBASE_APP_ID'].every(name => settings[name]),
      'Vercel production Firebase web configuration is incomplete')
    await cli('build', '--prod')
    const scanDir = await mkdtemp(join(tmpdir(), 'sks-production-scan-'))
    const scanConfig = join(scanDir, 'gitleaks.toml')
    const scanReport = join(scanDir, 'report.json')
    try {
      // The generic detector also recognizes this exact value after the GCP rule excludes it.
      const policy = ['[extend]', 'useDefault = true', ...['gcp-api-key', 'generic-api-key'].flatMap(id => [
        '[[rules]]', 'id = "' + id + '"', '[[rules.allowlists]]', 'condition = "AND"', 'regexTarget = "secret"',
        'paths = ["(^|/)static/.*[.]js$"]', 'regexes = ["^' + publicFirebaseKey + '$"]',
      ])].join('\n')
      await writeFile(scanConfig, policy, { mode: 0o600 })
      await execute('docker', ['run', '--rm', '-v', process.cwd() + '/.vercel/output:/build:ro',
        '-v', scanDir + ':/audit', 'ghcr.io/gitleaks/gitleaks:v8.24.3',
        'dir', '--config=/audit/gitleaks.toml', '--report-format=json', '--report-path=/audit/report.json',
        '--redact=100', '/build'], { env: cliEnv, timeout: 120_000 })
    } catch (error) {
      const findings = await readFile(scanReport, 'utf8').then(JSON.parse).catch(() => null)
      if (Array.isArray(findings) && findings.length) {
        const categories = new Set(findings.map(({ RuleID, File }) => {
          const path = String(File).replace(/^\/?build\//, '')
          const area = /(^|\/)static\//.test(path) ? 'static' : /(^|\/)functions\//.test(path) ? 'functions'
            : ['builds.json', 'config.json', 'diagnostics/build-diagnostics.json'].includes(path) ? path : 'metadata'
          const ext = /\.(?:js|map|json|html|css|txt|env|log)$/.exec(path)?.[0] ?? 'other'
          return (/^[a-z0-9-]{1,60}$/.test(RuleID) ? RuleID : 'unknown') + '/' + area + '/' + ext
        }))
        throw new ReleaseError('Vercel artifact scan findings: ' + findings.length + ' (' + [...categories].join(', ') + ')')
      }
      const detail = String(error?.stderr ?? '')
      const cause = /permission denied/i.test(detail) ? 'permission denied'
        : /pull rate limit|toomanyrequests|manifest unknown/i.test(detail) ? 'scanner image unavailable'
        : /config.*(?:invalid|error)|failed to load config/i.test(detail) ? 'invalid scanner configuration'
        : error?.killed ? 'timeout' : 'scanner execution failed'
      throw new ReleaseError('Vercel production artifact scan stopped: ' + cause)
    } finally {
      await unlink(scanReport).catch(() => {})
      await unlink(scanConfig).catch(() => {})
      await rmdir(scanDir).catch(() => {})
    }
    console.log('Vercel production build prepared from the tested checkout')
  }

  if ((await mainHead()).object?.sha !== sha) {
    console.log('A newer push is on main. Skipping before deployment.')
    return
  }
  requireCondition(deploymentId(await vercelDeployment(storefrontHost)) === deploymentId(priorVercel),
    'Vercel production changed outside this release')

  const recentRender = await renderDeployments()
  const priorRender = recentRender.find(d => d.status === 'live')
  requireCondition(priorRender && fullSha(priorRender.commit?.id), 'No previous live Render commit available for recovery')
  const active = recentRender.filter(d => renderPending.has(d.status))
  requireCondition(active.length <= 1 && active.every(d => d.commit?.id === sha), 'Another Render deployment is already in progress')
  await checkReady()
  const backendChange = catalogRedeploy || priorRender.commit.id !== sha
  let baseline
  if (catalogRedeploy) {
    requireCondition(priorRender.commit.id === sha && priorVercel.meta?.releaseSha === sha && active.length === 0,
      'Both existing deployments must be idle on the approved commit')
    requireCondition(await catalogSetting() === 'bundled', 'The existing Render catalog setting differs from the approved cutover baseline')
    baseline = await inspectCatalog(renderOrigin)
    requireCondition(baseline.price === 18000, 'The bundled catalog price changed since preflight')
    console.log('Bundled catalog preflight verified')
  }
  let catalogSettingTouched = false
  let liveCatalog
  let candidate
  let promotionMayBePending = false
  try {
    if (catalogRedeploy) {
      catalogSettingTouched = true
      await render(catalogFlag, 'PUT', { value: 'postgres' })
      requireCondition(await catalogSetting() === 'postgres', 'Render did not save the PostgreSQL catalog setting')
      console.log('Render CATALOG_SOURCE switched to postgres')
    }
    const target = active[0] ?? (backendChange ? await render('/deploys', 'POST', { commitId: sha }) : priorRender)
    await waitRender(target.id, sha)
    if (catalogRedeploy) {
      requireCondition(target.id !== priorRender.id, 'Render did not create a fresh deployment')
      liveCatalog = await inspectCatalog(renderOrigin)
      verifyCatalog(liveCatalog, baseline, 15000)
      console.log('Render PostgreSQL catalog verified: ' + liveCatalog.count + ' products, ' + liveCatalog.prices.size + ' variants, Mysore Pak 250g INR 150')
    }
    if (!catalogRedeploy && priorVercel.meta?.releaseSha === sha) {
      await smoke(storefront)
      console.log('Verified release already live on both hosts')
      return
    }
    if (existing) {
      candidate = await vercelDeployment(deploymentId(existing))
    } else {
      const options = catalogRedeploy ? ['--force', '--meta', 'catalogSource=postgres'] : []
      const output = await cli('deploy', '--prod', '--prebuilt', '--skip-domain', '--archive=tgz', '--yes', '--meta', 'releaseSha=' + sha, ...options)
      const hostname = output.match(/^https:\/\/([a-z0-9-]+\.vercel\.app)$/im)?.[1]
      requireCondition(hostname, 'Vercel CLI did not return a valid deployment URL')
      candidate = await vercelDeployment(hostname)
    }
    requireCondition(candidate.readyState === 'READY' && candidate.target === 'production' && candidate.meta?.releaseSha === sha,
      'Vercel staged production deployment does not match the tested commit')
    if (catalogRedeploy) requireCondition(deploymentId(candidate) !== deploymentId(priorVercel) && candidate.meta?.catalogSource === 'postgres',
      'Vercel did not create a new paired production deployment')
    requireCondition(/^[a-z0-9-]+\.vercel\.app$/i.test(candidate.url), 'Unexpected Vercel deployment host')
    await smoke('https://' + candidate.url, { staged: true })
    requireCondition(deploymentId(await vercelDeployment(storefrontHost)) === deploymentId(priorVercel),
      'Vercel production changed before promotion')
    requireCondition((await renderDeployments()).find(d => d.status === 'live')?.commit?.id === sha, 'Render changed before frontend promotion')
    if (catalogRedeploy) requireCondition((await mainHead()).object?.sha === sha, 'Main changed before Vercel promotion')
    promotionMayBePending = true
    await requestPromotion(vercelUrl('/v10/projects/' + env.VERCEL_PROJECT_ID + '/promote/' + deploymentId(candidate)), env.VERCEL_TOKEN)
    await until('Vercel production alias', 120_000, async () => deploymentId(await vercelDeployment(storefrontHost)) === deploymentId(candidate))
    promotionMayBePending = false
    await smoke(storefront)
    if (catalogRedeploy) {
      const catalog = await inspectCatalog(storefront)
      verifyCatalog(catalog, liveCatalog, 15000)
      requireCondition(catalog.prices.size === liveCatalog.prices.size &&
        [...liveCatalog.prices].every(([sku, price]) => catalog.prices.get(sku) === price),
        'Vercel catalog prices differ from Render after promotion')
      console.log('Vercel PostgreSQL catalog proxy verified: ' + catalog.prices.size + ' matching prices, Mysore Pak 250g INR 150')
    }
    console.log('Vercel production commit and storefront API connectivity verified: ' + sha)
  } catch (error) {
    if (error instanceof PromotionRejected) promotionMayBePending = false
    console.error('Release failed: ' + describe(error))
    try {
      const liveFrontend = await vercelDeployment(storefrontHost)
      if (candidate && deploymentId(liveFrontend) === deploymentId(candidate)) {
        await cli('rollback', deploymentId(priorVercel), '--yes')
        await until('Vercel rollback', 120_000, async () => deploymentId(await vercelDeployment(storefrontHost)) === deploymentId(priorVercel))
        console.log('Vercel production alias restored')
      } else {
        requireCondition(deploymentId(liveFrontend) === deploymentId(priorVercel), 'Unknown frontend revision is live; stop automatic recovery')
        requireCondition(!promotionMayBePending, 'Vercel promotion may still be pending; verify dashboard status before rolling back Render')
      }
      if (backendChange) {
        const current = await renderDeployments()
        const liveBackend = current.find(d => d.status === 'live')
        requireCondition(!current.some(d => renderPending.has(d.status)), 'A Render deployment is still pending; check its status before recovery')
        if (catalogSettingTouched) {
          requireCondition((await mainHead()).object?.sha === sha, 'Main changed during catalog recovery')
          if (await catalogSetting() !== 'bundled') await render(catalogFlag, 'PUT', { value: 'bundled' })
          requireCondition(await catalogSetting() === 'bundled', 'Unable to restore the previous Render catalog setting')
        }
        if (liveBackend?.commit?.id === sha && liveBackend.id !== priorRender.id) {
          requireCondition(migrationsCompatible(priorRender.commit.id, sha), 'Migration files changed; review database compatibility before manually rolling back Render')
          const reverted = await render('/rollback', 'POST', { deployId: priorRender.id })
          await waitRender(reverted.id, priorRender.commit.id)
        } else {
          requireCondition(liveBackend?.commit?.id === priorRender.commit.id, 'Unknown backend revision is live; stop automatic recovery')
        }
        if (catalogSettingTouched) {
          verifyCatalog(await inspectCatalog(renderOrigin), baseline, 18000)
          console.log('Previous Render bundled catalog restored and verified')
        }
      }
    } catch (recoveryError) {
      console.error('Recovery requires attention: ' + describe(recoveryError))
    }
    process.exitCode = 1
  }
}

if (import.meta.main) main().catch(error => { console.error(describe(error)); process.exitCode = 1 })
