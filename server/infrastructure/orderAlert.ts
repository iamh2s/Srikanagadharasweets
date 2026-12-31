import { Router, json, type ErrorRequestHandler, type RequestHandler, type Response } from 'express'
import { z } from 'zod'
import { type PrismaClient } from '../generated/prisma/client.js'
import { adminFailure, recheckAdmin, recordAction } from './adminCatalog.js'
import { whatsAppMobile } from './whatsapp.js'

// The number that gets a WhatsApp message for each paid order (owner, 31 Dec): one saved row, edited like the announcement
// bar. No row or a null phone means no message.
export const orderAlertInput = z.strictObject({ phone: z.string().refine(whatsAppMobile).nullable(),
  version: z.number().int().min(0).max(2_147_483_646) })
type OrderAlert = { phone: string | null, version: number }

function orderAlertStore(db: PrismaClient) {
  const read = async (): Promise<OrderAlert> =>
    await db.orderAlert.findUnique({ where: { id: 1 }, select: { phone: true, version: true } }) ?? { phone: null, version: 0 }
  // The version is the edit check, as in announcements.ts: a stale save returns null and changes nothing.
  async function save({ phone, version }: OrderAlert, res: Response): Promise<OrderAlert | null> {
    try {
      return await db.$transaction(async tx => {
        const data = { phone, updatedBy: res.locals.adminUid as string }
        if (version === 0) await tx.orderAlert.create({ data: { id: 1, version: 1, ...data } })
        else if ((await tx.orderAlert.updateMany({ where: { id: 1, version }, data: { ...data, version: version + 1 } })).count !== 1) return null
        await recordAction(tx, res, 'New order message number saved', undefined, phone ? 'number ending ' + phone.slice(-4) : 'no number')
        return { phone, version: version + 1 }
      })
    } catch (error) {
      if (version === 0 && (error as { code?: string })?.code === 'P2002') return null
      throw error
    }
  }
  return { read, save }
}

// Mounted inside postgresAdminRoutes, after its noStore and adminOnly (session, origin and CSRF checks). Every admin is a Super Admin.
export function orderAlertRoutes(db: PrismaClient, adminOnly: RequestHandler, whatsappOn: boolean) {
  const store = orderAlertStore(db)
  const router = Router()
  router.get('/order-alert', async (_req, res) => res.json({ data: { ...await store.read(), whatsappOn } }))
  router.put('/order-alert', json({ limit: '1kb', inflate: false }), async (req, res) => {
    const input = orderAlertInput.safeParse(req.body)
    if (!input.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Enter a 10-digit Indian mobile number, or leave it empty.')
    if (!await recheckAdmin(adminOnly, req, res)) return
    const saved = await store.save(input.data, res)
    if (!saved) return adminFailure(res, 409, 'ORDER_ALERT_CHANGED', 'Someone else changed the number. Reload it before saving.')
    res.json({ data: { ...saved, whatsappOn } })
  })
  const handleBody: ErrorRequestHandler = (error, _req, res, next) => {
    const status = (error as { status?: number })?.status
    if (status === 400 || status === 413 || status === 415) return adminFailure(res, status, 'INVALID_INPUT', 'Check the number.')
    next(error)
  }
  router.use('/order-alert', handleBody)
  return router
}
