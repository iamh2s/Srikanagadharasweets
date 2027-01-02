import { createHash, randomUUID } from 'node:crypto'
import { Router, json, type ErrorRequestHandler, type RequestHandler, type Response } from 'express'
import { z } from 'zod'
import { type CodeBank, type CodeOwner, type CodePayout, type CodeStatement, type MyCodes, type OrderShare, type SavedBank, type ShareFlag } from '../../shared/codeGift.js'
import { codeMail, moneyMail } from '../../shared/codeMail.js'
import { Prisma, type PrismaClient } from '../generated/prisma/client.js'
import { formLimit, type LimitStores } from '../security/writeLimits.js'
import { adminFailure, noStore, recheckAdmin, recordAction } from './adminCatalog.js'
import { addressed, type CustomerMailConfig } from './customerEmail.js'
import { sendOrderEmail } from './orderEmail.js'
import { canonicalGmail, gmail, ownerOnly, type GoogleDirectory } from './superAdminManagement.js'
import { rupees } from './whatsapp.js'

// Admin coupon codes (docs/coupon-codes-spec.md), managed by any active admin as prices are. Shoppers never see this
// list; an order keeps its own copy of a code, so a change or a delete never touches one.
const fields = { code: true, percentOff: true, active: true, version: true, updatedAt: true,
  ownerName: true, ownerPhone: true, ownerEmail: true, ownerEmailVerifiedAt: true, ownerPercent: true,
  bankAccount: true, bankUpi: true } satisfies Prisma.CouponSelect
type Coupon = Prisma.CouponGetPayload<{ select: typeof fields }>
const MAX_COUPONS = 100

// Stored and compared in capitals, as orders send them.
const couponCode = z.string().regex(/^[A-Za-z0-9]{3,20}$/).transform(code => code.toUpperCase())
const percentOff = z.number().int().min(1).max(90)
// Where to pay a code's person (docs/cancel-and-code-owners-spec.md, part 2): holder, account and IFSC together, or a UPI ID.
const codeBank = z.strictObject({ holder: z.string().trim().min(1).max(80).nullable(), account: z.string().regex(/^\d{9,18}$/).nullable(),
  ifsc: z.string().toUpperCase().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/).nullable(), upi: z.string().regex(/^[A-Za-z0-9._-]{2,64}@[A-Za-z][A-Za-z0-9]{1,63}$/).nullable(),
}).refine(({ holder, account, ifsc, upi }) => {
  const given = [holder, account, ifsc].filter(value => value !== null).length
  return given === 3 || (given === 0 && upi !== null)
})
// The person's page opens only with a Google account, so the address is a Gmail. In a change, without `email` or `bank` the
// stored ones stay; null removes them.
const codeOwner = z.strictObject({ name: z.string().trim().min(1).max(80), phone: z.string().regex(/^\+91[6-9]\d{9}$/),
  email: gmail,
  percent: z.number().int().min(1).max(30), bank: codeBank.nullable().optional() })
const wrongEmail = (error: z.ZodError) => error.issues.some(({ path }) => path[0] === 'owner' && path[1] === 'email')
const useGmail = 'Use the person\'s Gmail address (name@gmail.com).'
const ownerChange = codeOwner.extend({ email: codeOwner.shape.email.nullable().optional() })
const ownerFields = ({ name, phone, percent }: z.infer<typeof ownerChange>) => ({ ownerName: name, ownerPhone: phone, ownerPercent: percent })
// A new address must be confirmed again: the new key ends the old one in the same write. Without an address there is no key.
const newEmail = (email: string | null) => ({ ownerEmail: email, ownerEmailKey: email && randomUUID(), ownerEmailVerifiedAt: null })
const bankFields = { bankHolder: true, bankAccount: true, bankIfsc: true, bankUpi: true, ownerBankAt: true } satisfies Prisma.CouponSelect
type BankRow = Prisma.CouponGetPayload<{ select: typeof bankFields }>
const noBank: BankRow = { bankHolder: null, bankAccount: null, bankIfsc: null, bankUpi: null, ownerBankAt: null }
// What to write for `bank`, and its audit entry with the last 4 digits only; null when it is what is stored already.
function bankChange(old: BankRow, bank: CodeBank | null, now: number) {
  const next = bank ? { bankHolder: bank.holder, bankAccount: bank.account, bankIfsc: bank.ifsc, bankUpi: bank.upi, ownerBankAt: new Date(now) } : noBank
  const accountChanged = (['bankHolder', 'bankAccount', 'bankIfsc'] as const).some(key => old[key] !== next[key])
  if (!accountChanged && old.bankUpi === next.bankUpi) return null
  const end = (row: BankRow) => row.bankAccount ? '••' + row.bankAccount.slice(-4) : 'none'
  return { data: next, audit: bank ? ['Bank details changed', accountChanged ? `${end(old)} → ${end(next)}` : undefined] as const
    : ['Bank details removed', undefined] as const }
}
const couponInput = z.strictObject({ code: couponCode, percentOff, owner: codeOwner.optional() })
// A save writes version + 1 into an INTEGER column, as the announcement bar does.
const couponChange = z.strictObject({
  percentOff: percentOff.optional(), owner: ownerChange.optional(), active: z.boolean().optional(), version: z.number().int().min(1).max(2_147_483_646),
}).refine(change => change.percentOff !== undefined || change.owner !== undefined || change.active !== undefined)
const payoutInput = z.strictObject({ amountPaise: z.number().int().min(1).max(2_147_483_647) })
const messageInput = z.discriminatedUnion('message', [z.strictObject({ message: z.literal('code') }), z.strictObject({ message: z.literal('money'), payoutId: z.uuid() })])
const receiptInput = z.strictObject({ id: z.uuid() })
const statementQuery = z.strictObject({ month: z.string().regex(/^20\d{2}-(?:0[1-9]|1[0-2])$/) })

