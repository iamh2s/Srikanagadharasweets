import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Router, json, type ErrorRequestHandler, type RequestHandler, type Response } from 'express'
import { rateLimit, type Store } from 'express-rate-limit'
import { z } from 'zod'
import { Prisma, type PrismaClient } from '../generated/prisma/client.js'
import { recentAdminAuth } from '../security/identity.js'
import { adminFailure, recheckAdmin, recordAction } from './adminCatalog.js'
import type { createFoundation } from './foundation.js'
import { courierRefundDue, missingRefund } from './orderStage.js'
import { canonicalGmail } from './superAdminManagement.js'
import { customerOwner, knownEnquiryKey, knownKey } from './whatsappVerify.js'

// Customer data deletion (docs/customer-data-deletion-spec.md). Nothing here logs, stores or hashes the identifier.
export const erasureLedgerKey = 'sks:erasure:ledger'
const largePaise = 5_000_000
const dailyCap = 10
const maxAttempts = 20
const uuid = z.uuid()
const extraCaptures = new Set(['DUPLICATE_CAPTURE', 'QUOTE_SUPERSEDED', 'MULTIPLE_CAPTURES'])
type Redis = Pick<ReturnType<typeof createFoundation>['redis'], 'sAdd' | 'sMembers' | 'get' | 'del'>
type Db = PrismaClient | Prisma.TransactionClient
export type FirebaseAccounts = { revokeRefreshTokens: (uid: string) => Promise<unknown>, deleteUser: (uid: string) => Promise<unknown> }
type Identifier = { kind: 'email' | 'phone', value: string }
type Blocked = { code: 'ADMIN_ACCOUNT' } | { code: 'OPEN_ORDER' | 'PAYMENT_IN_REVIEW', orders: string[] } | null

