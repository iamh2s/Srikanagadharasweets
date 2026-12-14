import { json, Router, type ErrorRequestHandler, type Request, type Response } from 'express'
import type { catalogDatabase } from './catalogDatabase.js'
import { deliveryZoneNames, zoneFor, zoneOpen, type DeliveryZoneId, type DeliveryZoneRow } from './deliveryZones.js'
import { orderContactInput } from './locations.js'

const pincodePattern = /^[1-9]\d{5}$/
// Legacy SQLite test checkout only (razorpayTest.ts, never built in production): its private fixture zones.
function testZone(pincode: string) {
  return pincode === '600001'
    ? { zone: 'test-local', chargePaise: 5000, leadDays: 1 }
    : { zone: 'test-regional', chargePaise: 9000, leadDays: 2 }
}
const day = 86_400_000
const istOffset = 330 * 60_000
const cutoffHour = 15
const stockPerSku = 12
const dateString = (timestamp: number) => new Date(timestamp).toISOString().slice(0, 10)

function nextDeliveryDate(now: number, leadDays: number) {
  const local = new Date(now + istOffset)
  let date = Date.parse(dateString(local.getTime())) + (leadDays + Number(local.getUTCHours() >= cutoffHour)) * day
  while (new Date(date).getUTCDay() === 0) date += day
  return dateString(date)
}

function calendarDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return
  const timestamp = Date.parse(value)
  if (Number.isFinite(timestamp) && dateString(timestamp) === value) return timestamp
}

// The delivery slots in IST, shared by the checkout's slot list and the WhatsApp confirmation's {{5}}.
export const deliverySlots = [{ id: 'morning', start: '09:00', end: '12:00' }, { id: 'afternoon', start: '14:00', end: '18:00' }] as const
// The text the checkout shows for a slot, for example 09:00–12:00 IST.
export function deliverySlotLabel(id: string) {
  const slot = deliverySlots.find(candidate => candidate.id === id)
  return slot && `${slot.start}–${slot.end} IST`
}

function slotOptions(date: string, leadDays: number, instant: number) {
  const earliestDate = nextDeliveryDate(instant, leadDays)
  const latestDate = dateString(instant + istOffset + 30 * day)
  const timestamp = calendarDate(date)
  const eligible = timestamp !== undefined && date >= earliestDate && date <= latestDate && new Date(timestamp).getUTCDay() !== 0
  const slots = eligible ? deliverySlots.map(({ id, start, end }) =>
    ({ id, startsAt: `${date}T${start}:00+05:30`, endsAt: `${date}T${end}:00+05:30` })) : []
  return { date, earliestDate, latestDate, slots }
}

// Every zone has the same preparation rule: tomorrow in IST, one more day after the cutoff, never a Sunday.
const preparationDays = 1
const addDays = (date: string, days: number) => dateString(Date.parse(date) + days * day)

// Local delivery keeps the timed slots; every other zone dispatches on the chosen date and arrives within its window.
export function zoneSlots(zone: DeliveryZoneRow, date: string, instant: number) {
  const options = slotOptions(date, preparationDays, instant)
  if (zone.id === 'local' || !options.slots.length) return options
  return { ...options, slots: [{ id: 'dispatch', date, expectedFrom: addDays(date, zone.minDays!), expectedTo: addDays(date, zone.maxDays!) }] }
}

// A QUOTE zone has one slot, "quote", on any date a dispatch could take: the shop sets the charge and send time later.
export function quoteSlots(date: string, instant: number) {
  const options = slotOptions(date, preparationDays, instant)
  return { ...options, slots: options.slots.length ? [{ id: 'quote', date }] : [] }
}

export type DeliveryQuote = { zone: string, chargePaise: number, minDays: number | null, maxDays: number | null, slotId: string,
  awaitsQuote: boolean }

// The one place a delivery charge comes from: the zone row the caller read. Closed or missing zones never price an order;
// a QUOTE zone prices it at 0 until the shop's quote (docs/delivery-quotes-spec.md §2).
export function deliveryQuote(zone: DeliveryZoneRow | undefined, date: string, slotId: string, instant: number)
  : DeliveryQuote | { error: 'DELIVERY_UNAVAILABLE' | 'SLOT_UNAVAILABLE' } {
  if (zone?.mode === 'QUOTE') {
    if (!quoteSlots(date, instant).slots.some(slot => slot.id === slotId)) return { error: 'SLOT_UNAVAILABLE' }
    return { zone: zone.id, chargePaise: 0, minDays: null, maxDays: null, slotId, awaitsQuote: true }
  }
  if (!zone || !zoneOpen(zone)) return { error: 'DELIVERY_UNAVAILABLE' }
  if (!zoneSlots(zone, date, instant).slots.some(slot => slot.id === slotId)) return { error: 'SLOT_UNAVAILABLE' }
  return { zone: zone.id, chargePaise: zone.chargePaise!, minDays: zone.minDays, maxDays: zone.maxDays, slotId, awaitsQuote: false }
}