// The share of each paid order with a person's code, always counted from the order and its refunds, never stored. "paise" is
// the sweets after the discount, less every refund that has not failed; a cancelled order earns nothing. An archived order
// still counts: tidying the order list must not change what the shop owes. It is earned when the customer's code confirmed the
// delivery (deliveryCode.ts; owner, 2 Jan 2027) and waits until then.
const shareRows = Prisma.sql`SELECT o."id", o."couponCode" AS "code", o."paidAt", o."deliveredAt", o."cancelledAt", m."paise",
    CASE WHEN o."cancelledAt" IS NULL THEN m."paise" * o."couponSharePercent" / 100 ELSE 0 END AS "share"
  FROM "CommerceOrder" o CROSS JOIN LATERAL (SELECT GREATEST(0, o."subtotalPaise" - o."offerPaise" - o."discountPaise"
    - COALESCE((SELECT sum(r."amountPaise") FROM "CommerceRefund" r
        WHERE r."orderId" = o."id" AND r."providerPaymentId" IS NULL AND r."state" <> 'FAILED'), 0)) AS "paise") m
  WHERE o."couponSharePercent" IS NOT NULL AND o."paymentState" = 'PAID'`

type Sums = Pick<CodeOwner, 'orders' | 'sweetsPaise' | 'earnedPaise' | 'waitingPaise' | 'paidPaise' | 'paidThisTaxYearPaise'>
const istOffset = 330 * 60_000
// India's tax year starts on 1 April.
function taxYearStart(now: number) {
  const ist = new Date(now + istOffset)
  return new Date(Date.UTC(ist.getUTCFullYear() - (ist.getUTCMonth() < 3 ? 1 : 0), 3, 1) - istOffset)
}
async function ownerSums(db: Prisma.TransactionClient, now: number, code?: string) {
  const rows = await db.$queryRaw<(Sums & { code: string })[]>`SELECT c."code", COALESCE(s."orders", 0)::int AS "orders",
      COALESCE(s."sweets", 0)::float8 AS "sweetsPaise", COALESCE(s."earned", 0)::float8 AS "earnedPaise",
      COALESCE(s."waiting", 0)::float8 AS "waitingPaise", COALESCE(p."paid", 0)::float8 AS "paidPaise",
      COALESCE(p."taxYear", 0)::float8 AS "paidThisTaxYearPaise"
    FROM "Coupon" c
    LEFT JOIN (SELECT "code", count(*) AS "orders", sum("paise") AS "sweets", sum("share") FILTER (WHERE "deliveredAt" IS NOT NULL) AS "earned",
        sum("share") FILTER (WHERE "deliveredAt" IS NULL) AS "waiting"
      FROM (${shareRows}) r WHERE "cancelledAt" IS NULL GROUP BY "code") s ON s."code" = c."code"
    LEFT JOIN (SELECT "code", sum("amountPaise") AS "paid", sum("amountPaise") FILTER (WHERE "paidAt" >= ${taxYearStart(now)}) AS "taxYear"
      FROM "CouponPayout" WHERE "voidedAt" IS NULL GROUP BY "code") p ON p."code" = c."code"
    WHERE c."ownerPercent" IS NOT NULL ${code === undefined ? Prisma.empty : Prisma.sql`AND c."code" = ${code}`}`
  return new Map(rows.map(row => [row.code, row]))
}

type ShareRow = { id: string, name: string, percent: number, sweetsPaise: number, sharePaise: number, paidAt: Date, deliveredAt: Date | null,
  cancelledAt: Date | null, own: boolean, sameAddress: boolean }
// The orders `where` picks (o is the order, r its share row), each with what an admin should look at before paying: the
// person's own phone, or an address the person ordered to with it. The same customer ordering again is normal.
// shortcut: compares each picked order with every order, fine at this shop's thousands; store the keys when that gets slow.
async function shareDetails(db: PrismaClient, where: Prisma.Sql) {
  const contact = (order: string) => Prisma.raw(`${order}."deliveryAddress"->>'contact'`)
  // NULL once the address was deleted, so deleted ones never match each other.
  const address = (order: string) => Prisma.raw(`lower(regexp_replace((${order}."deliveryAddress"->>'street') || (${order}."deliveryAddress"->>'pincode'), '[[:space:][:punct:]]', '', 'g'))`)
  const rows = await db.$queryRaw<ShareRow[]>`SELECT o."id", c."ownerName" AS "name", o."couponSharePercent" AS "percent",
      r."paise"::float8 AS "sweetsPaise", r."share"::float8 AS "sharePaise", r."paidAt", r."deliveredAt", r."cancelledAt",
      (o."couponSharePercent" = 0 OR COALESCE(${contact('o')} = c."ownerPhone", false) OR COALESCE(k."phone" = c."ownerPhone", false)) AS "own",
      EXISTS (SELECT 1 FROM "CommerceOrder" x WHERE x."id" <> o."id" AND x."paymentState" = 'PAID' AND x."cancelledAt" IS NULL
        AND ${contact('x')} = c."ownerPhone" AND ${address('x')} = ${address('o')}) AS "sameAddress"
    FROM (${shareRows}) r JOIN "CommerceOrder" o ON o."id" = r."id" JOIN "Coupon" c ON c."code" = r."code"
      JOIN "Customer" k ON k."id" = o."customerId"
    WHERE ${where} ORDER BY COALESCE(r."deliveredAt", r."paidAt"), o."id"`
  return rows.map(({ own, sameAddress, ...row }) => ({ ...row,
    flags: [own && 'OWNER', sameAddress && 'SAME_ADDRESS'].filter(Boolean) as ShareFlag[] }))
}