const text = (value: unknown) => typeof value === 'string' ? value : undefined
const sha = (value: string) => createHash('sha256').update(value).digest('hex')
const record = (value: unknown) => (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
const count = (n: number, one: string, many = one + 's') => n + ' ' + (n === 1 ? one : many)
const orderNumber = (id: string) => id.slice(0, 8).toUpperCase()

// §4: Gmail and googlemail fold dots and +tags; every other domain is only lower-cased. Both sides go through this.
export function normaliseEmail(value: unknown) {
  if (typeof value !== 'string') return null
  const email = value.trim().toLowerCase()
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null
  const [mailbox, domain] = email.split('@')
  if (domain !== 'gmail.com' && domain !== 'googlemail.com') return email
  const folded = canonicalGmail(mailbox + '@gmail.com')
  return folded.startsWith('@') ? null : folded
}
export function normalisePhone(value: unknown) {
  if (typeof value !== 'string') return null
  return /^(?:\+91|0)?([6-9]\d{9})$/.exec(value.replace(/[\s-]/g, ''))?.[1] ?? null
}
export function parseIdentifier(value: unknown): Identifier | null {
  if (typeof value !== 'string' || value.length > 254) return null
  const email = value.includes('@') ? normaliseEmail(value) : null
  if (email) return { kind: 'email', value: email }
  const phone = value.includes('@') ? null : normalisePhone(value)
  return phone ? { kind: 'phone', value: phone } : null
}
export function maskEmail(email?: string | null) {
  const [mailbox, domain] = email?.trim().toLowerCase().split('@') ?? []
  return mailbox !== undefined && domain ? mailbox.slice(0, 2) + '***@' + domain : null
}
export function maskPhone(phone?: string | null) {
  const digits = phone?.replace(/\D/g, '') ?? ''
  return digits.length >= 4 ? '******' + digits.slice(-4) : null
}
// Auditor L5: never a uid, and never the Gmail fallback the Super Admin page uses.
export const adminDisplayName = (admin?: { displayName: string | null, isOwner: boolean } | null) =>
  !admin ? 'Former administrator' : admin.displayName?.trim() || (admin.isOwner ? 'Store owner' : 'Super Admin')

type Buyer = { name: string | null, street?: string, city?: string, state?: string, pin?: string }
// §3.1 and I3: state and PIN stay; at ₹50,000 or more the invoice keeps the delivery address and, on the buyer's
// erasure, the buyer's name and address. Idempotent, so the ledger can apply it again after a restore.
export function scrubbedAddress(address: unknown, large: boolean, buyer?: Buyer) {
  const from = record(address)
  const prior = from.erased === true ? record(from.invoice) as Prisma.InputJsonObject : undefined
  const invoice: Record<string, Prisma.InputJsonValue | null | undefined> = { ...prior }
  if (!prior) invoice.delivery = { street: text(from.street), city: text(from.city), state: text(from.state), pincode: text(from.pincode) }
  if (buyer && !invoice.buyer) invoice.buyer = buyer
  return { erased: true, state: text(from.state), pincode: text(from.pincode), ...(large && Object.keys(invoice).length ? { invoice } : {}) }
}
const sameJson = (stored: unknown, next: unknown) => isDeepStrictEqual(stored, JSON.parse(JSON.stringify(next)))

type OrderFlags = { id: string, customerId: string, large: boolean, open: boolean, review: boolean }
// §7, for orders of the matched customers and the matched gift orders. L3: an APPLIED capture and a fully refunded
// extra capture are settled.
async function orderFlags(db: Db, customerIds: string[], orderIds: string[], now: number) {
  const rows = await db.commerceOrder.findMany({
    where: { OR: [{ customerId: { in: customerIds } }, { id: { in: orderIds } }] }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, customerId: true, totalPaise: true, paymentState: true, quoteState: true, heldUntil: true, dispatchedAt: true,
      cancelledAt: true, cancelRefundPaise: true, deliveryChargeStatus: true, deliveryChargePaise: true, deliveryPaidAt: true, deliveryRefundedAt: true,
      refunds: { select: { state: true, providerPaymentId: true, amountPaise: true } },
      captures: { select: { providerPaymentId: true, reason: true, amountPaise: true } } },
  })
  const own = (order: typeof rows[number]) => ({ ...order, refunds: order.refunds.filter(refund => refund.providerPaymentId === null) })
  return rows.map((order): OrderFlags => ({
    id: order.id, customerId: order.customerId, large: order.totalPaise >= largePaise,
    open: order.quoteState === 'AWAITING_QUOTE' || (order.paymentState === 'PAID' && !order.dispatchedAt && !order.cancelledAt) ||
      (order.paymentState === 'UNPAID' && (order.quoteState === null || order.quoteState === 'QUOTED') && order.heldUntil.getTime() > now),
    // Also a cancel whose approved money has not all gone back (its refund failed), or a paid courier charge that is due back.
    review: order.paymentState === 'PAYMENT_REVIEW' ||
      missingRefund(own(order)) > 0 || courierRefundDue(own(order)) ||
      order.refunds.some(refund => refund.state === 'UNCONFIRMED' || refund.state === 'PENDING') ||
      order.captures.some(capture => capture.reason === 'UNVERIFIED' || (extraCaptures.has(capture.reason) && capture.amountPaise - order.refunds
        .filter(refund => refund.providerPaymentId === capture.providerPaymentId && refund.state !== 'FAILED')
        .reduce((sum, refund) => sum + refund.amountPaise, 0) > 0)),
  }))
}
const blockedBy = (admin: boolean, orders: OrderFlags[]): Blocked => {
  const open = orders.filter(order => order.open)
  const review = orders.filter(order => order.review)
  return admin ? { code: 'ADMIN_ACCOUNT' } : open.length ? { code: 'OPEN_ORDER', orders: open.map(order => orderNumber(order.id)) }
    : review.length ? { code: 'PAYMENT_IN_REVIEW', orders: review.map(order => orderNumber(order.id)) } : null
}

