import { Router, json, type ErrorRequestHandler, type RequestHandler, type Response } from 'express'
import { z } from 'zod'
import type { ZoneSource } from '../delivery.js'
import { deliveryZoneIds, deliveryZoneModes, deliveryZoneNames, zoneOpen, type DeliveryZoneId } from '../deliveryZones.js'
import { type Prisma, type PrismaClient } from '../generated/prisma/client.js'
import { adminFailure, recheckAdmin, recordAction } from './adminCatalog.js'

// Charges and days per zone (docs/delivery-charges-spec.md), set by any active admin as product prices are.
const zoneFields = { id: true, mode: true, chargePaise: true, minDays: true, maxDays: true } satisfies Prisma.DeliveryZoneSelect
const adminFields = { ...zoneFields, version: true, updatedAt: true } satisfies Prisma.DeliveryZoneSelect
type AdminZone = Prisma.DeliveryZoneGetPayload<{ select: typeof adminFields }>

const days = z.number().int().min(0).max(30).nullable()
// A save writes version + 1 into an INTEGER column, as the announcement bar does.
export const deliveryZoneInput = z.strictObject({
  mode: z.enum(deliveryZoneModes),
  chargePaise: z.number().int().min(0).max(500_000).nullable(), minDays: days, maxDays: days,
  version: z.number().int().min(0).max(2_147_483_646),
})

export function deliveryZoneStore(db: PrismaClient) {
  const find: ZoneSource = id => db.deliveryZone.findUnique({ where: { id }, select: zoneFields })
  const list = () => db.deliveryZone.findMany({ select: adminFields })
  // A stale version changes no row and returns null.
  async function save(id: DeliveryZoneId, input: z.infer<typeof deliveryZoneInput>, res: Response): Promise<AdminZone | null> {
    const { version, ...values } = input
    return db.$transaction(async tx => {
      const changed = await tx.deliveryZone.updateMany({ where: { id, version },
        data: { ...values, version: version + 1, updatedAt: new Date(), updatedBy: res.locals.adminUid as string } })
      if (changed.count !== 1) return null
      await recordAction(tx, res, 'Delivery zone changed', id, values.mode !== 'FIXED' ? values.mode.toLowerCase()
        : values.chargePaise + ' paise' + (values.minDays === null ? '' : ', ' + values.minDays + '-' + values.maxDays + ' days'))
      return tx.deliveryZone.findUniqueOrThrow({ where: { id }, select: adminFields })
    })
  }
  return { find, list, save }
}

// A QUOTE zone takes orders too: the shop confirms each order's charge (docs/delivery-quotes-spec.md §1).
const describe = (zone: AdminZone) => ({ id: zone.id, name: deliveryZoneNames[zone.id as DeliveryZoneId], mode: zone.mode,
  chargePaise: zone.chargePaise, minDays: zone.minDays, maxDays: zone.maxDays, open: zone.mode === 'QUOTE' || zoneOpen(zone), version: zone.version, updatedAt: zone.updatedAt?.toISOString() ?? null })

// Mounted inside postgresAdminRoutes, after its noStore and adminOnly (session, origin and CSRF checks).
export function deliveryZoneAdminRoutes(store: ReturnType<typeof deliveryZoneStore>, adminOnly: RequestHandler) {
  const router = Router()
  router.get('/delivery-zones', async (_req, res) => {
    const rows = new Map((await store.list()).map(row => [row.id, row]))
    res.json({ data: deliveryZoneIds.flatMap(id => rows.has(id) ? [describe(rows.get(id)!)] : []) })
  })
  router.patch('/delivery-zones/:id', json({ limit: '1kb', inflate: false }), async (req, res) => {
    const id = req.params.id
    if (!/^[a-z-]{1,32}$/.test(id)) return adminFailure(res, 400, 'INVALID_INPUT', 'Use a valid delivery zone.')
    if (!(deliveryZoneIds as readonly string[]).includes(id)) return adminFailure(res, 404, 'NOT_FOUND', 'Delivery zone unavailable.')
    const zone = id as DeliveryZoneId
    const input = deliveryZoneInput.safeParse(req.body)
    const { mode, chargePaise, minDays, maxDays } = input.data ?? {}
    // Only a FIXED zone stores a charge, and it must (the table's CHECK); QUOTE and CLOSED send none.
    if (!input.success || (mode === 'FIXED') !== (chargePaise !== null)
      || (minDays === null) !== (maxDays === null) || minDays! > maxDays! || (zone === 'local' && minDays !== null)) {
      return adminFailure(res, 400, 'INVALID_INPUT', 'Use a charge of ₹0 to ₹5,000 and delivery days from 0 to 30, the first no more than the second.')
    }
    if (input.data.chargePaise !== null && zone !== 'local' && minDays === null) {
      return adminFailure(res, 409, 'ZONE_INCOMPLETE', 'Set the delivery days before opening this zone.')
    }
    if (!await recheckAdmin(adminOnly, req, res)) return
    const saved = await store.save(zone, input.data, res)
    if (!saved) return adminFailure(res, 409, 'VERSION_CONFLICT', 'Someone else changed this zone. Reload it before saving.')
    res.json({ data: describe(saved) })
  })
  const handleBody: ErrorRequestHandler = (error, _req, res, next) => {
    const status = (error as { status?: number })?.status
    if (status === 400 || status === 413 || status === 415) return adminFailure(res, status, 'INVALID_INPUT', 'Check the delivery zone.')
    next(error)
  }
  router.use('/delivery-zones', handleBody)
  return router
}