// The shares of one page of admin orders, by order id.
export async function orderShares(db: PrismaClient, orders: { id: string, couponSharePercent: number | null, paymentState: string }[]) {
  const ids = orders.filter(order => order.couponSharePercent !== null && order.paymentState === 'PAID').map(order => order.id)
  const rows = ids.length ? await shareDetails(db, Prisma.sql`o."id" IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))})`) : []
  return new Map<string, OrderShare>(rows.map(({ id, name, percent, sweetsPaise, sharePaise, flags }) =>
    [id, { name, percent, sweetsPaise, sharePaise, flags }]))
}

// The messages sent to a code's person are in the audit log, never with the address. Every admin reads the log, so a payment is named there
// by the start of its id only. Each is noted right before it goes; when it fails, a second row of the same request says so.
const MESSAGE_SENT = "Message sent to the code's person", MESSAGE_NOT_SENT = "Message to the code's person failed"
// Newest first.
const sentMessages = (db: Prisma.TransactionClient, code?: string, detail?: string) => db.$queryRaw<{ id: string, code: string, detail: string, at: Date }[]>`
  SELECT a."id", a."reference" AS "code", a."detail", a."occurredAt" AS "at" FROM "AdminAuditEvent" a WHERE a."action" = ${MESSAGE_SENT}
    ${code === undefined ? Prisma.empty : Prisma.sql`AND a."reference" = ${code}`} ${detail === undefined ? Prisma.empty : Prisma.sql`AND a."detail" = ${detail}`}
    AND NOT EXISTS (SELECT 1 FROM "AdminAuditEvent" f WHERE f."action" = ${MESSAGE_NOT_SENT} AND f."requestId" = a."requestId")
  ORDER BY a."occurredAt" DESC, a."id" DESC`
const messageName = (payoutId?: string) => payoutId ? 'money ' + payoutId.slice(0, 8) : 'code'
type SentAt = (code: string, payoutId?: string) => string | null
async function messagesSent(db: Prisma.TransactionClient, code?: string): Promise<SentAt> {
  const [sent, addresses] = await Promise.all([
    sentMessages(db, code),
    db.adminAuditEvent.groupBy({ by: ['reference'], where: { action: { in: ['Coupon added', 'E-mail address changed'] }, reference: code }, _max: { occurredAt: true } })])
  return (code, payoutId) => {
    const at = sent.find(row => row.code === code && row.detail === messageName(payoutId))?.at
    // A new address, or a deleted code added again, has had no message yet.
    const since = addresses.find(row => row.reference === code)?._max.occurredAt
    return at && (!since || at >= since) ? at.toISOString() : null
  }
}
// `own` is for the store owner only: the last payments and the sent messages.
type Own = { last: Map<string, CodePayout>, sentAt: SentAt }
const describe = (row: Coupon, sums?: Sums, own?: Own | null) => ({ code: row.code, percentOff: row.percentOff, active: row.active, version: row.version,
  updatedAt: row.updatedAt.toISOString(), owner: row.ownerPercent === null ? null : {
    name: row.ownerName!, phone: row.ownerPhone!, email: row.ownerEmail, percent: row.ownerPercent,
    hasBank: row.bankAccount !== null || row.bankUpi !== null, accountEnd: row.bankAccount?.slice(-4) ?? null,
    orders: sums?.orders ?? 0, sweetsPaise: sums?.sweetsPaise ?? 0, earnedPaise: sums?.earnedPaise ?? 0, waitingPaise: sums?.waitingPaise ?? 0,
    paidPaise: sums?.paidPaise ?? 0, toPayPaise: (sums?.earnedPaise ?? 0) - (sums?.paidPaise ?? 0),
    paidThisTaxYearPaise: sums?.paidThisTaxYearPaise ?? 0, lastPayout: own?.last.get(row.code) ?? null,
    emailVerifiedAt: row.ownerEmailVerifiedAt?.toISOString() ?? null, codeMessageSentAt: own?.sentAt(row.code) ?? null } satisfies CodeOwner })
