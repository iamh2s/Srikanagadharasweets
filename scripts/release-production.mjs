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

// Same rule as the storefront build (scripts/storefrontSeo.ts), so a bad value fails here with a clear message.
export function httpsOrigin(value) {
  if (!value || !URL.canParse(value)) return false
  const url = new URL(value)
  return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash
}

// The API route must set its header from the variable that Vercel resolves per request, never from a value baked into
// the build. Returns a short reason (no config text, no values) or null. Works on vercel.json and on the built config.
export function apiRouteHeaderProblem(configText, value) {
  let routes
  try { routes = JSON.parse(configText).routes } catch { return 'config unreadable' }
  const api = (Array.isArray(routes) ? routes : []).filter(r => /^https:\/\/[^/]+\/api\/\$1$/.test(r?.dest ?? ''))
  if (api.length !== 1) return 'expected one API route, found ' + api.length
  const sets = (api[0].transforms ?? []).filter(t => t?.type === 'request.headers' && t.target?.key === 'x-sks-origin-lock')
  if (sets.length !== 1 || sets[0].op !== 'set' || sets[0].args !== '$ORIGIN_LOCK_SECRET' ||
    !(Array.isArray(sets[0].env) && sets[0].env.includes('ORIGIN_LOCK_SECRET'))) return 'API route header transform changed'
  if (value && configText.includes(value)) return 'resolved value in the build output'
  return null
}

const requireCondition = (condition, message) => { if (!condition) throw new ReleaseError(message) }
// VR-1: Vercel's Git integration can build a pushed commit by itself while this release starts. Wait out only a Git
// build of this release's own commit; stop at once for a promotion, a rollback or any other pending deployment.
export async function vercelIdle(read, projectId, sha, { timeout = 600_000, interval = 10_000, wait = sleep, now = Date.now, onWait = () => {} } = {}) {
  const deadline = now() + timeout
  let waited = false
  for (;;) {
    const state = await read()
    requireCondition(state.project?.id === projectId &&
      (!state.project.lastAliasRequest || ['failed', 'skipped', 'succeeded'].includes(state.project.lastAliasRequest.jobStatus)),
      'Vercel promotion or rollback is already in progress')
    const pending = (state.deployments ?? []).filter(d => vercelPending.has(d.readyState ?? d.state))
    requireCondition(pending.every(d => !d.meta?.releaseSha && d.meta?.githubCommitSha === sha), 'Another Vercel production deployment is in progress')
    if (!pending.length) return state
    requireCondition(now() < deadline, 'Another Vercel production deployment was still building after 10 minutes')
    if (!waited) { waited = true; onWait() }
    await wait(interval)
  }
}
// A Git build has no releaseSha and may already carry this release's frontend. Recovery then restores the release
// deployment of the commit Render served before this release (VR-1a), never a newer release that failed and rolled back.
export function vercelRollbackTarget(prior, deployments, renderSha) {
  if (prior.meta?.releaseSha) return prior
  return deployments.filter(d => (d.readyState ?? d.state) === 'READY' && d.meta?.releaseSha === renderSha)
    .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))[0]
    // With no release of Render's commit, a Git build of that same commit already pairs with it: keeping it changes nothing (VR-1d).
    ?? (prior.meta?.githubCommitSha === renderSha ? prior : undefined)
}
// The deployment ID to roll Vercel back to, or null when the live frontend can stay.
export function vercelRecovery({ live, candidate, prior, target, promotionMayBePending }) {
  const id = deployment => deployment.id ?? deployment.uid
  if (candidate && id(live) === id(candidate)) return id(target)
  requireCondition(id(live) === id(prior), 'Unknown frontend revision is live; stop automatic recovery')
  requireCondition(!promotionMayBePending, 'Vercel promotion may still be pending; verify dashboard status before rolling back Render')
  return id(prior) === id(target) ? null : id(target)
}
const describe = error => error instanceof ReleaseError ? error.message : 'Unexpected release error. Inspect the failed step.'
// GitHub shows these in the run summary without a sign-in. Only our own fixed messages go in: never CLI output, env values or URLs.
export const annotation = (level, title, text) =>
  '::' + level + ' title=' + title + '::' + String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
const notice = text => { console.log(text); console.log(annotation('notice', 'Release', text)) }
// Stage durations for one public timing notice at the end of a successful release: stage names and whole seconds only.
export function stageTimer(now = Date.now) {
  let mark = now()
  const laps = []
  return {
    start: () => { mark = now() },
    lap: name => { const at = now(); laps.push(name + ' ' + Math.round((at - mark) / 1000) + 's'); mark = at },
    line: () => laps.join(' | '),
  }
}
const word = value => /^[a-z_]{1,40}$/i.test(value ?? '') ? value : 'unknown'
const isoTime = value => Number.isNaN(Date.parse(value)) ? 'unknown' : new Date(value).toISOString()

