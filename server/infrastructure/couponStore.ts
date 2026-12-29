import { Router, json, type ErrorRequestHandler, type RequestHandler, type Response } from 'express'
import { z } from 'zod'
import { GIFT_STEPS, type CodeOwner, type CodePayout, type CodeStatement, type GiftStep, type OrderShare, type ShareFlag } from '../../shared/codeGift.js'
import { Prisma, type PrismaClient } from '../generated/prisma/client.js'
import { formLimit, type LimitStores } from '../security/writeLimits.js'
import { adminFailure, noStore, recheckAdmin, recordAction } from './adminCatalog.js'
import { rupees } from './whatsapp.js'

// Admin coupon codes (docs/coupon-codes-spec.md), managed by any active admin as prices are. Shoppers never see this
// list; an order keeps its own copy of a code, so a change or a delete never touches one.
const fields = { code: true, percentOff: true, active: true, version: true, updatedAt: true,
  ownerName: true, ownerPhone: true, ownerPercent: true, steps: true } satisfies Prisma.CouponSelect
type Coupon = Prisma.CouponGetPayload<{ select: typeof fields }>
const MAX_COUPONS = 100

// Stored and compared in capitals, as orders send them.
const couponCode = z.string().regex(/^[A-Za-z0-9]{3,20}$/).transform(code => code.toUpperCase())
const percentOff = z.number().int().min(1).max(90)
// A code for a person (docs/cancel-and-code-owners-spec.md, part 2). Each step asks for more sweets and gives more, so the
// first step, which percentOff keeps, is always the smallest gift.
const giftSteps = z.array(z.strictObject({ fromPaise: z.number().int().min(100).max(10_000_000).multipleOf(100), percent: percentOff }))
  .min(1).max(5).refine(steps => steps.every((step, index) =>
    index === 0 || (step.fromPaise > steps[index - 1].fromPaise && step.percent > steps[index - 1].percent)))
const codeOwner = z.strictObject({ name: z.string().trim().min(1).max(80), phone: z.string().regex(/^\+91[6-9]\d{9}$/),
  percent: z.number().int().min(1).max(30), steps: giftSteps.optional() })
const ownerFields = ({ name, phone, percent, steps }: z.infer<typeof codeOwner>) =>
  ({ ownerName: name, ownerPhone: phone, ownerPercent: percent, ...(steps && { steps, percentOff: steps[0].percent }) })
const couponInput = z.union([z.strictObject({ code: couponCode, percentOff }), z.strictObject({ code: couponCode, owner: codeOwner })])
// A save writes version + 1 into an INTEGER column, as the announcement bar does.
const couponChange = z.strictObject({
  percentOff: percentOff.optional(), owner: codeOwner.optional(), active: z.boolean().optional(), version: z.number().int().min(1).max(2_147_483_646),
}).refine(change => change.percentOff !== undefined || change.owner !== undefined || change.active !== undefined)
  .refine(change => change.percentOff === undefined || change.owner === undefined)
const payoutInput = z.strictObject({ amountPaise: z.number().int().min(1).max(2_147_483_647) })
const statementQuery = z.strictObject({ month: z.string().regex(/^20\d{2}-(?:0[1-9]|1[0-2])$/) })

// The share of each paid order with a person's code, always counted from the order and its refunds, never stored. "paise" is
// the sweets after the discount, less every refund that has not failed; a cancelled order earns nothing. An archived order
// still counts: tidying the order list must not change what the shop owes.
const shareRows = Prisma.sql`SELECT o."id", o."couponCode" AS "code", o."paidAt", o."dispatchedAt", o."cancelledAt", m."paise",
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
    LEFT JOIN (SELECT "code", count(*) AS "orders", sum("paise") AS "sweets", sum("share") FILTER (WHERE "dispatchedAt" IS NOT NULL) AS "earned",
        sum("share") FILTER (WHERE "dispatchedAt" IS NULL) AS "waiting"
      FROM (${shareRows}) r WHERE "cancelledAt" IS NULL GROUP BY "code") s ON s."code" = c."code"
    LEFT JOIN (SELECT "code", sum("amountPaise") AS "paid", sum("amountPaise") FILTER (WHERE "paidAt" >= ${taxYearStart(now)}) AS "taxYear"
      FROM "CouponPayout" WHERE "voidedAt" IS NULL GROUP BY "code") p ON p."code" = c."code"
    WHERE c."ownerPercent" IS NOT NULL ${code === undefined ? Prisma.empty : Prisma.sql`AND c."code" = ${code}`}`
  return new Map(rows.map(row => [row.code, row]))
}

type ShareRow = { id: string, name: string, percent: number, sweetsPaise: number, sharePaise: number, paidAt: Date, dispatchedAt: Date | null,
  cancelledAt: Date | null, own: boolean, sameContact: boolean, sameAddress: boolean }
