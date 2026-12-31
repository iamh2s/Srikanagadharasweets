import type { PrismaClient } from '../generated/prisma/client.js'
import { adminPath } from '../../shared/adminRoute.js'
import { storeEmail } from '../../shared/storeLocation.js'
import { paymentModeOf } from '../config/environment.js'
import { claimNotification, newOrderParameters, type Outcome, recordNotification, refundedPaise, SEND_WINDOW_HOURS } from './whatsapp.js'

// One plain email to the shop for every paid order (owner, 31 Dec), sent through Resend over the order outbox. Off without
// RESEND_API_KEY; it does not need WhatsApp. Never the customer's name, phone, street or email. Logs carry fixed events only.
// The real shop sends from its own host, which is verified at Resend, so its key can be limited to that host. The test shop
// sends from Resend's own test address, which reaches only the address of the Resend account: the shop's.
const RESEND_API = 'https://api.resend.com/emails'
const TEST_SENDER = 'onboarding@resend.dev'
export type OrderEmailConfig = { key: string, from: string, ordersPage: string, test: boolean }

export function readOrderEmail(env: Record<string, string | undefined> = process.env): OrderEmailConfig | undefined {
  const key = env.RESEND_API_KEY
  if (!key) return undefined
  if (/^re_[A-Za-z0-9_-]{10,200}$/.test(key) && URL.canParse(env.AUTH_ORIGIN ?? '')) {
    const page = new URL(adminPath + '/orders', env.AUTH_ORIGIN)
    const test = paymentModeOf({ CHECKOUT_MODE: env.CHECKOUT_MODE ?? 'off', AUTH_ORIGIN: env.AUTH_ORIGIN }) === 'test'
    return { key, from: test ? TEST_SENDER : `Sri Kanagadhara Sweets <orders@${page.hostname}>`, ordersPage: page.href, test }
  }
  console.warn(JSON.stringify({ event: 'shop_mail_config_invalid' }))
  return undefined
}

export function orderEmail(config: OrderEmailConfig, order: Parameters<typeof newOrderParameters>[0]) {
  const [number, sweets, total, place] = newOrderParameters(order)
  return { from: config.from, to: storeEmail, subject: (config.test ? 'TEST: ' : '') + 'New order ' + number,
    text: [`Order: ${number}`, `Total: ₹${total}`, `Sweets: ${sweets}`, `Town and PIN code: ${place}`, '', `Open the orders: ${config.ordersPage}`].join('\n') }
}

export async function sendOrderEmail(config: { key: string }, mail: object, rowId: string, request: typeof fetch = fetch): Promise<Outcome> {
  try {
    const response = await request(RESEND_API, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: 'Bearer ' + config.key, 'Content-Type': 'application/json', 'Idempotency-Key': rowId }, body: JSON.stringify(mail) })
    const { status } = response
    if (response.ok) {
      const id = (await response.json().catch(() => undefined) as { id?: unknown } | null | undefined)?.id
      return { kind: 'sent', id: typeof id === 'string' && /^[\w-]{1,128}$/.test(id) ? id : null }
    }
    // Resend also answers 400 for a wrong key; everything else in the request is fixed.
    if (status === 400 || status === 401 || status === 403) return { kind: 'auth', code: 'AUTH_ERROR' }
    if (status === 429) return { kind: 'retry', code: 'RATE_LIMITED' }
    return { kind: status === 409 || status >= 500 ? 'retry' : 'fail', code: 'PROVIDER_ERROR' }
  } catch (error) {
    return { kind: 'retry', code: (error as Error)?.name === 'TimeoutError' ? 'TIMEOUT' : 'PROVIDER_ERROR' }
  }
}

type Recheck = { id: string, totalPaise: number, refundedPaise: number, deliveryAddress: unknown, eligible: boolean, inWindow: boolean }
const maxRowsPerRun = 10