// Public-safe failure detail: only allowlisted Render event fields, enums and integers, never free text.
const failureReason = reason => [
  Number.isInteger(reason?.nonZeroExit) && 'nonZeroExit ' + reason.nonZeroExit,
  reason?.oomKilled && 'oomKilled',
  Number.isInteger(reason?.timedOutSeconds) && 'timedOutSeconds ' + reason.timedOutSeconds,
  reason?.unhealthy && 'unhealthy',
  reason?.evicted === true && 'evicted',
  reason?.earlyExit === true && 'earlyExit',
].filter(Boolean)
export function eventReasons(items, deployId) {
  const lines = []
  for (const { event } of Array.isArray(items) ? items : []) {
    const type = /^[a-z_]{1,40}$/.test(event?.type ?? '') ? event.type : null
    const details = event?.details ?? {}
    if (!type || (details.deployId && details.deployId !== deployId)) continue
    if (type === 'server_failed') lines.push(['server_failed', ...failureReason(details.reason)].join(' '))
    else if (['deploy_ended', 'build_ended', 'pre_deploy_ended'].includes(type)) {
      const status = details.deployStatus ?? details.buildStatus ?? details.preDeployStatus
      lines.push([type, /^[a-z_]{1,20}$/.test(status ?? '') && status,
        ...['buildFailed', 'newBuild', 'newDeploy', 'failure'].filter(key => details.reason?.[key]),
        ...failureReason(details.reason?.failure)].filter(Boolean).join(' '))
    } else if (['pipeline_minutes_exhausted', 'image_pull_failed', 'server_hardware_failure'].includes(type)) lines.push(type)
  }
  return [...new Set(lines)].slice(0, 10)
}
// Only error codes and migration names leave the logs, each anchored to the text Prisma or Node prints around it,
// so a code-shaped piece of a URL or password never matches.
const tokenPatterns = [
  [/(?:Error: |code: '?)(P\d{4})\b/g, ''],
  [/(?:Migration name: |The `)(\d{14}_[a-z0-9_]{1,60})\b/g, ''],
  [/Database error code:\s{0,5}`?([0-9A-Z]{4,5})\b/g, 'database error '],
  // Node's own forms only, so an ERR_ inside a URL or secret never prints (RR-5).
  [/(?:Error \[|code: '?)(ERR_[A-Z0-9_]{1,56})\b/g, ''],
  [/\b(ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EADDRINUSE|EACCES|EPERM|ENOENT|EPIPE|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOMEM|EMFILE)\b/g, ''],
]
export function logTokens(messages) {
  const found = new Set()
  for (const message of Array.isArray(messages) ? messages : []) {
    for (const [pattern, label] of tokenPatterns) {
      for (const [, token] of plain(message).matchAll(pattern)) found.add(label + token)
    }
  }
  return [...found].slice(0, 20)
}
// Fixed labels, first ported from scripts/inspect-render-failure.mjs (298fe29). Only the label, a count and allowlisted extras print.
// Every repeat before a later literal is bounded (RR-6).
const signalLabels = [
  ['render running', /^==> Running '/],
  ['render exit status', /==> Exited with status \d{1,3}\b/],
  ['node version', /^Node\.js v\d{1,2}\.\d{1,3}\.\d{1,3}\s{0,8}$/],
  ['npm script', /^> kanagadhara-sweets@[0-9.]{1,20} [a-z:-]{1,30}\s{0,8}$/],
  ['prisma config loaded', /Loaded Prisma config from/],
  // This line carries the database host: the label prints, never extras.
  ['prisma datasource line', /Datasource "db": [A-Za-z]{1,20} database/],
  ['prisma migrations found', /\b\d{1,4} migrations? found in (?:[a-z]{1,20}\/)?prisma\/migrations/],
  ['migration applying 20261205000100', /Applying migration `?20261205000100_/],
  ['migrations completed', /All migrations have been successfully applied|No pending migrations to apply/],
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
  ['Invalid server configuration', /Invalid server configuration/],
  ['TRUSTED_PROXY_IPS invalid', /TRUSTED_PROXY_IPS requires explicit IP addresses/],
  ['owner provisioning failed', /Super Admin provisioning failed|Existing Super Admin cannot be replaced/i],
  ['Firebase check', /firebase_admin_check|auth:check-firebase/i],
  // Covers api_listening, api_listener_error, foundation_readiness, redis_connection_*, super_admin_provision and the rest.
  ['event', /"event":\s{0,3}"[a-z_]{1,40}"/],
  ['shutdown requested', /Shutdown requested:/],
  ['startup killed', /SIGTERM|SIGKILL|signal: terminated/i],
  ['error class', /^\s{0,8}(?:Uncaught )?[A-Z][A-Za-z]{2,40}(?:Error|Exception)(?: \[[A-Z0-9_]{1,40}\])?:/],
  ['unhandled error event', /Unhandled 'error' event/],
  ['entrypoint missing', /MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)/i],
  ['stack frame', /^\s{0,8}at .{0,300}?(?:server\/dist\/server\/[A-Za-z0-9_/-]{1,60}\.js:\d{1,5}|node_modules\/)/],
  // Render's /bin/sh is dash: "sh: 1: prisma: not found".
  ['command not found', /command not found|\bsh: \d{1,5}: [A-Za-z0-9._-]{1,40}: not found/],
  // e.g. an autocorrected start command "npm run db: migrate".
  ['npm missing script', /Missing script: /],
  ['npm error code', /npm (?:ERR!|error) code /],
]
const yn = value => value ? 'y' : 'n'
// Labels with their own extras print only those; the rest share the code, Node error and source-line extras.
// server/provisionAdmin.ts report(): {"event":"super_admin_provision","ok":…,"stage":…,"code":…}. Codes come from that file and
// diagnosticErrorCode in server/security/authDiagnostics.ts; any value outside these forms prints nothing.
const provisionStages = new Set(['configuration', 'firebase_owner_lookup', 'postgres_owner_provisioning', 'postgres_owner_repair'])
const provisionCode = /^(?:[A-Z][A-Z0-9_]{1,39}|[a-z]{2,12}\/[a-z-]{2,40}|P\d{4}|[A-Z][A-Za-z]{2,40}Error)$/
function provisionExtras(text) {
  const ok = text.match(/"ok":\s{0,3}(true|false)\b/)?.[1]
  const stage = text.match(/"stage":\s{0,3}"([a-z_]{1,40})"/)?.[1]
  const code = text.match(/"code":\s{0,3}"([^"\\]{1,60})"/)?.[1]
  const blocking = text.match(/"blocking":\s{0,3}(true|false)\b/)?.[1]
  return [ok && 'ok ' + ok, provisionStages.has(stage) && 'stage ' + stage, provisionCode.test(code ?? '') && 'code ' + code,
    blocking && 'blocking ' + blocking]
}
const isProvisionEvent = text => /"event":\s{0,3}"super_admin_provision"/.test(text)
// Auditor condition 4: after the deploy is live, an ok:false owner check is reported, never rolled back (the code may be transient).
export function provisionAlert(logs) {
  const newest = oldestFirst(logs).map(entry => plain(entry?.message ?? '')).filter(isProvisionEvent).at(-1)
  if (newest === undefined) return { level: 'notice', text: 'Owner provisioning event not found in the new app log' }
  const extras = provisionExtras(newest).filter(Boolean)
  return extras[0] === 'ok true' ? { level: 'ok', text: 'Owner provisioning ' + extras.join(' ') }
    : { level: 'error', text: 'Owner provisioning failed after the deploy went live: ' + (extras.join(' ') || 'no allowlisted detail') }
}
const ownExtras = {
  'render running': text => ['migrate ' + yn(/db:migrate|prisma migrate/.test(text)), 'start:api ' + yn(/start:api/.test(text)),
    'node ' + yn(/\bnode\b/.test(text)), 'exec ' + yn(/\bexec\b/.test(text))],
  'render exit status': text => [text.match(/==> Exited with status (\d{1,3})\b/)?.[1]],
  'node version': text => [text.match(/^Node\.js (v\d{1,2}\.\d{1,3}\.\d{1,3})/)?.[1]],
  'npm script': text => [text.match(/^> kanagadhara-sweets@[0-9.]{1,20} ([a-z:-]{1,30})/)?.[1]],
  'prisma datasource line': () => [],
  'prisma migrations found': text => [text.match(/\b(\d{1,4}) migrations? found in/)?.[1]],
  'event': text => [text.match(/"event":\s{0,3}"([a-z_]{1,40})"/)?.[1], text.match(/\b(EADDRINUSE|ERR_MODULE_NOT_FOUND)\b/)?.[1],
    ...(isProvisionEvent(text) ? provisionExtras(text) : [])],
  'error class': text => [text.match(/^\s{0,8}(?:Uncaught )?([A-Z][A-Za-z]{2,40}(?:Error|Exception))/)?.[1]],
  'stack frame': text => [text.match(/server\/dist\/server\/([A-Za-z0-9_/-]{1,60}\.js):(\d{1,5})\b/)?.slice(1).join(':'),
    text.match(/node_modules\/((?:@[a-z0-9-]{1,40}\/)?[a-z0-9._-]{1,60})\//)?.[1]],
  'npm missing script': text => [text.match(/Missing script: "([^"]{0,60})"/)?.[1]].filter(name => /^[A-Za-z0-9:_-]{1,40}$/.test(name ?? '')),
  'npm error code': text => [text.match(/npm (?:ERR!|error) code (\S{1,40})/)?.[1]].filter(code => /^[A-Z0-9]{1,12}$/.test(code ?? '')),
  'command not found': text => [text.match(/(?:\bsh: \d{1,5}: |^|\s)(prisma|node|npm|npx)(?:: not found|: command not found)/)?.[1]],
}
function signalExtras(label, text) {
  if (ownExtras[label]) return ownExtras[label](text).filter(Boolean)
  const extras = [
    text.match(/(?:Error: |code: '?)(P\d{4})\b/)?.[1],
    text.match(/\b(EADDRINUSE|ERR_MODULE_NOT_FOUND)\b/)?.[1],
    text.match(/server\/dist\/server\/([A-Za-z0-9_/-]{1,60}\.js):(\d{1,5})\b/)?.slice(1).join(':'),
  ]
  if (label === 'shutdown requested') extras.push(text.match(/Shutdown requested: (SIGTERM|SIGINT|SERVER_ERROR)\b/)?.[1])
  // Env names are public in docs/ENVIRONMENT_VARIABLES.md; anything else in the list is dropped.
  if (label === 'Invalid server configuration') {
    extras.push(...(text.match(/Invalid server configuration: ([^\r\n]{0,600})/)?.[1] ?? '').split(/,\s*/)
      .filter(name => /^[A-Z][A-Z0-9_]{1,40}$/.test(name)).slice(0, 12))
  }
  return extras.filter(Boolean)
}
// Render may colour its own lines; colour codes would hide the ^ anchors.
const plain = message => String(message).replace(/\x1b\[[0-9;]{0,20}m/g, '')
function lineSignals(text) {
  const signals = signalLabels.filter(([, pattern]) => pattern.test(text)).map(([label]) => [label, ...signalExtras(label, text)])
  // A bare "Error:" counts only when nothing else explains the line: Prisma codes, config and module errors already have labels.
  const bare = !signals.length && text.match(/^\s{0,8}(?:Uncaught )?(Error|Exception)(?: \[[A-Z0-9_]{1,40}\])?:/)?.[1]
  return bare ? [['error class', bare]] : signals
}
export function logSignals(messages) {
  const signals = new Map()
  for (const message of Array.isArray(messages) ? messages : []) {
    for (const [label, ...extras] of lineSignals(plain(message))) {
      const entry = signals.get(label) ?? { count: 0, extras: new Set() }
      entry.count++
      for (const extra of extras) if (entry.extras.size < 16) entry.extras.add(extra)
      signals.set(label, entry)
    }
  }
  return [...signals].map(([label, { count, extras }]) => [label, 'x' + count, ...extras].join(' '))
}
// Labels in log order (messages oldest first), repeats collapsed to "label xN". Over 40, keep the start and the end.
export function logTimeline(messages) {
  const entries = []
  for (const message of Array.isArray(messages) ? messages : []) {
    for (const signal of lineSignals(plain(message))) {
      const text = signal.join(' ')
      if (entries.at(-1)?.text === text) entries.at(-1).count++
      else entries.push({ text, count: 1 })
    }
  }
  const lines = entries.map(({ text, count }) => count > 1 ? text + ' x' + count : text)
  return lines.length <= 40 ? lines : [...lines.slice(0, 15), '... ' + (lines.length - 39) + ' more', ...lines.slice(-24)]
}
// Render pages backward, newest first: sort by timestamp when every entry has one, else reverse.
export function oldestFirst(logs) {
  const list = Array.isArray(logs) ? logs : []
  const indexed = list.map((entry, index) => ({ entry, index, time: Date.parse(entry?.timestamp) }))
  if (indexed.some(item => Number.isNaN(item.time))) return list.slice().reverse()
  return indexed.sort((a, b) => a.time - b.time || b.index - a.index).map(item => item.entry)
}
const instanceCount = logs => new Set(logs.flatMap(entry => (Array.isArray(entry?.labels) ? entry.labels : [])
  .filter(label => label?.name === 'instance' && typeof label.value === 'string').map(label => label.value))).size
export function logSummary(title, logs) {
  const ordered = oldestFirst(logs)
  const messages = ordered.map(entry => entry?.message)
  const codes = logTokens(messages)
  return title + ' (' + ordered.length + ' lines, instances ' + instanceCount(ordered) + ', oldest to newest): ' +
    (logTimeline(messages).join('; ') || 'no labels') + ' | codes ' + (codes.join(', ') || 'none')
}
export function buildSummary(logs) {
  const messages = oldestFirst(logs).map(entry => entry?.message)
  const codes = logTokens(messages)
  return 'Render build log (' + messages.length + ' lines): codes ' + (codes.join(', ') || 'none') +
    ' | signals ' + (logSignals(messages).join('; ') || 'none')
}
// update_failed deploys newer than the live one (the list is newest first), oldest first, without the current one; at most 2.
export function failedDeploysToInspect(deploys, currentId) {
  const list = Array.isArray(deploys) ? deploys : []
  const live = list.findIndex(item => item?.status === 'live')
  return list.slice(0, live < 0 ? list.length : live)
    .filter(item => item?.status === 'update_failed' && item.id !== currentId && fullSha(item.commit?.id))
    .reverse().slice(0, 2)
}
// Logs around one deploy: from 15 s before it started to 25 s after it finished.
export function logWindow(deploy, now = Date.now()) {
  const start = Date.parse(deploy?.startedAt ?? deploy?.createdAt)
  const finished = Date.parse(deploy?.finishedAt)
  return {
    startTime: new Date(Number.isNaN(start) ? now - 3_600_000 : start - 15_000).toISOString(),
    endTime: new Date(Math.min(now, Number.isNaN(finished) ? now : finished + 25_000)).toISOString(),
  }
}
// Render ingests the last crash lines a little after the deploy fails: wait until 40 s past finishedAt, at most 60 s.
export function ingestionDelay(deploy, now = Date.now()) {
  const finished = Date.parse(deploy?.finishedAt)
  return Math.min(60_000, Math.max(0, (Number.isNaN(finished) ? now : finished) + 40_000 - now))
}
// Pages backward through one window; stops on no more pages, an empty page, a bad or repeated cursor, or the page cap.
export async function readLogPages(fetchPage, window, maxPages) {
  const logs = []
  let pages = 0
  while (pages < maxPages) {
    const page = await fetchPage(window)
    pages++
    const items = Array.isArray(page?.logs) ? page.logs : []
    logs.push(...items)
    const next = { startTime: isoTime(page?.nextStartTime), endTime: isoTime(page?.nextEndTime) }
    if (!items.length || page.hasMore !== true || next.startTime === 'unknown' || next.endTime === 'unknown' ||
      (next.startTime === window.startTime && next.endTime === window.endTime)) break
    window = next
  }
  return { logs, pages }
}
// One notice per group, at most five: events, build log, app log and up to two earlier failed deploys.
export async function renderDiagnostics(deploy, io) {
  const notes = []
  try {
    notes.push('Render events: ' + (eventReasons(await io.events(), deploy.id).join('; ') || 'none'))
  } catch { notes.push('Render events unavailable') }
  await io.wait(ingestionDelay(deploy, io.now()))
  const read = async (target, type, maxPages) => {
    try { return (await readLogPages(window => io.page(type, window), logWindow(target, io.now()), maxPages)).logs }
    catch { return null }
  }
  const build = await read(deploy, 'build', 3)
  notes.push(build ? buildSummary(build) : 'Render build log unavailable')
  const app = await read(deploy, 'app', 5)
  notes.push(app ? logSummary('Render app log', app) : 'Render app log unavailable')
  if (!app || !logTokens(app.map(entry => entry?.message)).includes('P3009')) return notes
  // P3009 means an earlier attempt recorded the failed migration: the attempt that printed P3018 holds the real SQL error.
  try {
    for (const failed of failedDeploysToInspect(await io.deployments(), deploy.id)) {
      const title = 'Render failed deploy ' + failed.commit.id.slice(0, 7) + ' app log'
      const logs = await read(failed, 'app', 5)
      notes.push(logs ? logSummary(title, logs) : title + ' unavailable')
      if (logs && logTokens(logs.map(entry => entry?.message)).includes('P3018')) break
    }
  } catch { notes.push('Render earlier failed deploys unavailable') }
  return notes
}
// Startup policy A (docs/SUPER_ADMIN_MANAGEMENT.md): the owner check runs between the migration and the API at every start.
const documentedStart = 'npm run db:migrate && npm run db:provision-admin && exec npm run start:api'
const documentedBuild = 'npm ci --include=dev && npm run build:api'
// docs/TEST_DEPLOYMENT_CHECKLIST.md
const documentedHealth = '/health/ready'
// Flags only: a command may hold an inline secret, so its text never prints.
export function renderSettingsCheck(service) {
  const details = service?.serviceDetails ?? {}
  const specific = details.envSpecificDetails ?? {}
  const command = value => typeof value === 'string' && value.trim() ? value.trim().replace(/\s+/g, ' ') : undefined
  const start = command(specific.startCommand)
  const build = command(specific.buildCommand)
  const parts = []
  // Fails closed: the OpenAPI marks startCommand required for native runtimes. Only the documented command passes, compared
  // whole, with or without exec; the two-step form is refused because it skips the owner check.
  // RG-1: a line break ends a command in sh ("exec<LF>npm run start:api" runs a bare exec, then the API regardless), so any
  // CR or LF inside the command fails closed before whitespace is collapsed.
  const multiline = typeof specific.startCommand === 'string' && /[\r\n]/.test(specific.startCommand.trim())
  const startOk = !multiline && (start === documentedStart || start === documentedStart.replace(' exec ', ' '))
  const startWarning = startOk && start !== documentedStart ? 'Render start command should exec npm run start:api (graceful shutdown)' : undefined
  if (start) {
    const migrate = start.search(/npm run db:migrate\b|prisma migrate deploy\b/)
    const api = start.search(/npm run start:api\b/)
    parts.push('start ' + (startOk ? 'documented' : 'differs') + ' (migrate ' + yn(migrate >= 0) +
      ', provision ' + yn(/npm run db:provision-admin\b/.test(start)) + ', start:api ' + yn(api >= 0) + ', exec ' + yn(/\bexec\b/.test(start)) + ')')
  } else parts.push('start not reported')
  parts.push(build ? 'build ' + (build === documentedBuild ? 'documented' : 'differs') + ' (include=dev ' +
    yn(/--include=dev\b/.test(build)) + ', build:api ' + yn(/npm run build:api\b/.test(build)) + ')' : 'build not reported')
  parts.push('pre-deploy ' + (command(specific.preDeployCommand) ? 'set' : 'unset'))
  const health = details.healthCheckPath
  parts.push('health ' + (health === documentedHealth ? 'documented' : health ? 'differs' : 'unset'))
  const name = value => /^[a-z_]{1,20}$/.test(value ?? '') ? value : 'unknown'
  parts.push('plan ' + name(details.plan), 'runtime ' + name(details.runtime ?? service?.runtime),
    'instances ' + (Number.isInteger(details.numInstances) && details.numInstances >= 0 && details.numInstances < 1000 ? details.numInstances : 'unknown'))
  return { line: 'Render settings: ' + parts.join(' | '), startOk, startWarning }
}
const failure = (prefix, error) => {
  console.error(prefix + describe(error))
  console.log(annotation('error', 'Release failed', prefix + describe(error)))
}
const fullSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
const deploymentId = deployment => deployment.id ?? deployment.uid

async function read(url, { label, token, method = 'GET', body } = {}) {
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
  // Render's POST /deploys may answer 202 "Queued" with no body; callers that use it handle null.
  if (response.status === 202) { await response.body?.cancel(); return null }
  try { return await response.json() }
  catch { throw new ReleaseError(label + ' returned an invalid response') }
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

async function main() {
  const env = process.env
  const sha = env.GITHUB_SHA
  const missing = secretNames.filter(key => !env[key])
  requireCondition(missing.length === 0, 'Missing GitHub Actions secrets: ' + missing.join(', '))
  requireCondition(env.GITHUB_ACTIONS === 'true' && env.GITHUB_REPOSITORY === repository &&
    env.GITHUB_REF === 'refs/heads/main' && fullSha(sha) && checkoutSha() === sha, 'Release checkout is not the tested main commit')
  requireCondition(/^srv-[a-z0-9-]+$/i.test(env.RENDER_SERVICE_ID), 'Invalid Render service ID')
  requireCondition(/^prj_[a-z0-9]+$/i.test(env.VERCEL_PROJECT_ID), 'Invalid Vercel project ID')
  requireCondition(/^(?:team_|user_)?[a-z0-9]+$/i.test(env.VERCEL_ORG_ID), 'Invalid Vercel organization ID')

  const renderBase = 'https://api.render.com/v1/services/' + env.RENDER_SERVICE_ID
  const render = (path, method = 'GET', body) => read(renderBase + path, {
    label: 'Render ' + method + (path.startsWith('/deploys') ? ' deploy' : path === '/rollback' ? ' rollback' : ' service'),
    token: env.RENDER_API_KEY, method, body,
  })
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
  // Diagnostics only: never fail or change the release outcome. Runs once, so a failed rollback adds no notices.
  let diagnosed = false
  async function renderDetail(deploy) {
    if (diagnosed) return
    diagnosed = true
    const since = isoTime(deploy.createdAt) === 'unknown' ? new Date(Date.now() - 3_600_000).toISOString() : isoTime(deploy.createdAt)
    try {
      const notes = await renderDiagnostics(deploy, {
        events: () => render('/events?limit=100&startTime=' + encodeURIComponent(since)),
        page: (type, window) => read('https://api.render.com/v1/logs?' + new URLSearchParams({ ownerId: renderOwner,
          resource: env.RENDER_SERVICE_ID, type, direction: 'backward', limit: '100', ...window }), { label: 'Render logs', token: env.RENDER_API_KEY }),
        deployments: renderDeployments, wait: sleep, now: Date.now,
      })
      for (const note of notes) notice(note)
    } catch { notice('Render detail unavailable') }
  }
  let renderOwner = ''
  async function waitRender(id, expectedSha) {
    requireCondition(/^dep-[a-z0-9-]+$/i.test(id), 'Render supplied an invalid deployment ID')
    const deployment = await until('Render deploy', 900_000, async () => {
      const item = await render('/deploys/' + id)
      if (item.status === 'live') return item
      const status = /^[a-z_]{1,40}$/.test(item.status ?? '') ? item.status : 'unknown'
      if (!renderPending.has(item.status)) await renderDetail({ ...item, id })
      requireCondition(renderPending.has(item.status), 'Render deployment failed or ended before going live (' + status + ')')
      return false
    })
    requireCondition(deployment.commit?.id === expectedSha, 'Render live commit differs from the expected commit')
    console.log('Render deploy ' + id + ' is live')
    await checkReady()
    console.log('Render live commit and foundation readiness verified (PostgreSQL and Redis): ' + expectedSha)
    await provisionCheck(deployment)
  }
  // Reports only: never fails the release or rolls it back.
  async function provisionCheck(deploy) {
    try {
      const appLog = async () => (await readLogPages(window => read('https://api.render.com/v1/logs?' + new URLSearchParams({ ownerId: renderOwner,
        resource: env.RENDER_SERVICE_ID, type: 'app', direction: 'backward', limit: '100', ...window }), { label: 'Render logs', token: env.RENDER_API_KEY }),
        { startTime: logWindow(deploy).startTime, endTime: new Date().toISOString() }, 5)).logs
      let alert = provisionAlert(await appLog())
      // RG-2: the event may not be ingested yet; give Render its usual delay and read once more.
      if (alert.level === 'notice') {
        await sleep(ingestionDelay(deploy))
        alert = provisionAlert(await appLog())
      }
      if (alert.level === 'error') { console.error(alert.text); console.log(annotation('error', 'Owner provisioning', alert.text)) }
      else if (alert.level === 'notice') notice(alert.text)
      else console.log(alert.text)
    } catch { notice('Owner provisioning check unavailable') }
  }
  async function startRender() {
    const created = await render('/deploys', 'POST', { commitId: sha })
    const deploy = created ?? await until('Render queued deploy lookup', 60_000, async () =>
      (await renderDeployments()).find(d => d.commit?.id === sha && (renderPending.has(d.status) || d.status === 'live')))
    requireCondition(/^dep-[a-z0-9-]+$/i.test(deploy?.id ?? ''), 'Render supplied an invalid deployment ID')
    notice('Render deploy ' + deploy.id + ' started (' + (created ? 'created' : 'queued') + ')')
    return deploy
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
  renderOwner = /^[a-z]{3}-[a-z0-9]+$/i.test(service.ownerId ?? '') ? service.ownerId : ''
  const settingsCheck = renderSettingsCheck(service)
  notice(settingsCheck.line)
  if (settingsCheck.startWarning) console.log(annotation('warning', 'Release', settingsCheck.startWarning))
  requireCondition(settingsCheck.startOk, 'Render start command is missing or is not npm run db:migrate && npm run db:provision-admin && npm run start:api')
  if (service.autoDeployTrigger !== 'off' && !(service.autoDeployTrigger === undefined && service.autoDeploy === 'no')) {
    await render('', 'PATCH', { autoDeployTrigger: 'off' })
  }
  const renderSettings = await render('')
  requireCondition(renderSettings.autoDeployTrigger === 'off' ||
    (renderSettings.autoDeployTrigger === undefined && renderSettings.autoDeploy === 'no'), 'Render independent deploys are still enabled')
  console.log('Independent Render Git deployments are disabled')

  const { deployments } = await vercelIdle(async () => ({
    project: await vercel('/v9/projects/' + env.VERCEL_PROJECT_ID, { rollbackInfo: 'true' }),
    deployments: (await vercel('/v6/deployments', { projectId: env.VERCEL_PROJECT_ID, target: 'production', limit: '30' })).deployments,
  }), env.VERCEL_PROJECT_ID, sha, { onWait: () => notice('Waiting for a Vercel Git build to finish (up to 10 minutes)') })
  // Read after the wait: a finished Git build may now hold the production domain, and it is the rollback target.
  const priorVercel = await vercelDeployment(storefrontHost)
  requireCondition(priorVercel.readyState === 'READY', 'Existing Vercel production deployment is not ready')
  const existing = deployments.find(d => d.meta?.releaseSha === sha && (d.readyState ?? d.state) === 'READY')

  const timer = stageTimer()
  if (priorVercel.meta?.releaseSha !== sha && !existing) {
    timer.start()
    await cli('pull', '--yes', '--environment=production')
    const settings = parseEnv(await readFile('.vercel/.env.production.local', 'utf8'))
    const publicFirebaseKey = settings.VITE_FIREBASE_API_KEY
    requireCondition(/^AIza[0-9A-Za-z_-]{35}$/.test(publicFirebaseKey ?? '') &&
      ['VITE_FIREBASE_AUTH_DOMAIN', 'VITE_FIREBASE_PROJECT_ID', 'VITE_FIREBASE_APP_ID'].every(name => settings[name]),
      'Vercel production Firebase web configuration is incomplete')
    requireCondition(httpsOrigin(settings.VITE_SITE_URL), 'Vercel production VITE_SITE_URL is missing or not https')
    await cli('build', '--prod')
    const routeProblem = apiRouteHeaderProblem(await readFile('.vercel/output/config.json', 'utf8'), settings.ORIGIN_LOCK_SECRET)
    requireCondition(!routeProblem, 'Vercel build output check failed: ' + routeProblem)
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
        : /config.{0,80}(?:invalid|error)|failed to load config/i.test(detail) ? 'invalid scanner configuration'
        : error?.killed ? 'timeout' : 'scanner execution failed'
      throw new ReleaseError('Vercel production artifact scan stopped: ' + cause)
    } finally {
      await unlink(scanReport).catch(() => {})
      await unlink(scanConfig).catch(() => {})
      await rmdir(scanDir).catch(() => {})
    }
    console.log('Vercel production build prepared from the tested checkout')
    timer.lap('vercel_pull_build_scan')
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
  // One notice: GitHub keeps at most 10 per step, and a failing release must stay within 8.
  notice('Render live before release: ' + priorRender.commit.id + ' (' + (/^dep-[a-z0-9-]+$/i.test(priorRender.id ?? '') ? priorRender.id : 'unknown') + ') | recent: ' + recentRender.slice(0, 10).map(d =>
    (fullSha(d.commit?.id) ? d.commit.id.slice(0, 7) : 'unknown') + ':' + word(d.status) + ':' + isoTime(d.createdAt)).join(' '))
  const active = recentRender.filter(d => renderPending.has(d.status))
  requireCondition(active.length <= 1 && active.every(d => d.commit?.id === sha), 'Another Render deployment is already in progress')
  await checkReady()
  const backendChange = priorRender.commit.id !== sha
  const rollbackVercel = vercelRollbackTarget(priorVercel, deployments, priorRender.commit.id)
  requireCondition(rollbackVercel, 'No Vercel release deployment of the live Render commit to recover to')
  if (rollbackVercel !== priorVercel) notice('Vercel production holds a Git build; recovery would restore the last release')
  let candidate
  let promotionMayBePending = false
  try {
    timer.start()
    const target = active[0] ?? (backendChange ? await startRender() : priorRender)
    await waitRender(target.id, sha)
    timer.lap('render_deploy_wait')
    if (priorVercel.meta?.releaseSha === sha) {
      await smoke(storefront)
      console.log('Verified release already live on both hosts')
      return
    }
    if (existing) {
      candidate = await vercelDeployment(deploymentId(existing))
    } else {
      const output = await cli('deploy', '--prod', '--prebuilt', '--skip-domain', '--archive=tgz', '--yes', '--meta', 'releaseSha=' + sha)
      const hostname = output.match(/^https:\/\/([a-z0-9-]+\.vercel\.app)$/im)?.[1]
      requireCondition(hostname, 'Vercel CLI did not return a valid deployment URL')
      candidate = await vercelDeployment(hostname)
      timer.lap('staged_upload')
    }
    requireCondition(candidate.readyState === 'READY' && candidate.target === 'production' && candidate.meta?.releaseSha === sha,
      'Vercel staged production deployment does not match the tested commit')
    requireCondition(/^[a-z0-9-]+\.vercel\.app$/i.test(candidate.url), 'Unexpected Vercel deployment host')
    timer.start()
    await smoke('https://' + candidate.url, { staged: true })
    timer.lap('staged_smoke')
    requireCondition(deploymentId(await vercelDeployment(storefrontHost)) === deploymentId(priorVercel),
      'Vercel production changed before promotion')
    requireCondition((await renderDeployments()).find(d => d.status === 'live')?.commit?.id === sha, 'Render changed before frontend promotion')
    promotionMayBePending = true
    await requestPromotion(vercelUrl('/v10/projects/' + env.VERCEL_PROJECT_ID + '/promote/' + deploymentId(candidate)), env.VERCEL_TOKEN)
    await until('Vercel production alias', 120_000, async () => deploymentId(await vercelDeployment(storefrontHost)) === deploymentId(candidate))
    promotionMayBePending = false
    notice('Vercel deployment promoted to production')
    await smoke(storefront)
    timer.lap('promotion_final_smoke')
    console.log('Vercel production commit and storefront API connectivity verified: ' + sha)
    // One notice, on success only: a failing release keeps its notice budget (at most eight).
    console.log(annotation('notice', 'Release timing', timer.line()))
  } catch (error) {
    if (error instanceof PromotionRejected) promotionMayBePending = false
    failure('Release failed: ', error)
    try {
      const restore = vercelRecovery({ live: await vercelDeployment(storefrontHost), candidate, prior: priorVercel, target: rollbackVercel, promotionMayBePending })
      if (restore) {
        await cli('rollback', restore, '--yes')
        await until('Vercel rollback', 120_000, async () => deploymentId(await vercelDeployment(storefrontHost)) === restore)
        console.log('Vercel production alias restored')
      }
      if (backendChange) {
        const current = await renderDeployments()
        const liveBackend = current.find(d => d.status === 'live')
        requireCondition(!current.some(d => renderPending.has(d.status)), 'A Render deployment is still pending; check its status before recovery')
        if (liveBackend?.commit?.id === sha) {
          requireCondition(migrationsCompatible(priorRender.commit.id, sha), 'Migration files changed; review database compatibility before manually rolling back Render')
          const reverted = await render('/rollback', 'POST', { deployId: priorRender.id })
          requireCondition(reverted, 'Render rollback was queued; check the Render dashboard')
          await waitRender(reverted.id, priorRender.commit.id)
        } else {
          requireCondition(liveBackend?.commit?.id === priorRender.commit.id, 'Unknown backend revision is live; stop automatic recovery')
        }
      }
    } catch (recoveryError) {
      failure('Recovery requires attention: ', recoveryError)
    }
    process.exitCode = 1
  }
}

if (import.meta.main) main().catch(error => { failure('Release failed: ', error); process.exitCode = 1 })