// §4: the matches for one identifier, with their counts, §7 refusals and the preview hash.
// shortcut: scans every live customer, enquiry and order contact in memory, fine at this shop's thousands of rows;
// move to stored normalized columns with indexes if the tables pass about 50,000 rows.
async function plan(db: Db, identity: Identifier) {
  const now = Date.now()
  const same = (value: unknown) => (identity.kind === 'email' ? normaliseEmail(value) : normalisePhone(value)) === identity.value
  const customers = (await db.customer.findMany({ where: { erasedAt: null },
    select: { id: true, firebaseUid: true, name: true, email: true, phone: true, checkoutDetails: true, createdAt: true } }))
    .filter(row => same(row.email) || same(row.phone) || same(record(row.checkoutDetails).email) || same(record(row.checkoutDetails).contact))
  const matched = new Set(customers.map(row => row.id))
  const enquiries = (await db.customerEnquiry.findMany({ select: { id: true, email: true, phone: true, source: true, createdAt: true, customerId: true } }))
    .filter(row => same(row.email) || same(row.phone) || (row.customerId !== null && matched.has(row.customerId)))
  // Gift receivers: other customers' orders whose delivery contact or email matches; the buyer is never matched through them.
  const gifts = (await db.$queryRaw<{ id: string, customerId: string, createdAt: Date, contact: string | null, receiver: string | null, email: string | null, note: boolean }[]>`
    SELECT "id", "customerId", "createdAt", "deliveryAddress"->>'contact' AS "contact", "deliveryAddress"->>'receiverContact' AS "receiver", "deliveryAddress"->>'email' AS "email",
      "adminNote" IS NOT NULL AS "note"
    FROM "CommerceOrder" WHERE "deliveryAddress"->>'erased' IS NULL`)
    .filter(row => !matched.has(row.customerId) && (same(row.contact) || same(row.receiver) || same(row.email)))
  const flags = await orderFlags(db, [...matched], gifts.map(row => row.id), now)
  const addresses = await db.customerAddress.findMany({ where: { customerId: { in: [...matched] } }, select: { customerId: true } })
  const [admins, invitations] = await Promise.all([
    db.administrator.findMany({ select: { firebaseUid: true, email: true } }),
    db.adminInvitation.findMany({ where: { acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date(now) } }, select: { email: true } }),
  ])
  // ADMIN_ACCOUNT blocks every item the identifier matched.
  const admin = customers.some(row => admins.some(entry => entry.firebaseUid === row.firebaseUid)) ||
    [...admins, ...invitations].some(entry => identity.kind === 'email' && normaliseEmail(entry.email) === identity.value)
  const accounts = customers.map(row => {
    const orders = flags.filter(order => order.customerId === row.id)
    return { row, orders, addresses: addresses.filter(entry => entry.customerId === row.id).length, blocked: blockedBy(admin, orders) }
  })
  const giftOrders = gifts.map(row => {
    const flag = flags.find(order => order.id === row.id)!
    return { row, flag, blocked: blockedBy(admin, [flag]) }
  })
  const hash = sha(JSON.stringify({
    customers: accounts.map(item => [item.row.id, item.orders.length, item.addresses]).sort(),
    enquiries: enquiries.map(row => row.id).sort(), giftOrders: giftOrders.map(item => item.row.id).sort(),
  }))
  return { accounts, enquiries: enquiries.map(row => ({ row, blocked: blockedBy(admin, []) })), giftOrders, hash }
}

const recentCount = async (db: Db) =>
  (await db.$queryRaw<{ count: number }[]>`SELECT count(*)::int AS "count" FROM "CustomerErasure" WHERE "createdAt" > now() - interval '24 hours'`)[0].count

export async function erasurePreview(db: Db, identifier: string) {
  const identity = parseIdentifier(identifier)
  if (!identity) return null
  const found = await plan(db, identity)
  const customers = found.accounts.map(({ row, orders, addresses, blocked }) => ({
    ref: row.id, maskedEmail: maskEmail(row.email ?? text(record(row.checkoutDetails).email)),
    maskedPhone: maskPhone(row.phone ?? text(record(row.checkoutDetails).contact)), createdAt: row.createdAt,
    orders: orders.length, openOrders: orders.filter(order => order.open).length, largeOrders: orders.filter(order => order.large).length,
    addresses, signIn: row.phone ? 'phone' : row.email ? 'google' : 'other', blocked,
  }))
  const enquiries = found.enquiries.map(({ row, blocked }) => ({ id: row.id, createdAt: row.createdAt, maskedEmail: maskEmail(row.email),
    maskedPhone: maskPhone(row.phone), source: row.source, blocked }))
  const giftOrders = found.giftOrders.map(({ row, flag, blocked }) => ({ id: row.id, orderNumber: orderNumber(row.id), createdAt: row.createdAt,
    maskedPhone: maskPhone(row.receiver ?? row.contact), open: flag.open, large: flag.large, adminNote: row.note, blocked }))
  // What erasing every item that can be erased would do; the page recomputes these from the counts as boxes change.
  const free = <T extends { blocked: Blocked }>(items: T[]) => items.filter(item => !item.blocked)
  const [accounts, letters, gifts] = [free(customers), free(enquiries), free(giftOrders)]
  const orders = accounts.reduce((sum, item) => sum + item.orders, 0) + gifts.length
  const addresses = accounts.reduce((sum, item) => sum + item.addresses, 0)
  const large = accounts.reduce((sum, item) => sum + item.largeOrders, 0)
  const largeGifts = gifts.filter(item => item.large).length
  const erase = [accounts.length && `name, email and phone on ${count(accounts.length, 'account')}`,
    addresses && count(addresses, 'saved address', 'saved addresses'), letters.length && count(letters.length, 'enquiry', 'enquiries'),
    orders && `contact details on ${count(orders, 'order')}`, accounts.length && count(accounts.length, 'sign-in account')]
  const keep = [orders && `${count(orders, 'order')}: items, amounts, dates, state and PIN, for tax records`, orders && 'payments and refunds',
    large && `on ${count(large, 'order')} of ₹50,000 or more: the buyer’s name and address, until the tax retention ends`,
    largeGifts && `on ${count(largeGifts, 'gift order')} of ₹50,000 or more: the delivery address, until the tax retention ends`]
  return { customers, enquiries, giftOrders, erase: erase.filter(line => typeof line === 'string'), keep: keep.filter(line => typeof line === 'string'),
    erasuresLeftToday: Math.max(0, dailyCap - await recentCount(db)), previewHash: found.hash }
}