// The orders `where` picks (o is the order, r its share row), each with what an admin should look at before paying: the
// person's own phone, or a contact or address already used with this code or by the person.
// shortcut: compares each picked order with every order, fine at this shop's thousands; store the keys when that gets slow.
async function shareDetails(db: PrismaClient, where: Prisma.Sql) {
  const contact = (order: string) => Prisma.raw(`${order}."deliveryAddress"->>'contact'`)
  // NULL once the address was deleted, so deleted ones never match each other.
  const address = (order: string) => Prisma.raw(`lower(regexp_replace((${order}."deliveryAddress"->>'street') || (${order}."deliveryAddress"->>'pincode'), '[[:space:][:punct:]]', '', 'g'))`)
  const other = Prisma.sql`SELECT 1 FROM "CommerceOrder" x WHERE x."id" <> o."id" AND x."paymentState" = 'PAID' AND x."cancelledAt" IS NULL`
  const sameCode = Prisma.sql`(x."couponCode" = o."couponCode" AND x."couponSharePercent" IS NOT NULL)`
  const rows = await db.$queryRaw<ShareRow[]>`SELECT o."id", c."ownerName" AS "name", o."couponSharePercent" AS "percent",
      r."paise"::float8 AS "sweetsPaise", r."share"::float8 AS "sharePaise", r."paidAt", r."dispatchedAt", r."cancelledAt",
      (o."couponSharePercent" = 0 OR COALESCE(${contact('o')} = c."ownerPhone", false) OR COALESCE(k."phone" = c."ownerPhone", false)) AS "own",
      EXISTS (${other} AND ${sameCode} AND ${contact('x')} = ${contact('o')}) AS "sameContact",
      EXISTS (${other} AND (${sameCode} OR ${contact('x')} = c."ownerPhone") AND ${address('x')} = ${address('o')}) AS "sameAddress"
    FROM (${shareRows}) r JOIN "CommerceOrder" o ON o."id" = r."id" JOIN "Coupon" c ON c."code" = r."code"
      JOIN "Customer" k ON k."id" = o."customerId"
    WHERE ${where} ORDER BY COALESCE(r."dispatchedAt", r."paidAt"), o."id"`
  return rows.map(({ own, sameContact, sameAddress, ...row }) => ({ ...row,
    flags: [own && 'OWNER', sameContact && 'SAME_CONTACT', sameAddress && 'SAME_ADDRESS'].filter(Boolean) as ShareFlag[] }))
}

// The shares of one page of admin orders, by order id.
export async function orderShares(db: PrismaClient, orders: { id: string, couponSharePercent: number | null, paymentState: string }[]) {
  const ids = orders.filter(order => order.couponSharePercent !== null && order.paymentState === 'PAID').map(order => order.id)
  const rows = ids.length ? await shareDetails(db, Prisma.sql`o."id" IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))})`) : []
  return new Map<string, OrderShare>(rows.map(({ id, name, percent, sweetsPaise, sharePaise, flags }) =>
    [id, { name, percent, sweetsPaise, sharePaise, flags }]))
}

const describe = (row: Coupon, sums?: Sums) => ({ code: row.code, percentOff: row.percentOff, active: row.active, version: row.version,
  updatedAt: row.updatedAt.toISOString(), owner: row.ownerPercent === null ? null : {
    name: row.ownerName!, phone: row.ownerPhone!, percent: row.ownerPercent, steps: row.steps as unknown as GiftStep[],
    orders: sums?.orders ?? 0, sweetsPaise: sums?.sweetsPaise ?? 0, earnedPaise: sums?.earnedPaise ?? 0, waitingPaise: sums?.waitingPaise ?? 0,
    paidPaise: sums?.paidPaise ?? 0, toPayPaise: (sums?.earnedPaise ?? 0) - (sums?.paidPaise ?? 0),
    paidThisTaxYearPaise: sums?.paidThisTaxYearPaise ?? 0 } satisfies CodeOwner })
// For the audit log: never the person's name or phone.
const summary = (row: Coupon) => row.ownerPercent === null ? row.percentOff + '%'
  : `share ${row.ownerPercent}%, gift ${(row.steps as unknown as GiftStep[]).map(step => `${step.percent}% from ₹${rupees(step.fromPaise)}`).join(', ')}`
const payoutFields = { id: true, amountPaise: true, paidAt: true, voidedAt: true } satisfies Prisma.CouponPayoutSelect
const describePayout = (row: Prisma.CouponPayoutGetPayload<{ select: typeof payoutFields }>): CodePayout =>
  ({ ...row, paidAt: row.paidAt.toISOString(), voidedAt: row.voidedAt?.toISOString() ?? null })
