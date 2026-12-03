import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { test } from 'node:test'
import { createClient } from 'redis'
import { createApp } from './dist/server/app.js'
import { identityRoutes } from './dist/server/security/identity.js'
import { adminEmailOtp } from './dist/server/security/adminEmailOtp.js'

const url = process.env.SKS_RATE_LIMIT_TEST_REDIS_URL
const origin = 'https://store.example.invalid'
const token = 'verified-google-owner-fixture'

test('Gmail OTP gates the admin cookie and atomically rejects replay, expired codes and brute force', { skip: !url && 'requires disposable Redis' }, async t => {
  const redis = createClient({ url })
  redis.on('error', () => {})
  await redis.connect()
  t.after(() => redis.destroy())
  const settings = { email: 'owner.fixture@gmail.com', sender: 'sender@example.invalid', apiKey: 'fixture', secret: randomBytes(32).toString('hex') }
  const hmac = (...parts) => createHmac('sha256', settings.secret).update(JSON.stringify(parts)).digest('hex')
  let delivery
  let providerStatus = 201
  const otp = adminEmailOtp(redis, settings, async (_url, request) => {
    delivery = JSON.parse(request.body)
    return new Response(null, { status: providerStatus })
  })
  function code() { return delivery.textContent.match(/\b\d{6}\b/)[0] }
  const cooldown = 'sks:otp:cooldown:' + hmac(token)
  const pendingKey = sid => 'sks:admin:otp:' + hmac('slot', sid)
  let storedSession
  const { router } = identityRoutes({
    allowSignIn: async () => true,
    verify: async uid => ({ uid, provider: 'google.com', emailVerified: true, authTime: Math.floor(Date.now() / 1000), mfa: false }),
    account: async () => ({ disabled: false, validAfter: 0 }),
    activeAdmin: async uid => uid === token,
    activeCustomer: async () => true,
    recordAdminLogin: async () => {},
    registerCustomer: async () => true,
    sessions: { issue: async (_key, session) => { storedSession = session }, read: async () => storedSession, remove: async () => { storedSession = undefined } },
  }, { authOrigin: origin, secure: true, requireMfa: true, otp, captcha: { siteKey: 'fixture', verify: async value => value === 'approved' } })
  const server = createApp(undefined, undefined, false, undefined, undefined, router).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/v1/auth'
  const post = (payload = {}, cookie = '', requestOrigin = origin) => fetch(endpoint + '/session', {
    method: 'POST', headers: { Origin: requestOrigin, 'X-SKS-Auth': '1', 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ idToken: token, intent: 'admin', ...payload }),
  })
  assert.equal((await post()).status, 403)
  assert.equal((await post({ captchaToken: 'approved', idToken: 'wrong-google-account' })).status, 403)
  assert.equal(delivery, undefined)
  const started = await post({ captchaToken: 'approved' })
  assert.equal(started.status, 200)
  assert.equal((await started.json()).data.maskedEmail, 'o•••@gmail.com')
  assert.deepEqual(delivery.to, [{ email: settings.email }])
  assert.equal(storedSession, undefined)
  const pendingHeader = started.headers.get('set-cookie')
  assert.match(pendingHeader, /^__Host-sks_admin_pending=.*HttpOnly.*Secure/)
  const pending = pendingHeader.split(';')[0]
  const sid = pending.split('=')[1]
  assert.equal((await post({ otp: code() })).status, 403)
  assert.equal((await post({ otp: code() }, pending, 'https://wrong.example.invalid')).status, 403)
  assert.equal((await post({ otp: 'resend' }, pending)).status, 429)
  const wrong = code() === '000000' ? '000001' : '000000'
  for (let i = 0; i < 5; i++) assert.equal((await post({ otp: wrong }, pending)).status, 403)
  assert.equal((await post({ otp: code() }, pending)).status, 403)
  await redis.del(cooldown)
  assert.equal((await post({ otp: 'resend' }, pending)).status, 200)
  assert.equal(await redis.hGet(pendingKey(sid), 'digest') === code(), false)
  await redis.hSet(pendingKey(sid), 'expiry', String(Date.now() - 10))
  assert.equal((await post({ otp: code() }, pending)).status, 403)
  await redis.del(cooldown)
  providerStatus = 503
  assert.equal((await post({ otp: 'resend' }, pending)).status, 503)
  assert.equal((await post({ otp: code() }, pending)).status, 403)
  await redis.del(cooldown)
  providerStatus = 201
  assert.equal((await post({ otp: 'resend' }, pending)).status, 200)
  const attempts = await Promise.all([post({ otp: code() }, pending), post({ otp: code() }, pending)])
  assert.deepEqual(attempts.map(x => x.status).sort(), [200, 403])
  assert.equal(storedSession.role, 'superAdmin')
  const success = attempts.find(x => x.ok)
  const cookie = success.headers.getSetCookie().find(value => value.startsWith('__Host-sks_session=')).split(';')[0]
  const session = (await success.json()).data
  assert.equal((await fetch(endpoint + '/admin', { headers: { Cookie: cookie } })).status, 200)
  const logout = await fetch(endpoint + '/logout', { method: 'POST',
    headers: { Cookie: cookie, Origin: origin, 'X-SKS-Auth': '1', 'X-CSRF-Token': session.csrfToken } })
  assert.equal(logout.status, 204)
  assert.equal((await fetch(endpoint + '/admin', { headers: { Cookie: cookie } })).status, 403)
  const customer = await post({ intent: 'customer', idToken: 'verified-customer-fixture' })
  assert.equal((await customer.json()).data.role, 'customer')
})