// For the audit log: never the person's name, phone, e-mail or bank details.
const summary = (row: Coupon) => row.percentOff + '%' + (row.ownerPercent === null ? '' : `, share ${row.ownerPercent}%`)
const payoutFields = { id: true, amountPaise: true, paidAt: true, voidedAt: true, verifiedAt: true } satisfies Prisma.CouponPayoutSelect
const describePayout = (row: Prisma.CouponPayoutGetPayload<{ select: typeof payoutFields }>, messageSentAt: string | null = null): CodePayout =>
  ({ ...row, paidAt: row.paidAt.toISOString(), voidedAt: row.voidedAt?.toISOString() ?? null,
    verifiedAt: row.verifiedAt?.toISOString() ?? null, messageSentAt })
// An order's coupon as the shopper and admin order views show it: null, or the code and percent it was placed with.
export const orderCoupon = (order: { couponCode: string | null, couponPercent: number | null }) =>
  order.couponCode === null ? null : { code: order.couponCode, percentOff: order.couponPercent }

// Public: the discount of a person's code that is on. Everything else gets one and the same 404, so this address never
// tells a normal coupon from a wrong code, and never names the person or the share.
export function giftRoutes(db: Pick<PrismaClient, 'coupon'>, stores?: LimitStores) {
  const router = Router()
  router.get('/:code', noStore, formLimit(stores, { name: 'gift', limit: 60, windowMs: 15 * 60_000 }), async (req, res) => {
    const code = couponCode.safeParse(req.params.code)
    const row = code.success
      ? await db.coupon.findFirst({ where: { code: code.data, active: true, ownerPercent: { not: null } }, select: { percentOff: true } }) : null
    if (!row) return adminFailure(res, 404, 'NOT_FOUND', 'This gift is not available.')
    res.json({ data: row })
  })
  return router
}

// The page /my-code for a code's person. Only the sign-in decides what it shows: the visitor must be a customer with the Google
// account of the address saved now, so no administrator can press "Yes" for the person. A payment's id is not a
// secret that opens anything; everything but a payment that still counts gets one and the same 404.
export function receiptRoutes(db: PrismaClient, customerOnly: RequestHandler, directory: Pick<GoogleDirectory, 'byUid'>, stores?: LimitStores, now = Date.now) {
  const router = Router()
  const gone = (res: Response) => adminFailure(res, 404, 'NOT_FOUND', 'This is not here any more. Please open the page again.')
  // Asked before any transaction, so no lock waits for Google.
  const visitorOf = async (res: Response) => {
    const visitor = await directory.byUid(res.locals.customerUid as string)
    const own = visitor === null || visitor === 'ineligible' ? null : canonicalGmail(visitor.email)
    return (email: string | null) => own !== null && email !== null && canonicalGmail(email) === own
  }
  type IsTheirs = Awaited<ReturnType<typeof visitorOf>>
  // Compared here and not in SQL, because the same Gmail has many spellings; there are at most MAX_COUPONS rows.
  const codesOf = async (isTheirs: IsTheirs, where?: Prisma.CouponWhereInput) => (await db.coupon.findMany({ where: { ownerEmail: { not: null }, ...where },
    take: MAX_COUPONS, select: { code: true, ownerEmail: true } })).filter(row => isTheirs(row.ownerEmail)).map(row => row.code)
  async function mine(isTheirs: IsTheirs): Promise<MyCodes> {
    const rows = (await db.coupon.findMany({ where: { code: { in: await codesOf(isTheirs) } }, orderBy: { code: 'asc' }, select: { code: true, percentOff: true, active: true,
      ownerName: true, ownerEmail: true, ownerEmailVerifiedAt: true, ownerPercent: true,
      payouts: { where: { voidedAt: null }, orderBy: [{ paidAt: 'desc' }, { id: 'desc' }], take: 12, select: payoutFields } } })).filter(row => isTheirs(row.ownerEmail))
    return { name: rows[0]?.ownerName!.split(/\s/)[0] ?? null, codes: rows.map(row => ({ code: row.code, percentOff: row.percentOff, percent: row.ownerPercent!,
      active: row.active, verifiedAt: row.ownerEmailVerifiedAt?.toISOString() ?? null,
      payouts: row.payouts.map(payout => { const { id, amountPaise, paidAt, verifiedAt } = describePayout(payout); return { id, amountPaise, paidAt, verifiedAt } }) })) }
  }
  // The sign-in itself confirms the address of each of their codes, once. Locked and compared again, so an address that changed
  // since the first look stays unconfirmed.
  async function verify(isTheirs: IsTheirs, requestId: string) {
    const codes = await codesOf(isTheirs, { ownerEmailVerifiedAt: null })
    if (codes.length) await db.$transaction(async tx => {
      const locked = await tx.$queryRaw<{ code: string, ownerEmail: string | null }[]>`SELECT "code", "ownerEmail" FROM "Coupon"
        WHERE "code" IN (${Prisma.join(codes)}) AND "ownerEmailVerifiedAt" IS NULL ORDER BY "code" FOR UPDATE`
      for (const { code } of locked.filter(row => isTheirs(row.ownerEmail))) {
        await tx.coupon.update({ where: { code }, data: { ownerEmailVerifiedAt: new Date(now()) } })
        await tx.adminAuditEvent.create({ data: { actor: 'person', requestId, reference: code, action: "E-mail verified by the code's person" } })
      }
    })
  }
  const find = (tx: Prisma.TransactionClient, id: string) => tx.couponPayout.findFirst({ where: { id, voidedAt: null, coupon: { ownerEmail: { not: null } } },
    select: { code: true, amountPaise: true, verifiedAt: true, coupon: { select: { ownerEmail: true, ownerEmailVerifiedAt: true } } } })
  // "Yes, I got the money", once: a second press, or one at the same moment, writes nothing.
  const confirm = (id: string, code: string, isTheirs: IsTheirs, requestId: string) => db.$transaction(async tx => {
    // Locked, so the address compared here is still the saved one when this writes.
    await tx.$queryRaw`SELECT 1 FROM "Coupon" WHERE "code" = ${code} FOR UPDATE`
    const found = await find(tx, id)
    if (!found) return 'NOT_FOUND'
    if (!isTheirs(found.coupon.ownerEmail)) return 'OTHER_GMAIL'
    if (found.verifiedAt) return 'DONE'
    if (!found.coupon.ownerEmailVerifiedAt) return 'EMAIL_NOT_VERIFIED'
    // Guarded again, because "Take back" doesn't wait for the lock above.
    const { count } = await tx.couponPayout.updateMany({ where: { id, voidedAt: null, verifiedAt: null }, data: { verifiedAt: new Date(now()) } })
    if (!count) return 'NOT_FOUND'
    await tx.adminAuditEvent.create({ data: { actor: 'person', requestId, reference: code, action: "Payment confirmed by the code's person", detail: '₹' + rupees(found.amountPaise) } })
    return 'DONE'
  })
  router.use(noStore, formLimit(stores, { name: 'receipt', limit: 30, windowMs: 15 * 60_000 }), customerOnly, json({ limit: '1kb', inflate: false }))
  router.get('/', async (_req, res) => { res.json({ data: await mine(await visitorOf(res)) }) })
  router.post('/verify', async (_req, res) => {
    const isTheirs = await visitorOf(res)
    await verify(isTheirs, res.locals.requestId as string)
    res.json({ data: await mine(isTheirs) })
  })
  router.post('/confirm', async (req, res) => {
    const id = receiptInput.safeParse(req.body).data?.id
    const found = id ? await find(db, id) : null
    if (!id || !found) return void gone(res)
    const isTheirs = await visitorOf(res)
    const result = await confirm(id, found.code, isTheirs, res.locals.requestId as string)
    if (result === 'NOT_FOUND') return void gone(res)
    if (result === 'OTHER_GMAIL') return void adminFailure(res, 403, result, 'This page is for another Gmail. Please sign in with the Gmail that you gave the shop.')
    if (result === 'EMAIL_NOT_VERIFIED') return void adminFailure(res, 409, result, 'Please open the page again.')
    res.json({ data: await mine(isTheirs) })
  })
  const handleBody: ErrorRequestHandler = (error, _req, res, next) => {
    const status = (error as { status?: number })?.status
    if (status === 400 || status === 413 || status === 415) return gone(res)
    next(error)
  }
  router.use(handleBody)
  return router
}

