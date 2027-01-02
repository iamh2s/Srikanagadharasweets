import { DELIVERY_REFUSED, REFUND_BUSINESS_DAYS } from '../../shared/cancelRule.js'
import { phoneHoursText, storeEmail, storePhone } from '../../shared/storeLocation.js'
import { GRIEVANCE_PROMISE } from '../../shared/supportTopics.js'
import { button, card, esc, facts, note, page, plain, words } from '../../shared/mailDesign.js'
import { paymentModeOf } from '../config/environment.js'
import { Prisma, type PrismaClient } from '../generated/prisma/client.js'
import type { OrderMailName } from '../../shared/orderMails.js'
import { emailRound, type OrderEmailConfig, sendOrderEmail } from './orderEmail.js'
import { courierBackPaise } from './orderStage.js'
import { trustedShortUrl } from './paymentLinks.js'
import { buyerFirstName, cancelledParameters, cancelReturnsCourier, claimNotification, courierChannel, deliveryChargeParameters, dispatchParameters, handSentAt, istTime, orderParameters, type Outcome, PAY_BUTTON_BASE, payButtonSuffix,
  recordNotification, refundedPaise, REQUEST_TOPICS, rupees, SEND_WINDOW_HOURS, sweetsText } from './whatsapp.js'

// The customer's own order emails (owner, 31 Dec: no WhatsApp for now): the words and the look. Each is a colour version and
// its plain twin. The only customer text in them is the first name the WhatsApp messages use too, and every value is escaped.
export type CustomerMail = { subject: string, text: string, html: string }
type Facts = [string, string][]