// §5 step 5 for one customer: addresses deleted, every order scrubbed, the row pseudonymized. Idempotent.
async function scrubCustomer(tx: Prisma.TransactionClient, id: string) {
  const customer = await tx.customer.findUnique({ where: { id },
    select: { name: true, email: true, phone: true, checkoutDetails: true, status: true, firebaseUid: true, erasedAt: true } })
  if (!customer) return { changed: 0, orders: [] as string[], addresses: 0 }
  const details = record(customer.checkoutDetails)
  // Copied before the row is pseudonymized (I3); a row already pseudonymized has nothing to copy.
  const name = customer.name ?? text(details.name) ?? null
  const buyer = name || customer.checkoutDetails ? { name, street: text(details.street), city: text(details.city), state: text(details.state), pin: text(details.pin) } : undefined
  const orders = await tx.commerceOrder.findMany({ where: { customerId: id }, select: { id: true, deliveryAddress: true, totalPaise: true, adminNote: true, trackingNumber: true } })
  let changed = 0
  for (const order of orders) {
    const address = scrubbedAddress(order.deliveryAddress, order.totalPaise >= largePaise, buyer)
    if (order.adminNote === null && order.trackingNumber === null && sameJson(order.deliveryAddress, address)) continue
    await tx.commerceOrder.update({ where: { id: order.id }, data: { deliveryAddress: address, adminNote: null, trackingNumber: null } })
    changed++
  }
  const { count: addresses } = await tx.customerAddress.deleteMany({ where: { customerId: id } })
  // A form the admin keeps no longer points at the emptied account.
  await tx.customerEnquiry.updateMany({ where: { customerId: id }, data: { customerId: null } })
  const holds = customer.name !== null || customer.email !== null || customer.phone !== null || customer.checkoutDetails !== null ||
    customer.status !== 'DISABLED' || customer.firebaseUid !== 'erased:' + id || !customer.erasedAt
  if (holds) {
    await tx.customer.update({ where: { id }, data: { name: null, email: null, phone: null, checkoutDetails: Prisma.DbNull, status: 'DISABLED',
      firebaseUid: 'erased:' + id, erasedAt: customer.erasedAt ?? new Date() } })
  }
  return { changed: changed + (holds ? 1 : 0), orders: orders.map(order => order.id), addresses }
}

// A ticked gift order: the receiver's details go; the buyer and the admin note stay (§5 step 5).
async function scrubGiftOrder(tx: Prisma.TransactionClient, id: string) {
  const order = await tx.commerceOrder.findUnique({ where: { id }, select: { deliveryAddress: true, totalPaise: true, trackingNumber: true } })
  if (!order) return 0
  const address = scrubbedAddress(order.deliveryAddress, order.totalPaise >= largePaise)
  if (order.trackingNumber === null && sameJson(order.deliveryAddress, address)) return 0
  await tx.commerceOrder.update({ where: { id }, data: { deliveryAddress: address, trackingNumber: null } })
  return 1
}

// §3.1 and §5 step 6 for scrubbed orders: the pay link and an open delivery code go, and unsent WhatsApp rows end FAILED ERASED. A row
// SENDING inside its lease is ended by the sender itself; the shop's own alert is left alone.
async function closeOrders(tx: Prisma.TransactionClient, ids: string[]) {
  if (!ids.length) return 0
  await tx.deliveryQuote.updateMany({ where: { orderId: { in: ids }, shortUrl: { not: null } }, data: { shortUrl: null } })
  await tx.deliveryCode.deleteMany({ where: { orderId: { in: ids } } })
  return tx.$executeRaw`UPDATE "CommerceNotification" SET "state" = 'FAILED', "lastError" = 'ERASED', "leaseUntil" = NULL
    WHERE "orderId" IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))}) AND "channel" <> 'WA_SHOP_NEW'
      AND ("state" = 'QUEUED' OR ("state" = 'SENDING' AND "leaseUntil" < now()))`
}

