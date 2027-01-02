import { createHmac, randomInt, timingSafeEqual } from 'node:crypto'
import { json, Router, type RequestHandler, type Response } from 'express'
import { z } from 'zod'
import type { Prisma, PrismaClient } from '../generated/prisma/client.js'
import { adminFailure, recheckAdmin, recordAction } from './adminCatalog.js'
import { addressed, CODE_DAYS, type CustomerMailConfig, deliveryCodeMail, mailable } from './customerEmail.js'
import { sendOrderEmail } from './orderEmail.js'

// "Order delivered" (owner, 2 Jan 2027): a press emails the customer a 6-digit code, the customer tells it to the shop, and the right
// code marks the order as delivered. Only from then on is the share of a code's person to pay (couponStore.ts). The code is kept only as
// an HMAC; it is never in an answer, the audit log or the logs.
export const MAX_TRIES = 5
const MAX_SENDS = 3
const DAY = 86_400_000
const SENT = 'Delivery code sent', NOT_SENT = 'Delivery code not sent'
const errors = {
  INVALID_INPUT: [400, 'Type the 6 digits of the code.'],
  ORDER_NOT_FOUND: [404, 'Order unavailable.'],
  NOT_SENT_YET: [409, 'This order is not sent yet. First press “Send: order is on the way”.'],
  ORDER_CANCELLED: [409, 'This order is cancelled.'],
  ALREADY_DELIVERED: [409, 'This order is already delivered.'],
  NO_EMAIL: [409, 'No code can go to this customer: there is no email address.'],
  JUST_SENT: [409, 'A code was sent a moment ago. Try again in a minute.'],
  MAIL_LIMIT: [409, '3 codes were sent today. Please call the customer, or try again tomorrow.'],
  MAIL_OFF: [503, 'Emails are switched off on this server.'],
  MAIL_NOT_SENT: [503, 'The code was not sent. Try again in a minute.'],
  WRONG_CODE: [422, 'This code is not right. Ask the customer for the newest code, or send a new one.'],
  CODE_EXPIRED: [410, 'The code is too old. Send a new one.'],
  TOO_MANY_TRIES: [429, 'Too many wrong codes. Send a new one.'],
} as const
const fail = (res: Response, code: keyof typeof errors) => adminFailure(res, errors[code][0], code, errors[code][1])

type Locked = { dispatchedAt: Date | null, deliveredAt: Date | null, cancelledAt: Date | null, erased: boolean, buyerName: string | null, email: string | null }
// NO KEY, as in "dispatch": an email sender may be adding a row of this order right now.
async function lockOrder(tx: Prisma.TransactionClient, id: string) {
  const [order] = await tx.$queryRaw<Locked[]>`SELECT o."dispatchedAt", o."deliveredAt", o."cancelledAt",
      (o."deliveryAddress"->>'erased') IS NOT DISTINCT FROM 'true' AS "erased", c."name" AS "buyerName", c."email"
    FROM "CommerceOrder" o JOIN "Customer" c ON c."id" = o."customerId" WHERE o."id" = ${id}::uuid FOR NO KEY UPDATE OF o`
  return !order ? 'ORDER_NOT_FOUND' : order.cancelledAt ? 'ORDER_CANCELLED' : order.deliveredAt ? 'ALREADY_DELIVERED' : !order.dispatchedAt ? 'NOT_SENT_YET' : order
}