export type ZoneSource = (id: DeliveryZoneId) => Promise<DeliveryZoneRow | null | undefined>

// The public delivery lookups for the real checkout. A missing zone row reads as closed.
export function deliveryLookupRoutes(
  zones: ZoneSource,
  error: (res: Response, status: number, code: string, message: string) => void,
  validQuery: (req: Request, allowed: string[]) => boolean,
  now = Date.now,
) {
  const router = Router()
  const openZone = async (pincode: string) => {
    const id = zoneFor(pincode)
    const found = id ? await zones(id) : undefined
    const row = found && (found.mode === 'QUOTE' || zoneOpen(found)) ? found : undefined
    return { id, row, quote: row?.mode === 'QUOTE' }
  }
  router.get('/pincodes/:pincode', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    const { pincode } = req.params
    if (!validQuery(req, []) || !pincodePattern.test(pincode)) {
      return error(res, 400, 'INVALID_PINCODE', 'Use a six-digit pincode.')
    }
    const { id, row, quote } = await openZone(pincode)
    // A QUOTE zone shows no charge or days: the shop confirms them for each order.
    const fixed = quote ? undefined : row
    res.json({ data: { pincode, serviceable: Boolean(row), zone: id ?? null, zoneName: id ? deliveryZoneNames[id] : null,
      mode: id ? (row?.mode ?? 'CLOSED') : null,
      chargePaise: fixed?.chargePaise ?? null, minDays: fixed?.minDays ?? null, maxDays: fixed?.maxDays ?? null,
      slots: id ? (quote ? 'quote' : id === 'local' ? 'timed' : 'dispatch') : null,
      earliestDate: row ? nextDeliveryDate(now(), preparationDays) : null, ...(!row && { reason: id ? 'ZONE_CLOSED' : 'NO_ZONE' }) } })
  })
  router.get('/delivery/slots', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    const { pincode, date } = req.query
    if (!validQuery(req, ['pincode', 'date']) || typeof pincode !== 'string' || !pincodePattern.test(pincode)) {
      return error(res, 400, 'INVALID_PINCODE', 'Use a six-digit pincode.')
    }
    if (typeof date !== 'string' || calendarDate(date) === undefined) {
      return error(res, 400, 'INVALID_DATE', 'Use a valid delivery date in YYYY-MM-DD format.')
    }
    const { row, quote } = await openZone(pincode)
    const instant = now()
    res.json({ data: quote ? quoteSlots(date, instant) : row ? zoneSlots(row, date, instant)
      : { ...slotOptions(date, preparationDays, instant), slots: [] } })
  })
  return router
}

// Legacy SQLite test checkout only, with its fixture zones.
function testDeliverySelection(pincode: string, date: string, slotId: string, instant: number) {
  if (!pincodePattern.test(pincode)) return
  const zone = testZone(pincode)
  const slot = slotOptions(date, zone.leadDays, instant).slots.find(candidate => candidate.id === slotId)
  if (slot) return { chargePaise: zone.chargePaise, slot }
}