const ledgerIds = (erased: unknown) => {
  const ids = record(erased) as { customers?: string[], enquiries?: string[], orders?: string[] }
  return [...(ids.customers ?? []).map(id => 'customer:' + id), ...(ids.enquiries ?? []).map(id => 'enquiry:' + id),
    ...(ids.orders ?? []).map(id => 'order:' + id)]
}
const firebaseUserGone = async (auth: FirebaseAccounts, uid: string) => {
  try {
    await auth.revokeRefreshTokens(uid)
    await auth.deleteUser(uid)
    return true
  } catch (error) {
    return (error as { code?: unknown } | null)?.code === 'auth/user-not-found'
  }
}
const backoffMinutes = (attempts: number) => Math.min(15 * 2 ** Math.max(0, attempts - 1), 240)

// §5 step 8, shared by the erase answer, the sweep and Retry. Each part is idempotent; DONE needs all of them.
export async function erasureFollowUp(db: PrismaClient, redis: Redis, auth: FirebaseAccounts, id: string): Promise<'done' | 'pending'> {
  const erasure = await db.customerErasure.findUniqueOrThrow({ where: { id }, include: { accounts: true } })
  if (erasure.followUpState === 'DONE') return 'done'
  let ledger = false
  try {
    const ids = ledgerIds(erasure.erasedIds)
    if (ids.length) await redis.sAdd(erasureLedgerKey, ids)
    // The device that sent an erased enquiry forgets the WhatsApp numbers it proved.
    for (const enquiry of ids.flatMap(value => value.startsWith('enquiry:') ? [knownEnquiryKey(value.slice(8))] : [])) {
      const device = await redis.get(enquiry)
      if (device) await redis.del([device, enquiry])
    }
    ledger = true
  } catch { /* retried by the sweep */ }
  const uids = erasure.accounts.flatMap(account => account.firebaseUid ? [account.firebaseUid] : [])
  const admins = new Set((await db.administrator.findMany({ where: { firebaseUid: { in: uids } }, select: { firebaseUid: true } }))
    .map(admin => admin.firebaseUid))
  for (const account of erasure.accounts) {
    const uid = account.firebaseUid
    const where = { erasureId_customerId: { erasureId: id, customerId: account.customerId } }
    if (!uid) continue
    if (!account.sessionsCleared) {
      try {
        const owner = 'sks:auth:owner:' + sha(uid)
        const digest = await redis.get(owner)
        if (digest) await redis.del('sks:auth:session:' + digest)
        await redis.del([owner, knownKey(customerOwner(uid))])
        await db.customerErasureAccount.update({ where, data: { sessionsCleared: true } })
        account.sessionsCleared = true
      } catch { /* retried by the sweep */ }
    }
    // §7: deleteUser is never called for an administrator's uid, whatever the row says.
    if (!account.authDeleted && !admins.has(uid) && await firebaseUserGone(auth, uid)) {
      await db.customerErasureAccount.update({ where, data: { authDeleted: true } })
      account.authDeleted = true
    }
  }
  const audit = (tx: Prisma.TransactionClient, action: string) =>
    tx.adminAuditEvent.create({ data: { actor: erasure.createdBy, requestId: randomUUID(), action, reference: id } })
  if (ledger && erasure.accounts.every(account => account.sessionsCleared && account.authDeleted)) {
    await db.$transaction(async tx => {
      await tx.customerErasureAccount.updateMany({ where: { erasureId: id }, data: { firebaseUid: null } })
      const done = await tx.customerErasure.updateMany({ where: { id, followUpState: { not: 'DONE' } },
        data: { followUpState: 'DONE', completedAt: new Date(), attempts: { increment: 1 } } })
      if (done.count) await audit(tx, 'CUSTOMER_ERASURE_FOLLOWUP_DONE')
    })
    return 'done'
  }
  const attempts = erasure.attempts + 1
  const failed = attempts >= maxAttempts
  await db.$transaction(async tx => {
    const saved = await tx.customerErasure.updateMany({ where: { id, followUpState: { not: 'DONE' } }, data: { attempts,
      nextAttemptAt: new Date(Date.now() + backoffMinutes(attempts) * 60_000), ...(failed ? { followUpState: 'FAILED' } : {}) } })
    if (saved.count && failed && erasure.followUpState !== 'FAILED') await audit(tx, 'CUSTOMER_ERASURE_FOLLOWUP_FAILED')
  })
  return 'pending'
}