// Mounted inside postgresAdminRoutes, after its noStore and adminOnly (session, origin, X-SKS-Auth and CSRF checks).
export function deliveryCodeRoutes(db: PrismaClient, adminOnly: RequestHandler, now = Date.now, mail?: CustomerMailConfig, request: typeof fetch = fetch) {
  const router = Router()
  const body = json({ limit: '1kb', inflate: false })
  const orderId = z.uuid()
  // Keyed with the server's own mail key, so a copy of the database alone can't be searched for the code.
  // A new mail key ends the open codes: the admin sends a new one.
  const macOf = (key: string, id: string, code: string) => createHmac('sha256', key).update('sks:delivery-code\n' + id + '\n' + code).digest('hex')

  router.post('/orders/:orderId/delivery-code', body, async (req, res) => {
    const id = orderId.safeParse(req.params.orderId)
    if (!id.success || !z.strictObject({}).safeParse(req.body ?? {}).success) return fail(res, 'INVALID_INPUT')
    if (!await recheckAdmin(adminOnly, req, res)) return
    if (!mail) return fail(res, 'MAIL_OFF')
    const claim = await db.$transaction(async tx => {
      const order = await lockOrder(tx, id.data)
      if (typeof order === 'string') return order
      if (order.erased || !order.email || !mailable.test(order.email)) return 'NO_EMAIL'
      const sentAt = new Date(now())
      const old = await tx.deliveryCode.findUnique({ where: { orderId: id.data }, select: { sentAt: true } })
      // A double press. It is also longer than a mail can still be on its way.
      if (old && old.sentAt.getTime() > sentAt.getTime() - 15_000) return 'JUST_SENT'
      const today = (action: string) => tx.adminAuditEvent.count({ where: { reference: id.data, action, occurredAt: { gt: new Date(Date.now() - DAY) } } })
      // One that did not go out counts for nothing.
      if (await today(SENT) - await today(NOT_SENT) >= MAX_SENDS) return 'MAIL_LIMIT'
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
      // A new code replaces the old one, with fresh tries.
      const saved = { mac: macOf(mail.key, id.data, code), sentAt, expiresAt: new Date(sentAt.getTime() + CODE_DAYS * DAY), wrongTries: 0 }
      await tx.deliveryCode.upsert({ where: { orderId: id.data }, create: { orderId: id.data, ...saved }, update: saved })
      const { id: key } = await recordAction(tx, res, SENT, id.data)
      return { ...saved, key, message: addressed(mail, deliveryCodeMail({ id: id.data, buyerName: order.buyerName }, code), order.email) }
    }, { isolationLevel: 'ReadCommitted' })
    if (typeof claim === 'string') return fail(res, claim)
    // After the transaction, so no lock waits for the mail.
    const result = await sendOrderEmail(mail, claim.message, claim.key, request)
    if (result.kind === 'auth') console.warn(JSON.stringify({ event: 'shop_mail_auth_failed' }))
    if (result.kind !== 'sent') {
      await db.deliveryCode.deleteMany({ where: { orderId: id.data, mac: claim.mac } })
      await recordAction(db, res, NOT_SENT, id.data)
      return fail(res, 'MAIL_NOT_SENT')
    }
    res.json({ data: { sentAt: claim.sentAt, expiresAt: claim.expiresAt } })
  })

  router.post('/orders/:orderId/delivered', body, async (req, res) => {
    const id = orderId.safeParse(req.params.orderId)
    const input = z.strictObject({ code: z.string().regex(/^\d{6}$/) }).safeParse(req.body)
    if (!id.success || !input.success) return fail(res, 'INVALID_INPUT')
    if (!await recheckAdmin(adminOnly, req, res)) return
    if (!mail) return fail(res, 'MAIL_OFF')
    const outcome = await db.$transaction(async tx => {
      const order = await lockOrder(tx, id.data)
      if (typeof order === 'string') return order
      const deliveredAt = new Date(now())
      const saved = await tx.deliveryCode.findUnique({ where: { orderId: id.data } })
      if (!saved || saved.expiresAt <= deliveredAt) return 'CODE_EXPIRED'
      if (saved.wrongTries >= MAX_TRIES) return 'TOO_MANY_TRIES'
      if (!timingSafeEqual(Buffer.from(saved.mac, 'hex'), Buffer.from(macOf(mail.key, id.data, input.data.code), 'hex'))) {
        await tx.deliveryCode.update({ where: { orderId: id.data }, data: { wrongTries: { increment: 1 } } })
        // Noted, so that guessing shows.
        await recordAction(tx, res, 'Wrong delivery code', id.data)
        return saved.wrongTries + 1 >= MAX_TRIES ? 'TOO_MANY_TRIES' : 'WRONG_CODE'
      }
      // Gone with its first use.
      await tx.deliveryCode.delete({ where: { orderId: id.data } })
      await tx.commerceOrder.update({ where: { id: id.data }, data: { deliveredAt } })
      await recordAction(tx, res, 'Order delivered', id.data)
      return { deliveredAt }
    }, { isolationLevel: 'ReadCommitted' })
    if (typeof outcome === 'string') return fail(res, outcome)
    res.json({ data: outcome })
  })
  return router
}