export function orderEmailSender(db: PrismaClient, config: OrderEmailConfig, request: typeof fetch = fetch) {
  const enqueue = () => db.$executeRaw`INSERT INTO "CommerceNotification" ("id", "orderId", "channel", "state", "attempts", "nextAttemptAt", "createdAt")
    SELECT gen_random_uuid(), o."id", 'MAIL_SHOP_ORDER', 'QUEUED', 0, now(), now() FROM "CommerceOrder" o
    WHERE o."paymentState" = 'PAID' AND o."cancelledAt" IS NULL AND o."paidAt" > now() - ${SEND_WINDOW_HOURS}::int * interval '1 hour'
      AND (o."deliveryAddress"->>'erased') IS DISTINCT FROM 'true'
      AND NOT EXISTS (SELECT 1 FROM "CommerceNotification" n WHERE n."orderId" = o."id" AND n."channel" = 'MAIL_SHOP_ORDER')
    ON CONFLICT ("orderId", "channel") DO NOTHING`

  // Re-read the order, then send unless it no longer qualifies.
  async function attempt(row: { id: string, orderId: string }): Promise<Outcome> {
    const [order] = await db.$queryRaw<Recheck[]>`
      SELECT o."id", o."totalPaise", o."deliveryAddress", ${refundedPaise} AS "refundedPaise",
        (o."paymentState" = 'PAID' AND o."cancelledAt" IS NULL) AS "eligible", (o."paidAt" > now() - ${SEND_WINDOW_HOURS}::int * interval '1 hour') AS "inWindow"
      FROM "CommerceOrder" o WHERE o."id" = ${row.orderId}::uuid`
    if ((order?.deliveryAddress as { erased?: unknown } | null)?.erased === true) return { kind: 'fail', code: 'ERASED' }
    if (!order?.eligible || order.refundedPaise >= order.totalPaise) return { kind: 'fail', code: 'NOT_ELIGIBLE' }
    if (!order.inWindow) return { kind: 'fail', code: 'GAVE_UP' }
    const [lines, offerLines] = await Promise.all([
      db.commerceOrderLine.findMany({ where: { orderId: order.id }, orderBy: { variantId: 'asc' } }),
      db.commerceOrderOfferLine.findMany({ where: { orderId: order.id }, orderBy: { offerId: 'asc' } })])
    return sendOrderEmail(config, orderEmail(config, { ...order, lines, offerLines }), row.id, request)
  }

  return { run: () => emailRound('shop_mail', { enqueue, claim: () => claimNotification(db, 'shop'), attempt, record: (row, outcome) => recordNotification(db, row, outcome) }) }
}

// One run of one kind of email: the shop's, the customers' or the form messages'. They never share a queue, so none waits for another.
export async function emailRound<Row>(event: string, { enqueue, claim, attempt, record }: { enqueue: () => Promise<number>, claim: () => Promise<Row | undefined>,
  attempt: (row: Row) => Promise<Outcome>, record: (row: Row, outcome: Outcome) => Promise<{ state: string }[]> }) {
  const counts = { enqueued: await enqueue(), sent: 0, retried: 0, failed: 0 }
  for (let n = 0; n < maxRowsPerRun; n++) {
    const row = await claim()
    if (!row) break
    const outcome = await attempt(row).catch((): Outcome => ({ kind: 'retry', code: 'PROVIDER_ERROR' }))
    if (outcome.kind === 'auth') console.warn(JSON.stringify({ event: 'shop_mail_auth_failed' })) // One event for every mail: the server's alarm looks for it.
    const [saved] = await record(row, outcome)
    if (saved?.state === 'SENT') counts.sent++
    else if (saved?.state === 'FAILED') counts.failed++
    else if (saved?.state === 'QUEUED') counts.retried++
    // Resend is busy, down or refuses the key: the rest of this kind waits too, so the next round is not held up.
    if (outcome.kind === 'retry' || outcome.kind === 'auth') break
  }
  if (Object.values(counts).some(Boolean)) console.info(JSON.stringify({ event: event + '_tick', ...counts }))
}

type Runner = { run: () => Promise<unknown> }
// One round of the message loop. The emails come last: the shop's orders, the customers', then the form messages; they run while WhatsApp is off, and a fault in one never stops the others.
export async function messageRound(whatsapp?: Runner & { runEnquiries: () => Promise<unknown> }, email?: Runner, customers?: Runner, enquiries?: Runner, receipts?: Runner) {
  try {
    await whatsapp?.run()
    await whatsapp?.runEnquiries()
  } finally {
    await email?.run().catch(() => { console.warn(JSON.stringify({ event: 'shop_mail_unavailable' })) })
    await customers?.run().catch(() => { console.warn(JSON.stringify({ event: 'customer_mail_unavailable' })) })
    await enquiries?.run().catch(() => { console.warn(JSON.stringify({ event: 'enquiry_mail_unavailable' })) })
    await receipts?.run().catch(() => { console.warn(JSON.stringify({ event: 'enquiry_receipt_unavailable' })) })
  }
}