// Every 15 minutes (index.ts): due PENDING follow-ups, up to 20 attempts each, then FAILED for Retry.
export async function erasureSweep(db: PrismaClient, redis: Redis, auth: FirebaseAccounts) {
  const due = await db.customerErasure.findMany({ where: { followUpState: 'PENDING', nextAttemptAt: { lte: new Date() } },
    orderBy: { nextAttemptAt: 'asc' }, take: 20, select: { id: true } })
  for (const { id } of due) await erasureFollowUp(db, redis, auth, id)
  return due.length
}

// §9 E1/L1: both ways between the database and the ledger. Counts the customer, order and enquiry rows erased again.
// shortcut: re-reads every ledger id on each start, one transaction each, which is quick for hundreds of ids; batch the
// reads if the ledger passes a few thousand ids, as every cold start waits for this.
async function reapply(db: PrismaClient, members: string[]) {
  let changed = 0
  for (const member of members) {
    const [kind, id] = member.split(':')
    if (!uuid.safeParse(id).success) continue
    changed += await db.$transaction(async tx => {
      if (kind === 'enquiry') return (await tx.customerEnquiry.deleteMany({ where: { id } })).count
      if (kind === 'customer') {
        const customer = await scrubCustomer(tx, id)
        await closeOrders(tx, customer.orders)
        return customer.changed
      }
      if (kind !== 'order') return 0
      const order = await scrubGiftOrder(tx, id)
      await closeOrders(tx, [id])
      return order
    })
  }
  return changed
}
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
// The error's code, else its class name (auditor L-a); never its message, which can carry ids.
const errorLabel = (error: unknown) => {
  const { code, name } = Object(error) as { code?: unknown, name?: unknown }
  const label = typeof code === 'string' ? code : typeof name === 'string' ? name : ''
  return label.replace(/[^\w./-]/g, '').slice(0, 40) || 'unknown'
}

// Retried with backoff until Redis (and the database) answer; there is no give-up, so the API never opens with
// erased data back. Customers sort before orders, so a buyer's orders keep the buyer's invoice details.
export async function syncErasureLedger(db: PrismaClient, redis: Redis, log = (line: string) => console.info(line)) {
  let delay = 250
  let logged = -Infinity
  for (;;) {
    try {
      const members = await redis.sMembers(erasureLedgerKey)
      const ids = (await db.customerErasure.findMany({ select: { erasedIds: true } })).flatMap(row => ledgerIds(row.erasedIds))
      if (ids.length) await redis.sAdd(erasureLedgerKey, ids)
      const changed = await reapply(db, [...new Set([...members, ...ids])].sort())
      log('erasure_ledger reapplied=' + changed)
      return changed
    } catch (error) {
      if (Date.now() - logged >= 60_000) {
        logged = Date.now()
        log('erasure_ledger waiting ' + errorLabel(error))
      }
      await pause(delay)
      delay = Math.min(delay * 2, 10_000)
    }
  }
}

// Until the sync ends, `starting` keeps /api and /health/ready at 503 (app.ts); `start` then starts the loops.
export function erasureStartup(db: PrismaClient, redis: Redis, start: () => void, log?: (line: string) => void) {
  let starting = true
  const done = syncErasureLedger(db, redis, log).then(changed => {
    starting = false
    start()
    return changed
  })
  return { starting: () => starting, done }
}

const selection = z.array(z.uuid()).max(20).refine(ids => new Set(ids).size === ids.length)
const eraseInput = z.strictObject({ identifier: z.string().max(254), previewHash: z.string().regex(/^[a-f0-9]{64}$/),
  customerRefs: selection, enquiryIds: selection, orderIds: selection, confirm: z.string().max(16) })
const refusals = {
  OPEN_ORDER: 'An open order must be finished or cancelled first.',
  PAYMENT_IN_REVIEW: 'A payment or refund is still being checked.',
  ADMIN_ACCOUNT: 'Admin accounts are removed in Super Admin management first.',
}
type Failure = [status: number, code: string, message: string]
type Stored = { id: string, customers: number, enquiries: number, orders: number, followUpState: string }
const answer = (row: Stored, followUp = row.followUpState === 'DONE' ? 'done' : 'pending') =>
  ({ ref: row.id, customers: row.customers, enquiries: row.enquiries, orders: row.orders, followUp })