const isUnique = (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'

// Mounted inside postgresAdminRoutes, after its noStore and adminOnly (session, origin, X-SKS-Auth and CSRF checks).
export function couponAdminRoutes(db: PrismaClient, adminOnly: RequestHandler, now = Date.now, mail?: CustomerMailConfig, request: typeof fetch = fetch) {
  const router = Router()
  const body = json({ limit: '2kb', inflate: false })
  // A person's money: only the store owner adds or changes the person, sees the bank details or notes a payment.
  const storeOwner = ownerOnly(db, 'Only the store owner can manage the person of a code and the payments.')
  const recordBank = (tx: Prisma.TransactionClient, res: Response, code: string, change?: ReturnType<typeof bankChange>) =>
    change && recordAction(tx, res, change.audit[0], code, change.audit[1])
  const isStoreOwner = async (res: Response) =>
    (await db.administrator.findUnique({ where: { firebaseUid: res.locals.adminUid as string }, select: { isOwner: true } }))?.isOwner === true
  // The newest payment of each code that is not taken back. Its id confirms it, so only the store owner gets it:
  // null for other admins.
  async function ownerView(res: Response, code?: string): Promise<Own | null> {
    if (!await isStoreOwner(res)) return null
    const [rows, sentAt] = await Promise.all([db.couponPayout.findMany({ where: { code, voidedAt: null }, distinct: ['code'], orderBy: [{ paidAt: 'desc' }, { id: 'desc' }],
      select: { ...payoutFields, code: true } }), messagesSent(db, code)])
    return { last: new Map(rows.map(({ code, ...row }) => [code, describePayout(row, sentAt(code, row.id))])), sentAt }
  }
  const badCode = (res: Response) => adminFailure(res, 400, 'INVALID_INPUT', 'Use a code of 3 to 20 letters or digits.')

  router.get('/coupons', async (_req, res) => {
    const [coupons, sums, own] = await Promise.all([db.coupon.findMany({ select: fields, orderBy: { code: 'asc' } }), ownerSums(db, now()), ownerView(res)])
    res.json({ data: coupons.map(row => describe(row, sums.get(row.code), own)) })
  })

  router.post('/coupons', body, async (req, res) => {
    const input = couponInput.safeParse(req.body)
    if (!input.success) {
      return adminFailure(res, 400, 'INVALID_INPUT', wrongEmail(input.error) ? useGmail : 'Use a code of 3 to 20 letters or digits and a whole discount from 1 to 90%. A person needs a name, an Indian mobile number, a Gmail address, a share from 1 to 30% and complete bank details or a UPI ID.')
    }
    if (!await recheckAdmin(adminOnly, req, res)) return
    const { code, percentOff, owner } = input.data
    if (owner && !await recheckAdmin(storeOwner, req, res)) return
    const bank = owner?.bank && bankChange(noBank, owner.bank, now())
    try {
      const created = await db.$transaction(async tx => {
        // shortcut: two admins adding at once at 99 codes can reach 101; harmless, as any admin could add 100 anyway.
        if (await tx.coupon.count() >= MAX_COUPONS) return null
        const row = await tx.coupon.create({ data: { code, percentOff, ...(owner && { ...ownerFields(owner), ...newEmail(owner.email) }), ...bank?.data, updatedBy: res.locals.adminUid as string }, select: fields })
        await recordAction(tx, res, 'Coupon added', code, summary(row))
        await recordBank(tx, res, code, bank)
        return row
      })
      if (!created) return adminFailure(res, 409, 'COUPON_LIMIT', 'You can have at most 100 coupon codes. Delete one first.')
      res.status(201).json({ data: describe(created) })
    } catch (error) {
      if (isUnique(error)) return adminFailure(res, 409, 'COUPON_EXISTS', 'That coupon code already exists.')
      throw error
    }
  })

  router.patch('/coupons/:code', body, async (req, res) => {
    const code = couponCode.safeParse(req.params.code)
    if (!code.success) return badCode(res)
    const change = couponChange.safeParse(req.body)
    if (!change.success) {
      return adminFailure(res, 400, 'INVALID_INPUT', wrongEmail(change.error) ? useGmail : 'Send a whole discount from 1 to 90% or the person\'s details, on or off, and the version you read.')
    }
    if (!await recheckAdmin(adminOnly, req, res)) return
    const { version, owner, ...values } = change.data
    if (owner && !await recheckAdmin(storeOwner, req, res)) return
    const saved = await db.$transaction(async tx => {
      // The version check below refuses the write when this row is no longer the newest.
      const old = owner && await tx.coupon.findUnique({ where: { code: code.data }, select: { ...bankFields, ownerEmail: true } })
      const bank = old && owner.bank !== undefined ? bankChange(old, owner.bank, now()) : null
      const email = old && owner.email !== undefined && owner.email !== old.ownerEmail ? newEmail(owner.email) : null
      const changed = await tx.coupon.updateMany({ where: { code: code.data, version,
        // A normal coupon never becomes a person's code.
        ...(owner && { ownerPercent: { not: null } }) },
        data: { ...values, ...(owner && ownerFields(owner)), ...email, ...bank?.data, version: version + 1, updatedAt: new Date(), updatedBy: res.locals.adminUid as string } })
      if (changed.count !== 1) {
        const row = await tx.coupon.findUnique({ where: { code: code.data }, select: { version: true } })
        return !row ? 'NOT_FOUND' : row.version === version ? 'WRONG_KIND' : 'VERSION_CONFLICT'
      }
      const row = await tx.coupon.findUniqueOrThrow({ where: { code: code.data }, select: fields })
      await recordAction(tx, res, 'Coupon changed', row.code, summary(row) + ', ' + (row.active ? 'on' : 'off'))
      await recordBank(tx, res, row.code, bank)
      if (email) await recordAction(tx, res, email.ownerEmail ? 'E-mail address changed' : 'E-mail address removed', row.code)
      return row
    })
    if (saved === 'NOT_FOUND') return adminFailure(res, 404, 'NOT_FOUND', 'Coupon unavailable.')
    if (saved === 'WRONG_KIND') return adminFailure(res, 400, 'INVALID_INPUT', 'This is a normal coupon. Add a new code for a person.')
    if (saved === 'VERSION_CONFLICT') {
      return adminFailure(res, 409, 'VERSION_CONFLICT', 'Someone else changed this coupon. Reload it before saving.')
    }
    const [sums, own] = await Promise.all([ownerSums(db, now(), saved.code), ownerView(res, saved.code)])
    res.json({ data: describe(saved, sums.get(saved.code), own) })
  })

  // A real delete: orders that used the code keep their own copy. A person's code with an order or a payment stays, for the
  // accounts; the lock makes an order being placed with it finish first.
  router.delete('/coupons/:code', async (req, res) => {
    const code = couponCode.safeParse(req.params.code)
    if (!code.success) return badCode(res)
    if (!await recheckAdmin(adminOnly, req, res)) return
    const deleted = await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM "Coupon" WHERE "code" = ${code.data} FOR UPDATE`
      const row = await tx.coupon.findUnique({ where: { code: code.data }, select: fields })
      if (!row) return 'NOT_FOUND'
      if (await tx.couponPayout.count({ where: { code: row.code } })
        || await tx.commerceOrder.count({ where: { couponCode: row.code, couponSharePercent: { not: null } } })) return 'COUPON_IN_USE'
      await tx.coupon.delete({ where: { code: row.code } })
      await recordAction(tx, res, 'Coupon deleted', row.code, summary(row))
      return 'DELETED'
    })
    if (deleted === 'NOT_FOUND') return adminFailure(res, 404, 'NOT_FOUND', 'Coupon unavailable.')
    if (deleted === 'COUPON_IN_USE') return adminFailure(res, 409, 'COUPON_IN_USE', 'This code has orders or payments. Turn it off instead.')
    res.status(204).end()
  })

  // Where to pay the person, all null when nothing is saved. Every look is noted.
  router.get('/coupons/:code/bank', storeOwner, async (req, res) => {
    const code = couponCode.safeParse(req.params.code)
    if (!code.success) return badCode(res)
    if (!await recheckAdmin(adminOnly, req, res)) return
    const row = await db.coupon.findFirst({ where: { code: code.data, ownerPercent: { not: null } }, select: bankFields })
    if (!row) return adminFailure(res, 404, 'NOT_FOUND', 'Coupon unavailable.')
    await recordAction(db, res, 'Bank details viewed', code.data)
    res.json({ data: { holder: row.bankHolder, account: row.bankAccount, ifsc: row.bankIfsc, upi: row.bankUpi,
      changedAt: row.ownerBankAt?.toISOString() ?? null } satisfies SavedBank })
  })

  // One month of a person's code: order numbers and sums only, never a customer's data. A payment's id opens the person's page,
  // so other admins get its place in the list instead.
  router.get('/coupons/:code/statement', async (req, res) => {
    const code = couponCode.safeParse(req.params.code)
    const query = statementQuery.safeParse(req.query)
    if (!code.success || !query.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Use a coupon code and a month like 2026-12.')
    if (!await db.coupon.count({ where: { code: code.data, ownerPercent: { not: null } } })) return adminFailure(res, 404, 'NOT_FOUND', 'Coupon unavailable.')
    const { month } = query.data
    const [year, number] = month.split('-').map(Number)
    const [from, to] = [number - 1, number].map(index => new Date(Date.UTC(year, index, 1) - istOffset))
    const [orders, payouts, owner, sentAt] = await Promise.all([
      shareDetails(db, Prisma.sql`r."code" = ${code.data} AND COALESCE(r."deliveredAt", r."paidAt") >= ${from} AND COALESCE(r."deliveredAt", r."paidAt") < ${to}`),
      db.couponPayout.findMany({ where: { code: code.data }, select: payoutFields, orderBy: [{ paidAt: 'desc' }, { id: 'desc' }], take: 100 }),
      isStoreOwner(res), messagesSent(db, code.data),
    ])
    res.json({ data: { code: code.data, month, payouts: payouts.map((row, index) => owner ? describePayout(row, sentAt(code.data, row.id)) : describePayout({ ...row, id: String(index + 1) })), orders: orders.map(order => ({
      number: order.id.slice(0, 8).toUpperCase(), day: new Date((order.deliveredAt ?? order.paidAt).getTime() + istOffset).toISOString().slice(0, 10),
      state: order.cancelledAt ? 'cancelled' : order.deliveredAt ? 'delivered' : 'waiting',
      sweetsPaise: order.sweetsPaise, sharePaise: order.sharePaise, flags: order.flags })) } satisfies CodeStatement })
  })

  // "I paid ₹540": notes what the shop paid by hand; it moves no money. The amount must be exactly what is to pay now, so a
  // double press or two admins can't note it twice.
  router.post('/coupons/:code/payouts', body, storeOwner, async (req, res) => {
    const code = couponCode.safeParse(req.params.code)
    const input = payoutInput.safeParse(req.body)
    if (!code.success || !input.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Send the amount you paid, in paise.')
    if (!await recheckAdmin(adminOnly, req, res)) return
    const { amountPaise } = input.data
    const payout = await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM "Coupon" WHERE "code" = ${code.data} FOR UPDATE`
      const sums = (await ownerSums(tx, now(), code.data)).get(code.data)
      if (!sums) return 'NOT_FOUND'
      const { ownerEmailVerifiedAt } = await tx.coupon.findUniqueOrThrow({ where: { code: code.data }, select: { ownerEmailVerifiedAt: true } })
      if (!ownerEmailVerifiedAt) return 'EMAIL_NOT_VERIFIED'
      if (sums.earnedPaise - sums.paidPaise !== amountPaise) return 'PAYOUT_CHANGED'
      await recordAction(tx, res, 'Code share paid', code.data, '₹' + rupees(amountPaise))
      return tx.couponPayout.create({ data: { code: code.data, amountPaise, paidAt: new Date(now()), paidBy: res.locals.adminUid as string }, select: payoutFields })
    })
    if (payout === 'NOT_FOUND') return adminFailure(res, 404, 'NOT_FOUND', 'Coupon unavailable.')
    if (payout === 'EMAIL_NOT_VERIFIED') return adminFailure(res, 409, 'EMAIL_NOT_VERIFIED', 'First the person must sign in once with this Gmail.')
    if (payout === 'PAYOUT_CHANGED') return adminFailure(res, 409, 'PAYOUT_CHANGED', 'The amount to pay has changed. Reload it first.')
    res.status(201).json({ data: describePayout(payout) })
  })

  // Takes back a wrong press, unless the person confirmed the payment. The row stays, and a repeat changes nothing.
  router.delete('/coupons/:code/payouts/:id', storeOwner, async (req, res) => {
    const code = couponCode.safeParse(req.params.code)
    const id = z.uuid().safeParse(req.params.id)
    if (!code.success || !id.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Use a valid payment.')
    if (!await recheckAdmin(adminOnly, req, res)) return
    const payout = await db.$transaction(async tx => {
      const where = { id: id.data, code: code.data }
      const { count } = await tx.couponPayout.updateMany({ where: { ...where, voidedAt: null, verifiedAt: null },
        data: { voidedAt: new Date(now()), voidedBy: res.locals.adminUid as string } })
      const row = await tx.couponPayout.findFirst({ where, select: payoutFields })
      if (row && count) await recordAction(tx, res, 'Code share payment taken back', code.data, '₹' + rupees(row.amountPaise))
      return row
    })
    if (!payout) return adminFailure(res, 404, 'NOT_FOUND', 'Payment unavailable.')
    if (payout.verifiedAt) return adminFailure(res, 409, 'PAYOUT_VERIFIED', 'The person confirmed this payment, so it can\'t be taken back.')
    res.json({ data: describePayout(payout, (await messagesSent(db, code.data))(code.data, payout.id)) })
  })

  // "Your code is ready" or "we sent you money", sent now to the saved Gmail. The browser only says which one: the address, the words and
  // the amount come from here. Checked, counted and noted under the lock of the code; sent after that, so nothing waits for the mail.
  router.post('/coupons/:code/messages', body, storeOwner, async (req, res) => {
    const code = couponCode.safeParse(req.params.code)
    const input = messageInput.safeParse(req.body)
    if (!code.success || !input.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Choose one of the two messages.')
    if (!await recheckAdmin(adminOnly, req, res)) return
    if (!mail) return adminFailure(res, 503, 'MAIL_OFF', 'Emails are switched off on this server.')
    const payoutId = input.data.message === 'money' ? input.data.payoutId : undefined
    const detail = messageName(payoutId)
    const claim = await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM "Coupon" WHERE "code" = ${code.data} FOR UPDATE`
      const row = await tx.coupon.findFirst({ where: { code: code.data, ownerPercent: { not: null } }, select: fields })
      const payout = payoutId ? await tx.couponPayout.findFirst({ where: { id: payoutId, code: code.data }, select: payoutFields }) : null
      if (!row || (payoutId && !payout)) return 'NOT_FOUND'
      if (payout ? payout.voidedAt || payout.verifiedAt : !row.active) return 'NOT_ALLOWED_NOW'
      const email = gmail.safeParse(row.ownerEmail).data
      if (!email) return 'NO_EMAIL'
      const [last, , third] = await sentMessages(tx, row.code, detail)
      if (third && third.at.getTime() > Date.now() - 86_400_000) return 'MAIL_LIMIT'
      // A double press. It is also longer than a mail can still be on its way.
      if (last && last.at.getTime() > Date.now() - 15_000) return 'JUST_SENT'
      const person = { name: row.ownerName!, email, origin: new URL(mail.ordersPage).origin, code: row.code }
      const message = addressed(mail, payout ? moneyMail({ ...person, amountPaise: payout.amountPaise, paidAt: payout.paidAt.toISOString() })
        : codeMail({ ...person, percentOff: row.percentOff, percent: row.ownerPercent! }), email)
      // The same key until one went out: when an answer got lost, the next press doesn't send it twice.
      const key = createHash('sha256').update(JSON.stringify(message) + (last?.id ?? '')).digest('hex')
      return { message, key, at: (await recordAction(tx, res, MESSAGE_SENT, row.code, detail)).occurredAt }
    })
    const result = typeof claim === 'string' ? undefined : await sendOrderEmail(mail, claim.message, claim.key, request)
    if (result?.kind === 'auth') console.warn(JSON.stringify({ event: 'shop_mail_auth_failed' }))
    // Takes the note back: it then counts for nothing.
    if (result && result.kind !== 'sent') await recordAction(db, res, MESSAGE_NOT_SENT, code.data, detail)
    const outcome = result && result.kind !== 'sent' ? 'MAIL_NOT_SENT' : claim
    const errors = { NOT_FOUND: [404, payoutId ? 'Payment unavailable.' : 'Coupon unavailable.'], NO_EMAIL: [409, 'Save the person\'s Gmail address first.'],
      NOT_ALLOWED_NOW: [409, payoutId ? 'This payment was taken back or is already confirmed.' : 'This code is off. Turn it on first.'],
      JUST_SENT: [409, 'This message was sent a moment ago. Try again in a minute.'],
      MAIL_LIMIT: [409, 'This message was sent 3 times today. Please call the person.'],
      MAIL_NOT_SENT: [503, 'The message was not sent. Try again in a minute.'] } as const
    if (typeof outcome === 'string') return adminFailure(res, errors[outcome][0], outcome === 'JUST_SENT' ? 'NOT_ALLOWED_NOW' : outcome, errors[outcome][1])
    res.json({ data: { sentAt: outcome.at.toISOString() } })
  })

  const handleBody: ErrorRequestHandler = (error, _req, res, next) => {
    const status = (error as { status?: number })?.status
    if (status === 400 || status === 413 || status === 415) return adminFailure(res, status, 'INVALID_INPUT', 'Check the coupon.')
    next(error)
  }
  router.use('/coupons', handleBody)
  return router
}