// An order's coupon as the shopper and admin order views show it: null, or the code and percent it was placed with.
export const orderCoupon = (order: { couponCode: string | null, couponPercent: number | null }) =>
  order.couponCode === null ? null : { code: order.couponCode, percentOff: order.couponPercent }

// Public: the gift steps of a person's code that is on. Everything else gets one and the same 404, so this address never
// tells a normal coupon from a wrong code, and never names the person or the share.
export function giftRoutes(db: Pick<PrismaClient, 'coupon'>, stores?: LimitStores) {
  const router = Router()
  router.get('/:code', noStore, formLimit(stores, { name: 'gift', limit: 60, windowMs: 15 * 60_000 }), async (req, res) => {
    const code = couponCode.safeParse(req.params.code)
    const row = code.success
      ? await db.coupon.findFirst({ where: { code: code.data, active: true, ownerPercent: { not: null } }, select: { steps: true } }) : null
    if (!row) return adminFailure(res, 404, 'NOT_FOUND', 'This gift is not available.')
    res.json({ data: { steps: row.steps } })
  })
  return router
}

const isUnique = (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'

// Mounted inside postgresAdminRoutes, after its noStore and adminOnly (session, origin, X-SKS-Auth and CSRF checks).
export function couponAdminRoutes(db: PrismaClient, adminOnly: RequestHandler, now = Date.now) {
  const router = Router()
  const body = json({ limit: '1kb', inflate: false })
  const badCode = (res: Response) => adminFailure(res, 400, 'INVALID_INPUT', 'Use a code of 3 to 20 letters or digits.')

  router.get('/coupons', async (_req, res) => {
    const [coupons, sums] = await Promise.all([db.coupon.findMany({ select: fields, orderBy: { code: 'asc' } }), ownerSums(db, now())])
    res.json({ data: coupons.map(row => describe(row, sums.get(row.code))) })
  })

  router.post('/coupons', body, async (req, res) => {
    const input = couponInput.safeParse(req.body)
    if (!input.success) {
      return adminFailure(res, 400, 'INVALID_INPUT', 'Use a code of 3 to 20 letters or digits and a whole discount from 1 to 90%, or a name, an Indian mobile number and a share from 1 to 30%.')
    }
    if (!await recheckAdmin(adminOnly, req, res)) return
    const { code } = input.data
    const steps = 'owner' in input.data ? input.data.owner.steps ?? GIFT_STEPS : []
    const values = 'owner' in input.data ? { ...ownerFields({ ...input.data.owner, steps }), percentOff: steps[0].percent }
      : { percentOff: input.data.percentOff }
    try {
      const created = await db.$transaction(async tx => {
        // shortcut: two admins adding at once at 99 codes can reach 101; harmless, as any admin could add 100 anyway.
        if (await tx.coupon.count() >= MAX_COUPONS) return null
        const row = await tx.coupon.create({ data: { code, ...values, updatedBy: res.locals.adminUid as string }, select: fields })
        await recordAction(tx, res, 'Coupon added', code, summary(row))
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
      return adminFailure(res, 400, 'INVALID_INPUT', 'Send a whole discount from 1 to 90% or the person\'s details, on or off, and the version you read.')
    }
    if (!await recheckAdmin(adminOnly, req, res)) return
    const { version, owner, ...values } = change.data
    const saved = await db.$transaction(async tx => {
      const changed = await tx.coupon.updateMany({ where: { code: code.data, version,
        // A discount fits only a normal coupon, a person's details only a person's code: neither ever becomes the other.
        ...(owner ? { ownerPercent: { not: null } } : values.percentOff !== undefined && { ownerPercent: null }) },
        data: { ...values, ...(owner && ownerFields(owner)), version: version + 1, updatedAt: new Date(), updatedBy: res.locals.adminUid as string } })
      if (changed.count !== 1) {
        const row = await tx.coupon.findUnique({ where: { code: code.data }, select: { version: true } })
        return !row ? 'NOT_FOUND' : row.version === version ? 'WRONG_KIND' : 'VERSION_CONFLICT'
      }
      const row = await tx.coupon.findUniqueOrThrow({ where: { code: code.data }, select: fields })
      await recordAction(tx, res, 'Coupon changed', row.code, summary(row) + ', ' + (row.active ? 'on' : 'off'))
      return row
    })
    if (saved === 'NOT_FOUND') return adminFailure(res, 404, 'NOT_FOUND', 'Coupon unavailable.')
    if (saved === 'WRONG_KIND') return adminFailure(res, 400, 'INVALID_INPUT', 'A normal coupon has a discount, a code for a person has the person\'s details.')
    if (saved === 'VERSION_CONFLICT') {
      return adminFailure(res, 409, 'VERSION_CONFLICT', 'Someone else changed this coupon. Reload it before saving.')
    }
    res.json({ data: describe(saved, (await ownerSums(db, now(), saved.code)).get(saved.code)) })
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

  // One month of a person's code: order numbers and sums only, never a customer's data.
  router.get('/coupons/:code/statement', async (req, res) => {
    const code = couponCode.safeParse(req.params.code)
    const query = statementQuery.safeParse(req.query)
    if (!code.success || !query.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Use a coupon code and a month like 2026-12.')
    if (!await db.coupon.count({ where: { code: code.data, ownerPercent: { not: null } } })) return adminFailure(res, 404, 'NOT_FOUND', 'Coupon unavailable.')
    const { month } = query.data
    const [year, number] = month.split('-').map(Number)
    const [from, to] = [number - 1, number].map(index => new Date(Date.UTC(year, index, 1) - istOffset))
    const [orders, payouts] = await Promise.all([
      shareDetails(db, Prisma.sql`r."code" = ${code.data} AND COALESCE(r."dispatchedAt", r."paidAt") >= ${from} AND COALESCE(r."dispatchedAt", r."paidAt") < ${to}`),
      db.couponPayout.findMany({ where: { code: code.data }, select: payoutFields, orderBy: [{ paidAt: 'desc' }, { id: 'desc' }], take: 100 }),
    ])
    res.json({ data: { code: code.data, month, payouts: payouts.map(describePayout), orders: orders.map(order => ({
      number: order.id.slice(0, 8).toUpperCase(), day: new Date((order.dispatchedAt ?? order.paidAt).getTime() + istOffset).toISOString().slice(0, 10),
      state: order.cancelledAt ? 'cancelled' : order.dispatchedAt ? 'sent' : 'waiting',
      sweetsPaise: order.sweetsPaise, sharePaise: order.sharePaise, flags: order.flags })) } satisfies CodeStatement })
  })

  // "I paid ₹540": notes what the shop paid by hand; it moves no money. The amount must be exactly what is to pay now, so a
  // double press or two admins can't note it twice.
  router.post('/coupons/:code/payouts', body, async (req, res) => {
    const code = couponCode.safeParse(req.params.code)
    const input = payoutInput.safeParse(req.body)
    if (!code.success || !input.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Send the amount you paid, in paise.')
    if (!await recheckAdmin(adminOnly, req, res)) return
    const { amountPaise } = input.data
    const payout = await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM "Coupon" WHERE "code" = ${code.data} FOR UPDATE`
      const sums = (await ownerSums(tx, now(), code.data)).get(code.data)
      if (!sums) return 'NOT_FOUND'
      if (sums.earnedPaise - sums.paidPaise !== amountPaise) return 'PAYOUT_CHANGED'
      await recordAction(tx, res, 'Code share paid', code.data, '₹' + rupees(amountPaise))
      return tx.couponPayout.create({ data: { code: code.data, amountPaise, paidAt: new Date(now()), paidBy: res.locals.adminUid as string }, select: payoutFields })
    })
    if (payout === 'NOT_FOUND') return adminFailure(res, 404, 'NOT_FOUND', 'Coupon unavailable.')
    if (payout === 'PAYOUT_CHANGED') return adminFailure(res, 409, 'PAYOUT_CHANGED', 'The amount to pay has changed. Reload it first.')
    res.status(201).json({ data: describePayout(payout) })
  })

  // Takes back a wrong press. The row stays, and a repeat changes nothing.
  router.delete('/coupons/:code/payouts/:id', async (req, res) => {
    const code = couponCode.safeParse(req.params.code)
    const id = z.uuid().safeParse(req.params.id)
    if (!code.success || !id.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Use a valid payment.')
    if (!await recheckAdmin(adminOnly, req, res)) return
    const payout = await db.$transaction(async tx => {
      const where = { id: id.data, code: code.data }
      const { count } = await tx.couponPayout.updateMany({ where: { ...where, voidedAt: null },
        data: { voidedAt: new Date(now()), voidedBy: res.locals.adminUid as string } })
      const row = await tx.couponPayout.findFirst({ where, select: payoutFields })
      if (row && count) await recordAction(tx, res, 'Code share payment taken back', code.data, '₹' + rupees(row.amountPaise))
      return row
    })
    if (!payout) return adminFailure(res, 404, 'NOT_FOUND', 'Payment unavailable.')
    res.json({ data: describePayout(payout) })
  })

  const handleBody: ErrorRequestHandler = (error, _req, res, next) => {
    const status = (error as { status?: number })?.status
    if (status === 400 || status === 413 || status === 415) return adminFailure(res, status, 'INVALID_INPUT', 'Check the coupon.')
    next(error)
  }
  router.use('/coupons', handleBody)
  return router
}
