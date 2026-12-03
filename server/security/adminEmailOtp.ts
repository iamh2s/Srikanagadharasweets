import { createHmac, randomInt, randomBytes } from 'node:crypto'
import type { createFoundation } from '../infrastructure/foundation.js'

type Redis = ReturnType<typeof createFoundation>['redis']
type Settings = { email: string; sender: string; apiKey: string; secret: string }

const reserve = `
local pending = KEYS[1]
if ARGV[2] == 'resend' and redis.call('HGET', pending, 'binding') ~= ARGV[1] then return 0 end
if redis.call('EXISTS', KEYS[2]) == 1 then return 2 end
if redis.call('HGET', pending, 'lastDigest') == ARGV[4] then return 3 end
if tonumber(redis.call('GET', KEYS[3]) or '0') >= 5 or tonumber(redis.call('GET', KEYS[4]) or '0') >= 10 then return 2 end
for i=3,4 do
  if redis.call('INCR', KEYS[i]) == 1 then redis.call('EXPIRE', KEYS[i], 3600) end
end
redis.call('SET', KEYS[2], '1', 'EX', 60)
redis.call('HSET', pending, 'binding', ARGV[1], 'version', ARGV[3], 'tries', '0', 'lastDigest', ARGV[4])
redis.call('HDEL', pending, 'digest', 'expiry')
if ARGV[2] == 'start' then redis.call('EXPIRE', pending, 900) end
return 1
`

const activate = `
if redis.call('HGET', KEYS[1], 'version') ~= ARGV[1] then return 0 end
redis.call('HSET', KEYS[1], 'digest', ARGV[2], 'expiry', ARGV[3])
return 1
`

const verify = `
if redis.call('HGET', KEYS[1], 'binding') ~= ARGV[1] then return 0 end
local digest = redis.call('HGET', KEYS[1], 'digest')
if not digest or tonumber(redis.call('HGET', KEYS[1], 'expiry')) <= tonumber(ARGV[3]) then return 0 end
local tries = redis.call('HINCRBY', KEYS[1], 'tries', 1)
local difference = 0
for i = 1, 64 do
  difference = bit.bor(difference, bit.bxor(string.byte(digest, i), string.byte(ARGV[2], i)))
end
if difference == 0 then redis.call('DEL', KEYS[1]); return 1 end
if tries >= 5 then redis.call('HDEL', KEYS[1], 'digest', 'expiry') end
return 0
`

export function adminEmailOtp(redis: Pick<Redis, 'eval'>, settings?: Settings, send = fetch) {
  const signed = (...parts: string[]) => createHmac('sha256', settings!.secret).update(JSON.stringify(parts)).digest('hex')
  const slot = (sid: string) => 'sks:admin:otp:' + signed('slot', sid)
  return {
    available: Boolean(settings),
    async deliver(uid: string, token: string, network: string, pending?: string) {
      if (!settings) return { status: 'unavailable' as const }
      const sid = pending ?? randomBytes(32).toString('hex')
      const version = randomBytes(32).toString('hex')
      const binding = signed('binding', uid, token)
      const keys = [slot(sid), 'sks:otp:cooldown:' + signed(uid), 'sks:otp:account:' + signed(uid), 'sks:otp:network:' + signed(network)]
      let code = ''
      let digest = ''
      let result: unknown = 3
      for (let attempt = 0; result === 3 && attempt < 3; attempt++) {
        code = String(randomInt(1_000_000)).padStart(6, '0')
        digest = signed('code', uid, sid, code)
        result = await redis.eval(reserve, { keys, arguments: [binding, pending ? 'resend' : 'start', version, digest] })
      }
      if (result !== 1) return { status: result === 2 ? 'limited' as const : 'invalid' as const }
      const textContent = 'Sri Kanagadhara Sweets\n\nYour administrator verification code is ' + code +
        '. It expires in five minutes. Do not share this code. If you did not attempt to sign in, disregard this message.'
      const response = await send('https://api.brevo.com/v3/smtp/email', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(7000),
        headers: { 'api-key': settings.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sender: { name: 'Sri Kanagadhara Sweets', email: settings.sender },
          to: [{ email: settings.email }], subject: 'Sri Kanagadhara Sweets — Admin Login Verification', textContent }),
      })
      void response.body?.cancel().catch(() => {})
      if (response.status !== 201) return { status: 'unavailable' as const }
      const expiresAt = Date.now() + 300_000
      if (await redis.eval(activate, {
        keys: [slot(sid)], arguments: [version, digest, String(expiresAt)],
      }) !== 1) return { status: 'invalid' as const }
      const maskedEmail = settings.email[0] + '•••@gmail.com'
      return { status: 'sent' as const, sid, maskedEmail, expiresAt, resendAt: Date.now() + 60_000 }
    },
    async verify(uid: string, token: string, sid: string, code: string) {
      if (!settings) return false
      return await redis.eval(verify, {
        keys: [slot(sid)], arguments: [signed('binding', uid, token), signed('code', uid, sid, code), String(Date.now())],
      }) === 1
    },
  }
}