// Legacy SQLite test checkout only (razorpayTest.ts); the real checkout uses deliveryLookupRoutes and POST /orders.
export function deliveryRoutes(
  catalog: ReturnType<typeof catalogDatabase>,
  error: (res: Response, status: number, code: string, message: string) => void,
  validQuery: (req: Request, allowed: string[]) => boolean,
  beginPayment?: (token: string, quote: { totalPaise: number }, res: Response) => Promise<unknown>,
  now = Date.now,
) {
  const router = Router()
  router.get('/pincodes/:pincode', (req, res) => {
    res.set('Cache-Control', 'no-store')
    const { pincode } = req.params
    if (!validQuery(req, []) || !pincodePattern.test(pincode)) {
      return error(res, 400, 'INVALID_PINCODE', 'Use a six-digit pincode.')
    }
    const zone = testZone(pincode)
    res.json({ data: { pincode, serviceable: true, ...zone, earliestDate: nextDeliveryDate(now(), zone.leadDays) } })
  })
  router.get('/delivery/slots', (req, res) => {
    res.set('Cache-Control', 'no-store')
    const { pincode, date } = req.query
    if (!validQuery(req, ['pincode', 'date']) || typeof pincode !== 'string' || !pincodePattern.test(pincode)) {
      return error(res, 400, 'INVALID_PINCODE', 'Use a six-digit pincode.')
    }
    const requestedDate = typeof date === 'string' ? calendarDate(date) : undefined
    if (typeof date !== 'string' || requestedDate === undefined) {
      return error(res, 400, 'INVALID_DATE', 'Use a valid delivery date in YYYY-MM-DD format.')
    }
    const zone = testZone(pincode)
    res.json({ data: slotOptions(date, zone.leadDays, now()) })
  })
  if (!beginPayment) return router
  router.post(['/checkout/preview', '/payments/attempts'], json({ limit: '8kb', inflate: false }), async (req, res) => {
    res.set('Cache-Control', 'no-store')
    if (!req.is('application/json')) return error(res, 415, 'INVALID_INPUT', 'Send a JSON checkout preview.')
    const paymentAttempt = req.path === '/payments/attempts'
    const fields = ['pincode', 'date', 'slotId', 'items', ...(paymentAttempt ? ['customer'] : [])]
    if (!validQuery(req, []) || !req.body || Object.keys(req.body).some(field => !fields.includes(field))) {
      return error(res, 400, 'INVALID_INPUT', 'Provide pincode, date, slotId and items.')
    }
    const { pincode, date, slotId, items } = req.body as Record<string, unknown>
    const customer = orderContactInput.optional().safeParse(paymentAttempt ? req.body.customer : undefined)
    if (!customer.success) return error(res, 400, 'INVALID_INPUT', 'Check the order contact and delivery details.')
    if (typeof pincode !== 'string' || !pincodePattern.test(pincode) || typeof date !== 'string' ||
      calendarDate(date) === undefined || typeof slotId !== 'string' ||
      !Array.isArray(items) || items.length < 1 || items.length > 30) {
      return error(res, 400, 'INVALID_INPUT', 'Provide a valid delivery date, slot and 1–30 items.')
    }
    const delivery = testDeliverySelection(pincode, date, slotId, now())
    if (!delivery) return error(res, 409, 'SLOT_UNAVAILABLE', 'Choose an available delivery date and slot.')
    const variants = new Map<string, { sku: string; name: string; weight: string; pricePaise: number }>(catalog.list()
      .filter(product => product.inStock)
      .flatMap(product => product.variants.map(variant => [variant.sku, { ...variant, name: product.name }] as const)))
    if (items.some(item => typeof item?.sku === 'string' && item.sku.startsWith('OFFER-'))) {
      for (const offer of await catalog.specialOffers().list()) {
        if (!offer.offerPricePaise) continue
        const sku = 'OFFER-' + offer.id
        variants.set(sku, { sku, name: offer.title, weight: 'Offer', pricePaise: offer.offerPricePaise })
      }
    }
    const seen = new Set<string>()
    const lines: { sku: string; name: string; weight: string; quantity: number; unitPricePaise: number; totalPaise: number }[] = []
    for (const item of items) {
      if (!item || typeof item !== 'object' || Object.keys(item).length !== 2 || typeof item.sku !== 'string' ||
        !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 100 || seen.has(item.sku)) {
        return error(res, 400, 'INVALID_ITEM', 'Use unique SKUs and quantities between 1 and 100.')
      }
      const variant = variants.get(item.sku)
      if (!variant || item.quantity > stockPerSku) return error(res, 409, 'STOCK_UNAVAILABLE', 'One or more quantities are unavailable.')
      seen.add(item.sku)
      lines.push({ sku: item.sku, name: variant.name, weight: variant.weight, quantity: item.quantity, unitPricePaise: variant.pricePaise, totalPaise: variant.pricePaise * item.quantity })
    }
    const subtotalPaise = lines.reduce((sum, line) => sum + line.totalPaise, 0)
    const quote = { mode: 'test', currency: 'INR', lines, slot: delivery.slot, subtotalPaise,
      deliveryPaise: delivery.chargePaise, totalPaise: subtotalPaise + delivery.chargePaise }
    if (paymentAttempt) {
      const paymentQuote = { ...quote, customerUid: res.locals.customerUid, pincode, ...(customer.data && { customer: customer.data }) }
      await beginPayment(req.get('Idempotency-Key') ?? '', paymentQuote, res)
      return
    }
    res.json({ data: quote })
  })
  const bodyError: ErrorRequestHandler = (err, _req, res, next) => {
    if ([400, 413, 415].includes(err.status)) error(res, err.status, 'INVALID_INPUT', 'Invalid checkout preview request body.')
    else next(err)
  }
  router.use(bodyError)
  return router
}