// Mounted inside postgresAdminRoutes, after its noStore and adminOnly (session, origin, X-SKS-Auth and CSRF checks).
export function customerErasureRoutes(db: PrismaClient, redis: Redis, auth: FirebaseAccounts, adminOnly: RequestHandler,
  store?: (prefix: string) => Store | undefined, followUpMs = 10_000) {
  const router = Router()
  const base = '/customer-erasures'
  // Per admin uid, whatever address the proxy reports.
  const limiter = (limit: number, prefix: string) => rateLimit({ windowMs: 15 * 60_000, limit, store: store?.(prefix), passOnStoreError: false,
    standardHeaders: 'draft-8', legacyHeaders: false, keyGenerator: (_req, res) => String(res.locals.adminUid),
    handler: (_req, res) => adminFailure(res, 429, 'RATE_LIMITED', 'Too many requests. Please wait a few minutes.') })
  const reads = limiter(10, 'sks:rate:erasure-reads:')
  const writes = limiter(5, 'sks:rate:erasure-writes:')
  const small = json({ limit: '1kb', inflate: false })
  const fail = (res: Response, [status, code, message]: Failure) => adminFailure(res, status, code, message)
  // After the commit nothing answers 5xx, and an answer waits at most followUpMs (auditor L-b): a follow-up that fails
  // or is still running stays PENDING, and the sweep finishes it.
  const boundedFollowUp = async (id: string) => {
    let timer: NodeJS.Timeout | undefined
    const followUp = await Promise.race([erasureFollowUp(db, redis, auth, id).catch(() => 'pending' as const),
      new Promise<'pending'>(resolve => { timer = setTimeout(() => resolve('pending'), followUpMs) })])
    clearTimeout(timer)
    return followUp
  }
  router.use(base, ((_req, res, next) => recentAdminAuth(res.locals.adminAuthTime) ? next()
    : adminFailure(res, 403, 'REAUTH_REQUIRED', 'Sign in again to continue.')) as RequestHandler)

  router.post(base + '/preview', reads, small, async (req, res) => {
    const input = z.strictObject({ identifier: z.string().max(254) }).safeParse(req.body)
    if (!input.success || !parseIdentifier(input.data.identifier)) {
      return adminFailure(res, 400, 'INVALID_INPUT', 'Enter one email address or 10-digit mobile number.')
    }
    if (!await recheckAdmin(adminOnly, req, res)) return
    const data = (await erasurePreview(db, input.data.identifier))!
    const items = [...data.customers, ...data.enquiries, ...data.giftOrders]
    await recordAction(db, res, 'CUSTOMER_ERASURE_PREVIEWED', undefined,
      `matches=${data.customers.length + data.giftOrders.length} enquiries=${data.enquiries.length} blocked=${items.filter(item => item.blocked).length}`)
    res.json({ data })
  })

  router.get(base, reads, async (_req, res) => {
    // shortcut: the newest 1,000 only (100 days at the cap of 10 a day); add paging if the list ever needs more.
    const rows = await db.customerErasure.findMany({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1000,
      select: { id: true, createdAt: true, createdBy: true, customers: true, enquiries: true, orders: true, followUpState: true } })
    const admins = new Map((await db.administrator.findMany({ where: { firebaseUid: { in: [...new Set(rows.map(row => row.createdBy))] } },
      select: { firebaseUid: true, displayName: true, isOwner: true } })).map(admin => [admin.firebaseUid, admin]))
    res.json({ data: rows.map(({ createdBy, ...row }) => ({ ...row, admin: adminDisplayName(admins.get(createdBy)) })) })
  })

  router.post(base, writes, json({ limit: '4kb', inflate: false }), async (req, res) => {
    const key = uuid.safeParse(req.get('Idempotency-Key'))
    const input = eraseInput.safeParse(req.body)
    if (!key.success || !input.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Check the selection and the Idempotency-Key.')
    const body = input.data
    if (body.confirm !== 'DELETE') return adminFailure(res, 400, 'CONFIRMATION_REQUIRED', 'Type DELETE to confirm.')
    if (!body.customerRefs.length && !body.enquiryIds.length && !body.orderIds.length) {
      return adminFailure(res, 400, 'NOTHING_SELECTED', 'Tick at least one item to erase.')
    }
    const identity = parseIdentifier(body.identifier)
    if (!identity) return adminFailure(res, 400, 'INVALID_INPUT', 'Enter one email address or 10-digit mobile number.')
    const ticks = [body.customerRefs, body.enquiryIds, body.orderIds].map(ids => [...ids].sort())
    const requestHash = sha(body.previewHash + JSON.stringify(ticks))
    const conflict: Failure = [409, 'IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was used for another request.']
    const prior = await db.customerErasure.findUnique({ where: { idempotencyKey: key.data } })
    if (prior) return prior.requestHash === requestHash ? res.json({ data: answer(prior) }) : fail(res, conflict)
    if (!await recheckAdmin(adminOnly, req, res)) return

    const outcome = await db.$transaction(async (tx): Promise<{ failure: Failure } | { stored: Stored, fresh: boolean }> => {
      // L2: the shop-wide lock first, then the key again, then the cap, then the customers in id order.
      await tx.$queryRaw`SELECT "id" FROM "CustomerErasureGate" WHERE "id" = 1 FOR UPDATE`
      const again = await tx.customerErasure.findUnique({ where: { idempotencyKey: key.data } })
      if (again) return again.requestHash === requestHash ? { stored: again, fresh: false } : { failure: conflict }
      if (await recentCount(tx) >= dailyCap) return { failure: [429, 'ERASURE_DAILY_LIMIT', '10 erasures in the last 24 hours. Try again later.'] }
      const first = await plan(tx, identity)
      const locks = [...new Set([...first.accounts.map(item => item.row.id), ...first.giftOrders.map(item => item.row.customerId)])].sort()
      if (locks.length) {
        await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" IN (${Prisma.join(locks.map(id => Prisma.sql`${id}::uuid`))}) ORDER BY "id" FOR UPDATE`
      }
      const found = await plan(tx, identity)
      if (found.hash !== body.previewHash) return { failure: [409, 'PREVIEW_CHANGED', 'The records changed since the preview. Find them again.'] }
      const pick = <T extends { blocked: Blocked }>(items: T[], ids: string[], id: (item: T) => string) => {
        const chosen = items.filter(item => ids.includes(id(item)))
        return chosen.length === ids.length ? chosen : undefined
      }
      const accounts = pick(found.accounts, body.customerRefs, item => item.row.id)
      const enquiries = pick(found.enquiries, body.enquiryIds, item => item.row.id)
      const gifts = pick(found.giftOrders, body.orderIds, item => item.row.id)
      if (!accounts || !enquiries || !gifts) return { failure: [409, 'SELECTION_INVALID', 'Only items the search found can be erased.'] }
      const blocked = [...accounts, ...enquiries, ...gifts].find(item => item.blocked)?.blocked
      if (blocked) return { failure: [409, blocked.code, refusals[blocked.code]] }

      let addresses = 0
      const orders: string[] = []
      for (const item of accounts) {
        const scrubbed = await scrubCustomer(tx, item.row.id)
        addresses += scrubbed.addresses
        orders.push(...scrubbed.orders)
      }
      for (const item of gifts) await scrubGiftOrder(tx, item.row.id)
      const { count: enquiriesErased } = await tx.customerEnquiry.deleteMany({ where: { id: { in: body.enquiryIds } } })
      const notifications = await closeOrders(tx, [...orders, ...body.orderIds])
      const stored = await tx.customerErasure.create({ data: { id: randomUUID(), idempotencyKey: key.data, requestHash, createdBy: res.locals.adminUid,
        customers: accounts.length, enquiries: enquiriesErased, orders: orders.length + gifts.length,
        erasedIds: { customers: body.customerRefs, enquiries: body.enquiryIds, orders: [...orders, ...body.orderIds] },
        accounts: { create: accounts.map(item => ({ customerId: item.row.id, firebaseUid: item.row.firebaseUid })) } } })
      await recordAction(tx, res, 'CUSTOMER_DATA_ERASED', stored.id, `customers=${accounts.length} orders=${orders.length} ` +
        `giftOrders=${gifts.length} addresses=${addresses} enquiries=${enquiriesErased} notifications=${notifications}`)
      return { stored, fresh: true }
    }, { isolationLevel: 'ReadCommitted' })
    if ('failure' in outcome) return fail(res, outcome.failure)
    if (!outcome.fresh) return res.json({ data: answer(outcome.stored) })
    res.json({ data: answer(outcome.stored, await boundedFollowUp(outcome.stored.id)) })
  })

  router.post(base + '/:id/retry', writes, small, async (req, res) => {
    const id = uuid.safeParse(req.params.id)
    const missing = () => adminFailure(res, 404, 'NOT_FOUND', 'No such erasure.')
    if (!id.success) return missing()
    if (!await recheckAdmin(adminOnly, req, res)) return
    const erasure = await db.customerErasure.findUnique({ where: { id: id.data }, select: { followUpState: true } })
    if (!erasure) return missing()
    res.json({ data: { followUp: erasure.followUpState === 'DONE' ? 'done' : await boundedFollowUp(id.data) } })
  })

  // L4: an oversized or malformed body is refused before any lookup.
  const handleBody: ErrorRequestHandler = (error, _req, res, next) => [400, 413, 415].includes(error?.status)
    ? adminFailure(res, 400, 'INVALID_INPUT', 'Check the request body and its size.') : next(error)
  router.use(base, handleBody)
  return router
}