const number = (id: string) => id.slice(0, 8).toUpperCase()
const lines = (rows: Facts) => rows.map(([label, value]) => label + ': ' + value).join('\n')
const mail = (subject: string, name: string, text: string[], title: string, body: string): CustomerMail => ({ subject, text: plain(name, text),
  html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(subject)}</title></head><body style="margin:0;padding:0">${page(title, name, body)}</body></html>` })

export function confirmedMail(order: Parameters<typeof orderParameters>[0] & Parameters<typeof sweetsText>[0] & { deliveryPaise: number }, ordersPage: string) {
  const [name, , paid, date, slot] = orderParameters(order)
  const rows: Facts = [['You paid', '₹' + paid], ['Sweets', sweetsText(order).replaceAll(' × ', '\u00a0×\u00a0')], ['Delivery', date + ', ' + slot]]
  // A delivery charge of 0 means "asked later, on a link of its own" (src/data/courier.ts).
  const later = order.deliveryPaise ? [] : ['The delivery charge is not included. We will send it to you by email, with a payment link. ' + DELIVERY_REFUSED]
  return mail(`Your order ${number(order.id)} is confirmed`, name, ['thank you! We have your payment and your order is confirmed.',
    lines([['Order', number(order.id)], ...rows]), ...later, 'See your order: ' + ordersPage],
  'Order<br>confirmed', words('thank you! We have your payment and your order is confirmed.') + card('YOUR ORDER', number(order.id), facts(...rows))
    + later.map(note).join('') + button(esc(ordersPage), 'See my order'))
}

export function paymentFailedMail(order: { id: string, buyerName: string | null, totalPaise: number } & Parameters<typeof sweetsText>[0], shop: string) {
  const rows: Facts = [['Order', number(order.id)], ['Sweets', sweetsText(order).replaceAll(' × ', '\u00a0×\u00a0')]]
  const what = 'your payment did not go through, so your order is not confirmed.', back = 'If your bank took the money, it usually comes back by itself within 5 to 7 working days.'
  const amount = '₹' + rupees(order.totalPaise), notBack = 'Not back after 7 working days?', checkout = shop + '/checkout', contact = shop + '/contact'
  return mail(`Payment failed for your order ${number(order.id)}`, buyerFirstName(order.buyerName), [what, lines([...rows, ['Not paid', amount]]), 'Try again: ' + checkout, back, notBack + ' Write to us on our contact page: ' + contact],
    'Payment<br>failed', words(what) + card('NOT PAID', amount, facts(...rows)) + button(esc(checkout), 'Try again') + note(back)
      + note(`${notBack} <a href="${esc(contact)}" style="color:inherit">Write to us on our contact page</a>.`))
}

// deliveryBackPaise: a delivery charge paid on its own link that goes back too; 0 when there is none or it stays.
export function cancelledMail(order: Parameters<typeof cancelledParameters>[0] & { totalPaise: number, deliveryBackPaise?: number }) {
  const { deliveryBackPaise = 0 } = order
  const [name, , back] = cancelledParameters({ ...order, refundedPaise: order.refundedPaise + deliveryBackPaise })
  const kept = order.totalPaise - order.refundedPaise
  const rows: Facts = [['Order', number(order.id)], ['You paid', '₹' + rupees(order.totalPaise)],
    ...(deliveryBackPaise ? [['You paid for delivery', '₹' + rupees(deliveryBackPaise)] satisfies [string, string]] : []),
    ...(kept > 0 ? [['Cancellation charge', '₹' + rupees(kept)] satisfies [string, string]] : []), ['Goes back to you', '₹' + back]]
  const when = `The money goes back to your original payment method within ${REFUND_BUSINESS_DAYS} business days.`
  return mail(`Your order ${number(order.id)} is cancelled`, name, ['your order is cancelled.', lines(rows), when],
    'Order<br>cancelled', words('your order is cancelled.') + card('YOU GET BACK', '₹' + back, facts(...rows)) + note(when))
}

export function deliveryChargeMail(order: Parameters<typeof deliveryChargeParameters>[0], payLink: string) {
  const [name, , courier, fee, total] = deliveryChargeParameters(order)
  const rows: Facts = [['Order', number(order.id)], ['Courier', '₹' + courier], ['Online payment fee (3%)', '₹' + fee], ['Total', '₹' + total]]
  const days = 'The link works for 7 days.'
  return mail(`Delivery charge for your order ${number(order.id)}: ₹${total}`, name, ['this is the delivery charge for your order. Please pay it with the link below.',
    lines(rows), 'Pay now: ' + payLink, days, DELIVERY_REFUSED],
  'Delivery<br>charge', words('this is the delivery charge for your order. Please pay it with the button.') + card('PLEASE PAY', '₹' + total, facts(...rows))
    + button(esc(payLink), 'Pay now', days + ' Or open this page:') + note(DELIVERY_REFUSED))
}

export function dispatchMail(order: Parameters<typeof dispatchParameters>[0]) {
  const [name, , courier, tracking] = dispatchParameters(order)
  const rows: Facts = [['Courier', courier], ['Tracking number', tracking]]
  return mail(`Your order ${number(order.id)} is on the way`, name, ['good news: your sweets are on the way.', lines([['Order', number(order.id)], ...rows])],
    'On<br>the way', words('good news: your sweets are on the way.') + card('YOUR ORDER', number(order.id), facts(...rows)))
}

// "Order delivered" (deliveryCode.ts): the customer tells this code to the shop, which then marks the order as delivered.
export const CODE_DAYS = 3
export function deliveryCodeMail(order: { id: string, buyerName: string | null }, code: string) {
  const what = 'have your sweets arrived? Then please tell this code to our shop.', shown = code.slice(0, 3) + ' ' + code.slice(3)
  const notes = [`You can tell it when we call you, or just reply to this email. Our number: ${storePhone}.`,
    'Your sweets have not arrived? Then keep the code and call us.', `The code works for ${CODE_DAYS} days. Only the newest code works.`]
  return mail(`Your delivery code for order ${number(order.id)}`, buyerFirstName(order.buyerName), [what, lines([['Order', number(order.id)], ['Your code', shown]]), ...notes],
    'Delivery<br>code', words(what) + card('YOUR CODE', shown, facts(['Order', number(order.id)])) + notes.map(note).join(''))
}

// The receipt for a form sent while signed in. `topic` is one of our own words (enquiryTopic), and nothing typed in the form is in it.
export function receiptMail(enquiry: { id: string, createdAt: Date }, topic: string, buyerName: string | null) {
  const found = buyerFirstName(buyerName), name = found === 'there' ? '' : found
  const what = topic === REQUEST_TOPICS.bulk ? 'bulk order request' : topic === REQUEST_TOPICS.festival ? 'festival order request' : topic === REQUEST_TOPICS.concern ? 'concern' : 'message'
  const thanks = 'thank you for writing to us. Your message is with our shop.'
  const rows: Facts = [['Request number', enquiry.id], ['About', topic], ['Sent', istTime(enquiry.createdAt)]]
  const notes = [topic === REQUEST_TOPICS.concern ? GRIEVANCE_PROMISE : 'We read it and call you or write back to you.',
    `Need it sooner? Call ${storePhone}, ${phoneHoursText.replace('Call us: ', '')}.`, 'You get this email because this form was sent while you were signed in on our website.']
  return mail(`We have received your ${what} (${number(enquiry.id)})`, name, [thanks, lines(rows), ...notes],
    'Message<br>received', words(thanks) + card('YOUR REQUEST', number(enquiry.id), facts(...rows)) + notes.map(note).join(''))
}

// Where they go: the address of the customer's account (the verified sign-in address), never one typed at the checkout. The real
// shop writes from its own host, the same sender as the shop's own email. The test shop writes only to the shop, marked TEST. With the checkout off the server can't
// tell the two apart, so it writes to no customer.
export type CustomerMailConfig = { key: string, from: string, ordersPage: string, test: boolean }
export function readCustomerMail(shop: OrderEmailConfig | undefined, env: Record<string, string | undefined> = process.env): CustomerMailConfig | undefined {
  const mode = paymentModeOf({ CHECKOUT_MODE: env.CHECKOUT_MODE ?? 'off', AUTH_ORIGIN: env.AUTH_ORIGIN })
  if (!shop || !mode) return undefined
  const origin = new URL(env.AUTH_ORIGIN!)
  return { key: shop.key, from: shop.from, ordersPage: origin.origin + '/account/orders', test: mode === 'test' }
}
export const addressed = (config: CustomerMailConfig, mail: CustomerMail, email: string) => ({ ...mail, from: config.from, reply_to: storeEmail,
  ...(config.test ? { to: storeEmail, subject: 'TEST: ' + mail.subject } : { to: email }) })

export const mailable = /^[^\s@<>",;]+@[^\s@<>",;]+$/

/** One row per courier link, as on WhatsApp. */
export const mailLinkChannel = (linkId: string) => courierChannel(linkId).replace('WA_', 'ML_')

/** The courier link itself ends 7 days after it was made (deliveryQuoteService.ts). */
export const LINK_DAYS = 7
const handNames: Record<string, OrderMailName> = { MAIL_CONFIRMED: 'order_confirmed', MAIL_PAY_FAILED: 'payment_failed', MAIL_CANCELLED: 'order_cancelled', MAIL_DISPATCH: 'order_on_its_way' }

type Recheck = { id: string, erased: boolean, buyerName: string | null, email: string | null, paid: boolean, payFailed: boolean, waited: boolean, cancelledAt: Date | null, inWindow: boolean, linkWorks: boolean,
  totalPaise: number, refundedPaise: number, deliveryPaise: number, dispatchDate: Date, deliverySlot: string, deliveryMinDays: number | null, deliveryMaxDays: number | null,
  dispatchedAt: Date | null, courierName: string | null, trackingNumber: string | null,
  deliveryChargeStatus: string, deliveryChargePaise: number | null, deliveryPaidAt: Date | null, deliveryLinkId: string | null, deliveryLinkUrl: string | null }

// How long the email about a failed payment waits. It must stay longer than the time in which Razorpay still takes an approved payment
// (12 minutes, captureWindow in commercePayments.ts), or someone reads "not paid" and the money still arrives.
export const PAY_FAILED_WAIT_MINUTES = 15
const waited = Prisma.sql`p."failedAt" <= now() - ${PAY_FAILED_WAIT_MINUTES}::int * interval '1 minute'`

// The last try to pay the order "o" (payment row "p") failed and nothing else happened since: no money, no check, no cancel, no other paid order of this customer. orderMails.ts has the same rule.
const payFailed = Prisma.sql`(p."failedAt" IS NOT NULL AND p."reportedAt" IS NULL AND o."paymentState" = 'UNPAID' AND o."quoteState" IS NULL AND o."cancelledAt" IS NULL
  AND NOT EXISTS (SELECT 1 FROM "CommerceCapture" k WHERE k."orderId" = o."id")
  AND NOT EXISTS (SELECT 1 FROM "CommerceOrder" x WHERE x."customerId" = o."customerId" AND x."paidAt" > p."failedAt"))`

export function customerEmailSender(db: PrismaClient, config: CustomerMailConfig, request: typeof fetch = fetch,
  // commercePayments.ts: asks Razorpay. Without it no "payment failed" email goes out.
  stillFailed: (orderId: string) => Promise<'failed' | 'later' | 'no'> = async () => 'no') {
  // Found from stored data, so no payment, cancel or courier route knows about them. When a courier link was made is only in the
  // audit log, written with the link; without that check every open link would be mailed on the first run.
  const enqueueEvents = () => db.$executeRaw`WITH since AS (SELECT now() - ${SEND_WINDOW_HOURS}::int * interval '1 hour' AS "at")
    INSERT INTO "CommerceNotification" ("id", "orderId", "channel", "state", "attempts", "nextAttemptAt", "createdAt")
    SELECT gen_random_uuid(), o."id", m."channel", 'QUEUED', 0, now(), now()
    FROM since, "CommerceOrder" o JOIN "Customer" c ON c."id" = o."customerId" CROSS JOIN LATERAL (SELECT ${refundedPaise} AS "back") r
    CROSS JOIN LATERAL (VALUES
      ('MAIL_CONFIRMED', o."cancelledAt" IS NULL AND r."back" < o."totalPaise" AND o."paidAt" > since."at"),
      ('MAIL_CANCELLED', o."cancelledAt" > since."at" AND (r."back" > 0 OR (o."deliveryChargeStatus" = 'PAID' AND ${cancelReturnsCourier}))),
      ('MAIL_DISPATCH', o."cancelledAt" IS NULL AND r."back" < o."totalPaise" AND o."dispatchedAt" > since."at"),
      ('ML_DC_' || left(encode(sha256(convert_to(o."deliveryLinkId", 'UTF8')), 'hex'), 10), o."cancelledAt" IS NULL AND r."back" < o."totalPaise"
        AND o."deliveryChargeStatus" = 'SENT' AND o."deliveryLinkUrl" LIKE ${PAY_BUTTON_BASE + '%'} AND EXISTS (SELECT 1 FROM "AdminAuditEvent" a
          WHERE a."action" = 'Delivery charge sent' AND a."reference" = o."id"::text AND a."occurredAt" > since."at"))) AS m("channel", "wanted")
    WHERE o."paymentState" = 'PAID' AND GREATEST(o."paidAt", o."cancelledAt", o."dispatchedAt",
        CASE WHEN o."deliveryChargeStatus" = 'SENT' THEN now() END) > since."at"
      AND m."wanted" AND c."email" IS NOT NULL AND (o."deliveryAddress"->>'erased') IS DISTINCT FROM 'true'
      AND NOT EXISTS (SELECT 1 FROM "CommerceNotification" n WHERE n."orderId" = o."id" AND n."channel" = m."channel")
    ON CONFLICT ("orderId", "channel") DO NOTHING`
  // A failed payment, once per order.
  const enqueueFailed = () => db.$executeRaw`
    INSERT INTO "CommerceNotification" ("id", "orderId", "channel", "state", "attempts", "nextAttemptAt", "createdAt")
    SELECT gen_random_uuid(), o."id", 'MAIL_PAY_FAILED', 'QUEUED', 0, now(), now()
    FROM "CommercePayment" p JOIN "CommerceOrder" o ON o."id" = p."orderId" JOIN "Customer" c ON c."id" = o."customerId"
    WHERE ${waited} AND p."failedAt" > now() - ${SEND_WINDOW_HOURS}::int * interval '1 hour' AND ${payFailed}
      AND c."email" IS NOT NULL AND (o."deliveryAddress"->>'erased') IS DISTINCT FROM 'true'
      AND NOT EXISTS (SELECT 1 FROM "CommerceNotification" n WHERE n."orderId" = o."id" AND n."channel" = 'MAIL_PAY_FAILED')
    ON CONFLICT ("orderId", "channel") DO NOTHING`
  const enqueue = async () => await enqueueEvents() + await enqueueFailed()

  // Re-read the order, then send unless the email no longer fits.
  async function attempt(row: { id: string, orderId: string, channel: string, claimToken: string }): Promise<Outcome> {
    const fail = (code: 'ERASED' | 'NOT_ELIGIBLE' | 'GAVE_UP'): Outcome => ({ kind: 'fail', code })
    const [order] = await db.$queryRaw<Recheck[]>`
      SELECT o."id", e."erased", CASE WHEN NOT e."erased" THEN c."name" END AS "buyerName", CASE WHEN NOT e."erased" THEN c."email" END AS "email", o."paymentState" = 'PAID' AS "paid", COALESCE(${payFailed}, false) AS "payFailed", COALESCE(${waited}, false) AS "waited", o."cancelledAt", o."totalPaise", ${refundedPaise} AS "refundedPaise",
        COALESCE(GREATEST(${handSentAt(handNames[row.channel] ?? 'delivery_charge')}, CASE ${row.channel} WHEN 'MAIL_CONFIRMED' THEN o."paidAt" WHEN 'MAIL_PAY_FAILED' THEN p."failedAt" WHEN 'MAIL_CANCELLED' THEN o."cancelledAt" WHEN 'MAIL_DISPATCH' THEN GREATEST(o."dispatchedAt",
            (SELECT max(a."occurredAt") FROM "AdminAuditEvent" a WHERE a."action" = 'Order on the way sent again' AND a."reference" = o."id"::text))
          ELSE l."madeAt" END) > now() - ${SEND_WINDOW_HOURS}::int * interval '1 hour', false) AS "inWindow",
        COALESCE(l."madeAt" > now() - ${LINK_DAYS}::int * interval '1 day', false) AS "linkWorks",
        o."deliveryPaise", o."dispatchDate", o."deliverySlot", o."deliveryMinDays", o."deliveryMaxDays", o."dispatchedAt", o."courierName", o."trackingNumber",
        o."deliveryChargeStatus"::text AS "deliveryChargeStatus", o."deliveryChargePaise", o."deliveryPaidAt", o."deliveryLinkId", o."deliveryLinkUrl"
      FROM "CommerceOrder" o JOIN "Customer" c ON c."id" = o."customerId" LEFT JOIN "CommercePayment" p ON p."orderId" = o."id"
        CROSS JOIN LATERAL (SELECT (o."deliveryAddress"->>'erased') IS NOT DISTINCT FROM 'true' AS "erased") e
        CROSS JOIN LATERAL (SELECT max(a."occurredAt") AS "madeAt" FROM "AdminAuditEvent" a WHERE a."action" = 'Delivery charge sent' AND a."reference" = o."id"::text) l WHERE o."id" = ${row.orderId}::uuid`
    if (order?.erased) return fail('ERASED')
    const failedMail = row.channel === 'MAIL_PAY_FAILED'
    if (!(failedMail ? order?.payFailed : order?.paid) || !order.email || !mailable.test(order.email)) return fail('NOT_ELIGIBLE')
    const { email } = order
    if (failedMail && order.inWindow) {
      const answer = order.waited ? await stillFailed(order.id) : 'later'
      // A newer failure: without this row the next rounds make a new one when its own wait is over.
      if (answer === 'later') await db.commerceNotification.deleteMany({ where: { id: row.id, claimToken: row.claimToken } })
      if (answer !== 'failed') return fail('NOT_ELIGIBLE')
    }
    const send = async (mail: CustomerMail) => order.inWindow ? sendOrderEmail(config, addressed(config, mail, email), row.id, request) : fail('GAVE_UP')
    if (row.channel === 'MAIL_CANCELLED') {
      const deliveryBackPaise = courierBackPaise(order, order.refundedPaise)
      return order.cancelledAt && order.refundedPaise + deliveryBackPaise > 0 ? send(cancelledMail({ ...order, deliveryBackPaise })) : fail('NOT_ELIGIBLE')
    }
    if (order.cancelledAt || order.refundedPaise >= order.totalPaise) return fail('NOT_ELIGIBLE')
    if (row.channel === 'MAIL_DISPATCH') return order.dispatchedAt ? send(dispatchMail(order)) : fail('NOT_ELIGIBLE')
    if (row.channel === 'MAIL_CONFIRMED' || failedMail) {
      const [lines, offerLines] = await Promise.all([
        db.commerceOrderLine.findMany({ where: { orderId: order.id }, orderBy: { variantId: 'asc' } }),
        db.commerceOrderOfferLine.findMany({ where: { orderId: order.id }, orderBy: { offerId: 'asc' } })])
      const items = { ...order, lines, offerLines }
      return send(failedMail ? paymentFailedMail(items, new URL(config.ordersPage).origin) : confirmedMail(items, config.ordersPage))
    }
    if (order.deliveryChargeStatus !== 'SENT' || !order.linkWorks || order.deliveryChargePaise === null || !order.deliveryLinkId || mailLinkChannel(order.deliveryLinkId) !== row.channel
      || !order.deliveryLinkUrl || !trustedShortUrl(order.deliveryLinkUrl) || !payButtonSuffix(order.deliveryLinkUrl)) return fail('NOT_ELIGIBLE')
    return send(deliveryChargeMail({ ...order, deliveryChargePaise: order.deliveryChargePaise }, order.deliveryLinkUrl))
  }

  return { run: () => emailRound('customer_mail', { enqueue, claim: () => claimNotification(db, 'customers'), attempt, record: (row, outcome) => recordNotification(db, row, outcome) }) }
}
