import { createHmac, randomInt, timingSafeEqual } from 'node:crypto'
import nodemailer from 'nodemailer'
import type { PayoutMail } from '../../shared/codeGift.js'
import type { createFoundation } from './foundation.js'
import { rupees } from './whatsapp.js'
import { countCaps } from './whatsappVerify.js'

// "Has the money arrived?" (docs/cancel-and-code-owners-spec.md, part 2): after "I paid" the person gets a code by e-mail,
// and tells it to the shop once the money is there. The code is kept only as an HMAC. Nothing here logs an address, a code
// or a provider's answer, and a mail that fails never changes the payment.
type Redis = Pick<ReturnType<typeof createFoundation>['redis'], 'eval' | 'set' | 'del' | 'get'>
type SendMail = (to: string, subject: string, text: string) => Promise<void>
const dayMs = 24 * 60 * 60_000
const CODE_TTL_SECONDS = 7 * 24 * 60 * 60
// The tries belong to the payment, not to one code: a new code gives no new ones.
const MAX_TRIES = 5
const TRIES_TTL_SECONDS = 400 * 24 * 60 * 60
const MAILS_PER_PAYMENT_DAY = 3
const MAILS_PER_DAY = 20
const triesKey = (id: string) => 'sks:payout-tries:' + id
const codeKey = (id: string) => 'sks:payout-code:' + id
// Counts the try first, then hands out the stored HMAC ('' when there is none).
const attempt = `local n=redis.call('INCR',KEYS[1])
redis.call('EXPIRE',KEYS[1],ARGV[2])
if n>tonumber(ARGV[1]) then return {n,''} end
return {n,redis.call('GET',KEYS[2]) or ''}`

// The shop's own Gmail, over TLS only. Own names, never GMAIL_*, which start the old reference mails.
export function shopMailer({ SHOP_MAIL_USER: user, SHOP_MAIL_APP_PASSWORD: pass }: Record<string, string | undefined>) {
  if (!user || !pass) return undefined
  const mail = nodemailer.createTransport({
    host: 'smtp.gmail.com', port: 465, secure: true, auth: { user, pass: pass.replace(/\s/g, '') },
    dnsTimeout: 5_000, connectionTimeout: 5_000, greetingTimeout: 5_000, socketTimeout: 10_000,
    disableFileAccess: true, disableUrlAccess: true,
  })
  const send: SendMail = async (to, subject, text) => {
    const result = await mail.sendMail({ from: { name: 'Sri Kanagadhara Sweets', address: user }, to: { name: '', address: to }, subject, text })
    if (!result.accepted.length) throw new Error('Mail not accepted')
  }
  // The key comes from the mail password: it is secret and stays the same after a restart, so a code lives its 7 days.
  return { send, key: createHmac('sha256', pass).update('sks:payout-code').digest() }
}

export function payoutCodes(redis: Redis, { send, key }: { send: SendMail, key: Buffer }) {
  const mac = (id: string, code: string) => createHmac('sha256', key).update(id + '\n' + code).digest()
  return {
    async send(payout: { id: string, amountPaise: number }, couponCode: string, email: string | null, requestId: unknown):
      Promise<{ mail: PayoutMail } | { refused: 'TOO_MANY_CODES' | 'TOO_MANY_ATTEMPTS' }> {
      if (!email) return { mail: 'NO_ADDRESS' }
      if (Number(await redis.get(triesKey(payout.id))) >= MAX_TRIES) return { refused: 'TOO_MANY_ATTEMPTS' }
      const [open] = await redis.eval(countCaps, { keys: ['sks:payout-mail:' + payout.id, 'sks:payout-mail-day'],
        arguments: [String(MAILS_PER_PAYMENT_DAY), String(MAILS_PER_DAY), String(dayMs), String(dayMs)] }) as [number]
      if (!open) return { refused: 'TOO_MANY_CODES' }
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
      // A new code replaces the old one.
      await redis.set(codeKey(payout.id), mac(payout.id, code).toString('hex'), { EX: CODE_TTL_SECONDS })
      try {
        await send(email, 'Payment for your code ' + couponCode, `Sri Kanagadhara Sweets has paid you ₹${rupees(payout.amountPaise)} for the code ${couponCode}.

When the money is in your account, tell the shop this code: SKS-${code}
Do not share it before the money has arrived.

Give this code to the shop only to confirm a payment you received. Never share any bank or UPI code with anyone, including us.`)
        return { mail: 'SENT' }
      } catch {
        await redis.del(codeKey(payout.id))
        console.warn(JSON.stringify({ event: 'payout_mail_failed', requestId }))
        return { mail: 'FAILED' }
      }
    },
    // One answer for a wrong and an expired code. The caller marks the payment, which can happen only once.
    async check(id: string, code: string): Promise<'RIGHT' | 'WRONG' | 'TOO_MANY_ATTEMPTS'> {
      const [tries, stored] = await redis.eval(attempt, { keys: [triesKey(id), codeKey(id)],
        arguments: [String(MAX_TRIES), String(TRIES_TTL_SECONDS)] }) as [number, string]
      if (tries > MAX_TRIES) return 'TOO_MANY_ATTEMPTS'
      const expected = Buffer.from(stored, 'hex')
      const given = mac(id, code)
      return expected.length === given.length && timingSafeEqual(expected, given) ? 'RIGHT' : 'WRONG'
    },
    done: (id: string) => redis.del(codeKey(id)),
  }
}
