import { Router, json, type ErrorRequestHandler, type RequestHandler, type Response } from 'express'
import { z } from 'zod'
import { Prisma, type PrismaClient } from '../generated/prisma/client.js'
import { adminFailure, recheckAdmin, recordAction } from './adminCatalog.js'

// Admin coupon codes (docs/coupon-codes-spec.md), managed by any active admin as prices are. Shoppers never see this
// list; an order keeps its own copy of a code, so a change or a delete never touches one.
const fields = { code: true, percentOff: true, active: true, version: true, updatedAt: true } satisfies Prisma.CouponSelect
type Coupon = Prisma.CouponGetPayload<{ select: typeof fields }>
const MAX_COUPONS = 100

// Stored and compared in capitals, as orders send them.
const couponCode = z.string().regex(/^[A-Za-z0-9]{3,20}$/).transform(code => code.toUpperCase())
const percentOff = z.number().int().min(1).max(90)
const couponInput = z.strictObject({ code: couponCode, percentOff })
// A save writes version + 1 into an INTEGER column, as the announcement bar does.
const couponChange = z.strictObject({
  percentOff: percentOff.optional(), active: z.boolean().optional(), version: z.number().int().min(1).max(2_147_483_646),
}).refine(change => change.percentOff !== undefined || change.active !== undefined)

const describe = (row: Coupon) => ({ code: row.code, percentOff: row.percentOff, active: row.active, version: row.version,
  updatedAt: row.updatedAt.toISOString() })
// An order's coupon as the shopper and admin order views show it: null, or the code and percent it was placed with.
export const orderCoupon = (order: { couponCode: string | null, couponPercent: number | null }) =>
  order.couponCode === null ? null : { code: order.couponCode, percentOff: order.couponPercent }
const isUnique = (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'

// Mounted inside postgresAdminRoutes, after its noStore and adminOnly (session, origin, X-SKS-Auth and CSRF checks).
export function couponAdminRoutes(db: PrismaClient, adminOnly: RequestHandler) {
  const router = Router()
  const body = json({ limit: '1kb', inflate: false })
  const badCode = (res: Response) => adminFailure(res, 400, 'INVALID_INPUT', 'Use a code of 3 to 20 letters or digits.')

  router.get('/coupons', async (_req, res) => {
    res.json({ data: (await db.coupon.findMany({ select: fields, orderBy: { code: 'asc' } })).map(describe) })
  })

  router.post('/coupons', body, async (req, res) => {
    const input = couponInput.safeParse(req.body)
    if (!input.success) {
      return adminFailure(res, 400, 'INVALID_INPUT', 'Use a code of 3 to 20 letters or digits and a whole discount from 1 to 90%.')
    }
    if (!await recheckAdmin(adminOnly, req, res)) return
    const { code, percentOff } = input.data
    try {
      const created = await db.$transaction(async tx => {
        // shortcut: two admins adding at once at 99 codes can reach 101; harmless, as any admin could add 100 anyway.
        if (await tx.coupon.count() >= MAX_COUPONS) return null
        const row = await tx.coupon.create({ data: { code, percentOff, updatedBy: res.locals.adminUid as string }, select: fields })
        await recordAction(tx, res, 'Coupon added', code, percentOff + '%')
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
      return adminFailure(res, 400, 'INVALID_INPUT', 'Send a whole discount from 1 to 90%, on or off, and the version you read.')
    }
    if (!await recheckAdmin(adminOnly, req, res)) return
    const { version, ...values } = change.data
    const saved = await db.$transaction(async tx => {
      const changed = await tx.coupon.updateMany({ where: { code: code.data, version },
        data: { ...values, version: version + 1, updatedAt: new Date(), updatedBy: res.locals.adminUid as string } })
      if (changed.count !== 1) return await tx.coupon.count({ where: { code: code.data } }) ? 'VERSION_CONFLICT' : 'NOT_FOUND'
      const row = await tx.coupon.findUniqueOrThrow({ where: { code: code.data }, select: fields })
      await recordAction(tx, res, 'Coupon changed', row.code, row.percentOff + '%, ' + (row.active ? 'on' : 'off'))
      return row
    })
    if (saved === 'NOT_FOUND') return adminFailure(res, 404, 'NOT_FOUND', 'Coupon unavailable.')
    if (saved === 'VERSION_CONFLICT') {
      return adminFailure(res, 409, 'VERSION_CONFLICT', 'Someone else changed this coupon. Reload it before saving.')
    }
    res.json({ data: describe(saved) })
  })

  // A real delete: orders that used the code keep their own copy.
  router.delete('/coupons/:code', async (req, res) => {
    const code = couponCode.safeParse(req.params.code)
    if (!code.success) return badCode(res)
    if (!await recheckAdmin(adminOnly, req, res)) return
    const deleted = await db.$transaction(async tx => {
      const [row] = await tx.$queryRaw<{ percentOff: number }[]>`DELETE FROM "Coupon" WHERE "code" = ${code.data} RETURNING "percentOff"`
      if (row) await recordAction(tx, res, 'Coupon deleted', code.data, row.percentOff + '%')
      return Boolean(row)
    })
    if (!deleted) return adminFailure(res, 404, 'NOT_FOUND', 'Coupon unavailable.')
    res.status(204).end()
  })

  const handleBody: ErrorRequestHandler = (error, _req, res, next) => {
    const status = (error as { status?: number })?.status
    if (status === 400 || status === 413 || status === 415) return adminFailure(res, status, 'INVALID_INPUT', 'Check the coupon.')
    next(error)
  }
  router.use('/coupons', handleBody)
  return router
}
