import { isDeepStrictEqual } from 'node:util'
import { Router, json, type ErrorRequestHandler, type Request, type RequestHandler } from 'express'
import { z } from 'zod'
import { reportingDays } from '../adminReporting.js'
import { sendMedia } from '../mediaResponse.js'
import { enquiryInput, inquiryStatus } from '../inquiries.js'
import { parseSpecialOffer, type SpecialOfferInput, type SpecialOfferStore } from '../specialOffers.js'
import { Prisma, type PrismaClient } from '../generated/prisma/client.js'
import { adminCatalog, adminFailure, identifier, managementJson, noStore, recheckAdmin, recordAction, strongId } from './adminCatalog.js'
import { ownerOnly, superAdminRoutes, type GoogleDirectory } from './superAdminManagement.js'
import { AdminMediaError, adminMedia } from './adminMedia.js'
import { announcementAdminRoutes, announcementStore } from './announcements.js'
import { orderAlertRoutes } from './orderAlert.js'
import { couponAdminRoutes, orderCoupon, orderShares } from './couponStore.js'
import { deliveryCodeRoutes, MAX_TRIES } from './deliveryCode.js'
import { deliveryZoneAdminRoutes, deliveryZoneStore } from './deliveryZoneStore.js'
import { deliveryZoneNames, type DeliveryZoneId } from '../deliveryZones.js'
import { chargeSelect, endedCharge } from '../deliveryQuotes.js'
import { mailLinkChannel, type CustomerMailConfig } from './customerEmail.js'
import { mailChannels, orderMails } from './orderMails.js'
import { ADMIN_MESSAGES, courierChannel, HAND_SEND, payButtonSuffix, rupees, SEND_WINDOW_HOURS, UPDATE_OPT_IN_LABELS, unqueuedWhatsApp, type AdminMessage } from './whatsapp.js'
import { adminStageFields, courierBackPaise, courierRefundDue, missingRefund, orderMoney, ownRefunds, stageWhere } from './orderStage.js'
import { ORDER_MAILS } from '../../shared/orderMails.js'
import { orderStages } from '../../shared/orderStages.js'
import type { OrderShare } from '../../shared/codeGift.js'

const day = z.iso.date()
const adminEnquiryInput = enquiryInput.omit({ location: true })
const archiveFilter = z.enum(['0', '1']).optional()
const paymentState = z.enum(['UNPAID', 'PAID', 'PAYMENT_REVIEW'])
const orderData = {
  lines: { orderBy: { variantId: 'asc' } },
  offerLines: { orderBy: { offerId: 'asc' } },
  payment: { select: { providerOrderId: true, providerPaymentId: true, state: true, reportedAt: true, failedAt: true, failureCode: true, reviewReason: true } },
  customer: { select: { firebaseUid: true, name: true, email: true, phone: true } },
  quotes: { where: { state: 'ACTIVE' }, take: 1 },
  notifications: { select: { channel: true, state: true, lastError: true, sentAt: true } },
  deliveryCode: { select: { sentAt: true, expiresAt: true, wrongTries: true } },
  captures: chargeSelect,
  refunds: ownRefunds,
} satisfies Prisma.CommerceOrderInclude
const addressInput = z.object({
  recipient: z.string().optional(), contact: z.string().optional(), email: z.string().optional(),
  street: z.string().optional(), city: z.string().optional(), state: z.string().optional(),
  pincode: z.string().optional(), country: z.string().optional(), giftMessage: z.string().optional(),
  receiverContact: z.string().optional(), whatsappChecked: z.boolean().optional(),
})

// The admin report's sales (owner, 22 Dec), summed in SQL. An order counts when it is paid, not archived and not cancelled,
// on its IST order date. Its money is the order total plus a courier charge paid later and not refunded, less every refund that has not
// failed; an order refunded in full counts nowhere. Only sums, product names and city names leave the database.
const sold = (from: Date, to: Date) => Prisma.sql`
  SELECT o."id", o."createdAt", o."deliveryAddress",
    o."deliveryPaise" + CASE WHEN o."deliveryChargeStatus" = 'PAID' AND o."deliveryRefundedAt" IS NULL THEN COALESCE(o."deliveryChargePaise", 0) ELSE 0 END AS "delivery",
    o."totalPaise" + CASE WHEN o."deliveryChargeStatus" = 'PAID' AND o."deliveryRefundedAt" IS NULL THEN COALESCE(o."deliveryChargePaise", 0) ELSE 0 END
      - COALESCE((SELECT sum(r."amountPaise") FROM "CommerceRefund" r WHERE r."orderId" = o."id" AND r."state" <> 'FAILED'), 0) AS "paise",
    o."dispatchedAt", o."deliveryChargeStatus", o."deliveryPaise"
  FROM "CommerceOrder" o
  WHERE o."paymentState" = 'PAID' AND o."adminArchivedAt" IS NULL AND o."cancelledAt" IS NULL
    AND o."createdAt" >= ${from} AND o."createdAt" < ${to}`
const counted = (from: Date, to: Date) => Prisma.sql`WITH "sold" AS (SELECT * FROM (${sold(from, to)}) s WHERE s."paise" > 0)`
type Totals = { revenuePaise: number, deliveryPaise: number, orderCount: number }
async function salesReport(db: PrismaClient, from: Date, to: Date, previousFrom: Date, rank: 'units' | 'revenue') {
  const totals = (start: Date, end: Date) => db.$queryRaw<Totals[]>`${counted(start, end)}
    SELECT COALESCE(sum("paise"), 0)::float8 AS "revenuePaise", COALESCE(sum("delivery"), 0)::float8 AS "deliveryPaise",
      count(*)::int AS "orderCount" FROM "sold"`
  const [[now], [before], [cancelled], trend, products, cities, [waiting]] = await Promise.all([
    totals(from, to), totals(previousFrom, from),
    // What the shop kept from the paid orders of this period that it cancelled: no sale, but still money (orderMoney's rule).
    db.$queryRaw<{ keptPaise: number }[]>`
      SELECT COALESCE(sum(o."totalPaise" - GREATEST(COALESCE(o."cancelRefundPaise", 0), COALESCE((SELECT sum(r."amountPaise")
        FROM "CommerceRefund" r WHERE r."orderId" = o."id" AND r."providerPaymentId" IS NULL AND r."state" <> 'FAILED'), 0))), 0)::float8 AS "keptPaise"
      FROM "CommerceOrder" o WHERE o."paymentState" = 'PAID' AND o."adminArchivedAt" IS NULL AND o."cancelledAt" IS NOT NULL
        AND o."createdAt" >= ${from} AND o."createdAt" < ${to}`,
    db.$queryRaw<{ day: string, paise: number, orders: number }[]>`${counted(from, to)}
      SELECT to_char("createdAt" AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS "day", sum("paise")::float8 AS "paise", count(*)::int AS "orders"
      FROM "sold" GROUP BY 1 ORDER BY 1`,
    // Sweets by product (the SKU's first two parts), offer boxes under the offer's name, line totals before any coupon.
    db.$queryRaw<{ id: string, label: string, count: number, paise: number }[]>`${counted(from, to)}
      SELECT "id", "label", "count", "paise" FROM (
        SELECT split_part(l."sku", '-', 1) || '-' || split_part(l."sku", '-', 2) AS "id", min(l."productName") AS "label",
          sum(l."quantity")::float8 AS "count", sum(l."lineTotalPaise")::float8 AS "paise"
        FROM "CommerceOrderLine" l JOIN "sold" s ON s."id" = l."orderId" GROUP BY 1
        UNION ALL
        SELECT 'OFFER-' || l."offerId", min(l."title"), sum(l."quantity")::float8, sum(l."lineTotalPaise")::float8
        FROM "CommerceOrderOfferLine" l JOIN "sold" s ON s."id" = l."orderId" GROUP BY l."offerId"
      ) p ORDER BY CASE WHEN ${rank}::text = 'revenue' THEN "paise" ELSE "count" END DESC, "label", "id" LIMIT 10`,
    db.$queryRaw<{ label: string, count: number }[]>`${counted(from, to)}
      SELECT "label", count(*)::int AS "count" FROM (SELECT concat_ws(', ', NULLIF(btrim("deliveryAddress"->>'city'), ''),
        NULLIF(btrim("deliveryAddress"->>'state'), '')) AS "label" FROM "sold") c
      WHERE "label" <> '' GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 10`,
    // Waiting now, whatever the period: paid orders not sent yet, and those whose courier charge is not asked yet.
    db.$queryRaw<{ toDispatch: number, deliveryCharge: number }[]>`${counted(new Date(0), new Date(8.64e15))}
      SELECT count(*) FILTER (WHERE "dispatchedAt" IS NULL)::int AS "toDispatch",
        count(*) FILTER (WHERE "dispatchedAt" IS NULL AND "deliveryChargeStatus" = 'NONE' AND "deliveryPaise" = 0)::int AS "deliveryCharge" FROM "sold"`,
  ])
  return {
    sales: { ...now, ...cancelled, averagePaise: now.orderCount ? Math.round(now.revenuePaise / now.orderCount) : 0, trend, products, cities },
    previous: { revenuePaise: before.revenuePaise, orderCount: before.orderCount },
    waiting,
  }
}

const addDays = (date: Date, days: number) => new Date(date.getTime() + days * 86_400_000).toISOString().slice(0, 10)

type OrderRow = Prisma.CommerceOrderGetPayload<{ include: typeof orderData }>
const automaticRow = (row: OrderRow) => row.notifications.find(notification => notification.channel === 'WHATSAPP')
const messageStatus = (state?: string) => state === undefined ? undefined : state === 'SENT' ? 'sent' as const
  : state === 'FAILED' ? 'failed' as const : 'queued' as const
// The admin's WhatsApp messages (owner, 21 Dec): which may go now, and each one's state. The route and the JSON share it.
function whatsAppMessages(row: OrderRow, enabled: boolean) {
  const rows = new Map(row.notifications.map(notification => [notification.channel, notification.state]))
  const automatic = rows.get('WHATSAPP')
  const back = orderMoney(row)?.refundPaise ?? 0
  const over = Boolean(row.cancelledAt) || back >= row.totalPaise
  const status: Partial<Record<AdminMessage | 'order_on_its_way', 'queued' | 'sent' | 'failed'>> = {
    // No row yet on a paid, opted-in order: the automatic confirmation may still come (or gave up), as the old field shows.
    order_confirmed: messageStatus(automatic ?? (row.paymentState === 'PAID' && row.whatsappOptInAt ? unqueuedWhatsApp(row).state : undefined)),
    order_cancelled: messageStatus(rows.get('WA_CANCELLED')),
    delivery_charge: messageStatus(row.deliveryLinkId ? rows.get(courierChannel(row.deliveryLinkId)) : undefined),
    // Automatic with "Mark as sent"; the admin can't send it from here.
    order_on_its_way: messageStatus(rows.get('WA_DISPATCH')),
  }
  const consent = (message: AdminMessage) => Boolean(row.whatsappOptInAt)
    && (message === 'order_confirmed' || UPDATE_OPT_IN_LABELS.has(row.whatsappOptInLabel ?? ''))
  const fits: Record<AdminMessage, boolean> = {
    // The confirmation keeps the sender's rule: only within 24 h of payment (SEND_WINDOW_HOURS).
    order_confirmed: row.paymentState === 'PAID' && !row.cancelledAt && Boolean(row.paidAt) && row.paidAt!.getTime() > Date.now() - SEND_WINDOW_HOURS * 3_600_000,
    // Its text names the money sent back, so it needs some.
    order_cancelled: row.paymentState === 'PAID' && over && back + courierBackPaise(row, back) > 0,
    delivery_charge: row.deliveryChargeStatus === 'SENT' && Boolean(row.deliveryLinkId && payButtonSuffix(row.deliveryLinkUrl)) && !over,
  }
  const done = (message: AdminMessage) => status[message] === 'queued' || status[message] === 'sent'
  const allowed = Object.fromEntries(ADMIN_MESSAGES.map(message =>
    [message, enabled && consent(message) && fits[message] && !done(message)])) as Record<AdminMessage, boolean>
  for (const message of ADMIN_MESSAGES) if (status[message] === undefined) delete status[message]
  return { public: { enabled, optedIn: Boolean(row.whatsappOptInAt), allowed, status }, consent, fits, done }
}

// The customer's own emails (docs/api-contracts.md): only those with a row; the courier one is for the link that is open now.
// Left out when this order can't get any: email off, no stored address, or erased.
function customerEmails(row: OrderRow, enabled: boolean) {
  if (!enabled || !row.customer?.email || (row.deliveryAddress as { erased?: unknown } | null)?.erased === true) return undefined
  const rows = new Map(row.notifications.map(notification => [notification.channel, notification.state]))
  const channels = { order_confirmed: 'MAIL_CONFIRMED', order_cancelled: 'MAIL_CANCELLED',
    delivery_charge: row.deliveryLinkId ? mailLinkChannel(row.deliveryLinkId) : '', order_on_its_way: 'MAIL_DISPATCH' }
  return Object.fromEntries(Object.entries(channels).flatMap(([mail, channel]) => rows.has(channel) ? [[mail, messageStatus(rows.get(channel))]] : []))
}

// The last refund of each courier charge, from the audit log: its ID at Razorpay (null for one made by hand there), and whether it
// failed after Razorpay had taken it.
async function courierRefunds(db: PrismaClient, rows: OrderRow[]) {
  const reference = { in: rows.filter(row => row.deliveryChargeStatus === 'PAID').map(row => row.id) }
  const events = reference.in.length ? await db.adminAuditEvent.findMany({ where: { reference, action: { in: ['Courier charge refunded', 'Courier refund came back'] } },
    orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }], select: { reference: true, action: true, detail: true } }) : []
  return new Map(events.map(({ reference, action, detail }) => [reference, { failed: action === 'Courier refund came back',
    id: detail?.match(/rfnd_\w+$/)?.[0] ?? null }]))
}

// What the email checks need from outside the order: when its open courier link was made (only in the audit log), and whether the
// customer paid another order after this one's payment failed.
async function mailFacts(db: Prisma.TransactionClient, rows: OrderRow[]) {
  const reference = { in: rows.filter(row => row.deliveryChargeStatus === 'SENT').map(row => row.id) }
  const events = reference.in.length ? await db.adminAuditEvent.findMany({ where: { action: 'Delivery charge sent', reference },
    orderBy: { occurredAt: 'asc' }, select: { reference: true, occurredAt: true } }) : []
  const made = new Map(events.map(event => [event.reference, event.occurredAt]))
  const failed = rows.filter(row => row.paymentState === 'UNPAID' && row.payment?.failedAt)
  const paid = failed.length ? await db.commerceOrder.findMany({ where: { OR: failed.map(row => ({ customerId: row.customerId, paidAt: { gt: row.payment!.failedAt! } })) },
    select: { customerId: true, paidAt: true } }) : []
  return new Map(rows.map(row => [row.id, { linkMadeAt: made.get(row.id),
    paidAnother: paid.some(other => other.customerId === row.customerId && row.payment?.failedAt && other.paidAt! > row.payment.failedAt) }]))
}

function asOrder(row: OrderRow, at: number, whatsappEnabled: boolean, shares: Map<string, OrderShare>, emailsEnabled: boolean,
  courier: Awaited<ReturnType<typeof courierRefunds>>, facts: Awaited<ReturnType<typeof mailFacts>>) {
  const date = row.dispatchDate.toISOString().slice(0, 10)
  const [start, end] = row.deliverySlot === 'morning' ? ['09:00', '12:00']
    : row.deliverySlot === 'afternoon' ? ['14:00', '18:00'] : ['', '']
  const address = addressInput.safeParse(row.deliveryAddress).data ?? {}
  const money = orderMoney(row)
  const stage = adminStageFields(row, at)
  return {
    reference: row.id, ...stage, cancel: stage.cancel && { ...stage.cancel, refundPaise: money?.refundPaise ?? null, keptPaise: money?.keptPaise ?? null,
      missingPaise: money && missingRefund(row) },
    refunds: row.refunds, amountPaise: row.totalPaise, discountPaise: row.discountPaise, coupon: orderCoupon(row), couponShare: shares.get(row.id) ?? null, createdAt: row.createdAt,
    providerOrderId: row.payment?.providerOrderId, providerPaymentId: row.payment?.providerPaymentId,
    adminNote: row.adminNote, paymentState: row.paymentState, gatewayState: row.payment?.state ?? null,
    // The courier charge after payment: what the buyer pays (fee included), its link for WhatsApp, and whether it is paid.
    deliveryChargePaise: row.deliveryChargePaise, deliveryChargeStatus: row.deliveryChargeStatus, deliveryLinkUrl: row.deliveryLinkUrl,
    deliveryPaidAt: row.deliveryPaidAt,
    courierRefundDue: courierRefundDue(row), courierRefundedAt: row.deliveryRefundedAt,
    courierRefundId: row.deliveryRefundedAt && (courier.get(row.id)?.id ?? null), courierRefundFailed: !row.deliveryRefundedAt && (courier.get(row.id)?.failed ?? false),
    // R16: null on FIXED orders; dispatch is set once by "Mark as sent" (docs/delivery-quotes-spec.md §6, §10).
    quoteState: row.quoteState, endedCharge: endedCharge(row.paymentState, row.captures), dispatch: row.dispatchedAt ? { at: row.dispatchedAt, courier: row.courierName, tracking: row.trackingNumber } : null,
    // The code that the customer can tell now (deliveryCode.ts): only its times.
    deliveryCode: row.deliveryCode && row.deliveryCode.wrongTries < MAX_TRIES && row.deliveryCode.expiresAt.getTime() > at ? { sentAt: row.deliveryCode.sentAt, expiresAt: row.deliveryCode.expiresAt } : null,
    // null means only "not opted in". Opted in with no row reads QUEUED (Waiting) only while a message can still come.
    // Never the phone number or provider text.
    whatsapp: !row.whatsappOptInAt ? null : automaticRow(row)
      ? { state: automaticRow(row)!.state, lastError: automaticRow(row)!.lastError } : unqueuedWhatsApp(row),
    whatsappMessages: whatsAppMessages(row, whatsappEnabled).public,
    emails: customerEmails(row, emailsEnabled),
    mails: emailsEnabled ? orderMails(row, facts.get(row.id)) : [],
    paymentFailed: row.paymentState === 'UNPAID' && row.payment?.failedAt ? { at: row.payment.failedAt, reason: row.payment.failureCode ?? 'other' } : null,
    orderStatus: row.paymentState === 'PAID' ? 'Paid' : row.paymentState === 'PAYMENT_REVIEW' ? 'Payment review'
      : row.expiresAt.getTime() <= at ? 'Expired' : 'Awaiting payment',
    quote: { pincode: address.pincode ?? '', slot: { startsAt: start ? date + 'T' + start : date, endsAt: end ? date + 'T' + end : date },
      subtotalPaise: row.subtotalPaise, deliveryPaise: row.deliveryPaise,
      // The zone and expected window snapshotted at order time; null before zones existed and, for the window, on local orders.
      deliveryZone: row.deliveryZone, deliveryZoneName: row.deliveryZone ? deliveryZoneNames[row.deliveryZone as DeliveryZoneId] ?? row.deliveryZone : null,
      expectedFrom: row.deliveryMinDays === null ? null : addDays(row.dispatchDate, row.deliveryMinDays),
      expectedTo: row.deliveryMaxDays === null ? null : addDays(row.dispatchDate, row.deliveryMaxDays),
      lines: row.lines.map(line => ({ sku: line.sku, name: line.productName, weight: line.weightGrams === 1000 ? '1kg' : line.weightGrams + 'g',
        quantity: line.quantity, totalPaise: line.lineTotalPaise })).concat(row.offerLines.map(line => ({ sku: 'OFFER-' + line.offerId,
        name: line.title, weight: 'Offer box', quantity: line.quantity, totalPaise: line.lineTotalPaise }))),
      customer: { ...address, recipient: address.recipient ?? row.customer.name,
        contact: address.contact ?? row.customer.phone, email: address.email ?? row.customer.email } },
  }
}

type WorkspaceStatus = {
  catalogSource: 'bundled' | 'postgres'
  checkoutMode: 'disabled' | 'razorpay_test' | 'razorpay_live' | 'closing'
}

export function postgresAdminRoutes(db: PrismaClient, offers: SpecialOfferStore, adminOnly: RequestHandler, media = adminMedia(),
  directory?: GoogleDirectory, status: WorkspaceStatus = { catalogSource: 'bundled', checkoutMode: 'disabled' },
  erasures?: Router, now = Date.now, whatsappEnabled = false,
  // Given only while WhatsApp is on.
  whatsappCodes?: () => Promise<{ today: number, limit: number } | undefined>,
  emailsEnabled = false,
  // Given only while payments are on: asks Razorpay about these courier links; true when one became paid.
  askCharges?: (linkIds: string[]) => Promise<boolean>,
  stillFailed?: (orderId: string) => Promise<'failed' | 'later' | 'no'>,
  // For the two messages to a code's person and the delivery code.
  customerMail?: CustomerMailConfig, request: typeof fetch = fetch,
) {
  const router = Router()
  // The page's own timed read (X-SKS-Quiet) asks about the open courier links it is about to show, so a payment shows at once.
  async function freshOrders(req: Request, read: () => Promise<OrderRow[]>) {
    const rows = await read()
    if (!askCharges || req.get('X-SKS-Quiet') !== '1') return rows
    // The 21st row only says that there is another page.
    const open = rows.slice(0, 20).flatMap(row => row.deliveryChargeStatus === 'SENT' && row.deliveryLinkId && !row.cancelledAt ? [row.deliveryLinkId] : [])
    return await askCharges(open) ? read() : rows
  }
  router.use(noStore, adminOnly)
  router.get('/workspace', (_req, res) => res.json({ data: { source: 'postgres', ...(directory && { administratorManagement: true }), ...status } }))
  router.use(adminCatalog(db, media, adminOnly))
  if (directory) router.use(superAdminRoutes(db, directory))
  // What the database holds, for the owner (22 Dec): table names, exact row counts and sizes only, never row contents.
  // Fixed SQL in a read-only transaction with a short statement limit.
  router.get('/database', ownerOnly(db, 'Only the store owner can see the database summary.'), async (_req, res) => {
    try {
      const data = await db.$transaction(async tx => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`
        await tx.$executeRaw`SET LOCAL statement_timeout = 4000`
        const [[about], tables, [migrations]] = [
          await tx.$queryRaw<{ version: string, sizeBytes: number }[]>`SELECT substring(current_setting('server_version') from '^[0-9]+(?:[.][0-9]+)?') AS "version",
            pg_database_size(current_database())::float8 AS "sizeBytes"`,
          // Each count runs through format(%I) on names read from the catalog, so nothing outside the query shapes it.
          await tx.$queryRaw<{ name: string, rows: number, sizeBytes: number }[]>`SELECT c.relname AS "name",
              ((xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I.%I', n.nspname, c.relname), false, true, '')))[1])::text::float8 AS "rows",
              pg_total_relation_size(c.oid)::float8 AS "sizeBytes"
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname COLLATE "C"`,
          await tx.$queryRaw<{ applied: number, unfinished: number, newestAt: Date | null }[]>`SELECT
              count(*) FILTER (WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL)::int AS "applied",
              count(*) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL)::int AS "unfinished",
              max(finished_at) AS "newestAt" FROM public._prisma_migrations`,
        ]
        return { ...about, tables, migrations }
      }, { timeout: 6000 })
      res.json({ data })
    } catch (error) {
      console.error(JSON.stringify({ event: 'admin_database_summary_failed', requestId: res.locals.requestId,
        code: (error as { code?: string })?.code ?? 'unknown' }))
      adminFailure(res, 503, 'DATABASE_SUMMARY_UNAVAILABLE', 'The database summary is unavailable right now. Try again shortly.')
    }
  })
  router.use(announcementAdminRoutes(announcementStore(db), adminOnly))
  router.use(orderAlertRoutes(db, adminOnly, whatsappEnabled))
  router.use(deliveryZoneAdminRoutes(deliveryZoneStore(db), adminOnly))
  router.use(couponAdminRoutes(db, adminOnly, now, customerMail, request))
  router.use(deliveryCodeRoutes(db, adminOnly, now, customerMail, request))
  if (erasures) router.use(erasures)

  router.get('/offers', async (_req, res) => res.json({ data: await offers.list(true) }))
  router.get('/offer-media/:id', async (req, res) => {
    const file = await offers.media(req.params.id, true)
    if (!file) return adminFailure(res, 404, 'NOT_FOUND', 'Offer media unavailable.')
    return sendMedia(req, res, file, 'private, no-store')
  })
  async function prepareOffer(fields: SpecialOfferInput, previous?: { imageUrl: string | null; videoUrl: string | null }) {
    if (!fields.published) return
    async function upload(file: SpecialOfferInput['imageData'], path: string | null | undefined) {
      if (file === null) return null
      const id = /\/([a-f0-9]{64})$/.exec(path ?? '')?.[1]
      if (!file && (!id || await offers.publishedCloudUrl?.(id))) return
      const stored = !file && id ? await offers.media(id, true) : undefined
      const next = file ?? (stored && { ...stored, bytes: Buffer.from(stored.bytes) })
      return next && { ...next, cloudUrl: await media.save(next) }
    }
    fields.imageData = await upload(fields.imageData, previous?.imageUrl)
    fields.videoData = await upload(fields.videoData, previous?.videoUrl)
  }
  router.post('/offers', managementJson, async (req, res) => {
    const fields = await parseSpecialOffer(req.body)
    if (!fields || (fields.published && !fields.imageData)) return adminFailure(res, 400, 'INVALID_INPUT', 'Check the offer and cover image.')
    await prepareOffer(fields)
    if (fields.published && !await recheckAdmin(adminOnly, req, res)) return
    const offer = await offers.create(fields, res.locals.adminUid, { requestId: res.locals.requestId })
    res.status(201).json({ data: offer })
  })
  router.patch('/offers/:id', managementJson, async (req, res) => {
    const id = strongId.safeParse(req.params.id)
    const fields = await parseSpecialOffer(req.body)
    if (!id.success || !fields) return adminFailure(res, 400, 'INVALID_INPUT', 'Check the offer and cover image.')
    const previous = await offers.get(id.data)
    if (!previous) return adminFailure(res, 404, 'NOT_FOUND', 'Offer unavailable.')
    if (fields.published && (fields.imageData === null || (!fields.imageData && !previous.imageUrl))) {
      return adminFailure(res, 400, 'IMAGE_REQUIRED', 'A published offer needs a cover image.')
    }
    await prepareOffer(fields, previous)
    if (fields.published && !await recheckAdmin(adminOnly, req, res)) return
    const offer = await offers.update(id.data, fields, res.locals.adminUid, { requestId: res.locals.requestId })
    if (!offer) return adminFailure(res, 409, 'OFFER_CHANGED', 'Reload this offer before saving again.')
    res.json({ data: offer })
  })
  router.delete('/offers/:id', async (req, res) => {
    const id = strongId.safeParse(req.params.id)
    if (!id.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Use a valid offer ID.')
    if (!await offers.archive(id.data, res.locals.adminUid, { requestId: res.locals.requestId })) {
      return adminFailure(res, 404, 'NOT_FOUND', 'Offer unavailable.')
    }
    res.sendStatus(204)
  })

  router.get('/orders', async (req, res) => {
    const filters = z.strictObject({
      cursor: identifier.optional(), state: paymentState.optional(), stage: z.enum(orderStages).optional(),
      q: z.string().trim().max(100).optional(),
      from: day.optional(), to: day.optional(), archived: archiveFilter,
    }).safeParse(req.query)
    if (!filters.success || (filters.data.from && filters.data.to && filters.data.from > filters.data.to)) {
      return adminFailure(res, 400, 'INVALID_QUERY', 'Check order filters.')
    }
    const { cursor, state, stage, q, from, to, archived } = filters.data
    const codes = whatsappCodes?.()
    const text = q?.replace(/[\\%_]/g, '\\$&')
    const where: Prisma.CommerceOrderWhereInput = {
      adminArchivedAt: archived === '1' ? { not: null } : null, ...(state && { paymentState: state }),
      ...(from || to ? { createdAt: { gte: from ? new Date(from + 'T00:00:00+05:30') : undefined,
        lte: to ? new Date(to + 'T23:59:59.999+05:30') : undefined } } : {}),
      ...(q && text && { OR: [
        ...(identifier.safeParse(q).success ? [{ id: q }] : []),
        // The order number people see: the first 8 characters of the id.
        ...(/^[0-9a-f]{8}$/i.test(q) ? [{ id: { gte: q + '-0000-0000-0000-000000000000', lte: q + '-ffff-ffff-ffff-ffffffffffff' } }] : []),
        { payment: { providerOrderId: { contains: text } } }, { payment: { providerPaymentId: { contains: text } } },
        { customer: { OR: [{ email: { contains: text, mode: 'insensitive' } },
          { name: { contains: text, mode: 'insensitive' } }, { phone: { contains: text } }] } },
        { deliveryAddress: { path: ['recipient'], string_contains: text, mode: 'insensitive' } },
        { deliveryAddress: { path: ['pincode'], string_contains: text } },
        { deliveryAddress: { path: ['contact'], string_contains: text } },
        { deliveryAddress: { path: ['receiverContact'], string_contains: text } },
        { deliveryAddress: { path: ['email'], string_contains: text, mode: 'insensitive' } },
      ] }),
    }
    const anchor = cursor ? await db.commerceOrder.findFirst({ where: { ...where, id: cursor }, select: { id: true, createdAt: true } }) : null
    if (cursor && !anchor) return adminFailure(res, 404, 'NOT_FOUND', 'Order page unavailable. Refresh to continue.')
    const at = now()
    const rows = await freshOrders(req, () => db.commerceOrder.findMany({
      // The stage filter runs in the database before paging; the cursor row may have changed stage since, so it is
      // found without it.
      where: { AND: [where, ...(stage ? [stageWhere(stage, at)] : []), ...(anchor ? [{ OR: [{ createdAt: { lt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { lt: anchor.id } }] }] : [])] },
      include: orderData, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 21,
    }))
    const [shares, courier, facts] = await Promise.all([orderShares(db, rows), courierRefunds(db, rows), mailFacts(db, rows)])
    res.json({ data: rows.slice(0, 20).map(row => asOrder(row, at, whatsappEnabled, shares, emailsEnabled, courier, facts)), nextCursor: rows.length > 20 ? rows[19].id : null,
      whatsappCodes: await codes })
  })
  router.get('/orders/:id', async (req, res) => {
    const id = identifier.safeParse(req.params.id)
    if (!id.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Use a valid order ID.')
    const [order] = await freshOrders(req, () => db.commerceOrder.findMany({ where: { id: id.data, adminArchivedAt: null }, include: orderData }))
    if (!order) return adminFailure(res, 404, 'NOT_FOUND', 'Order unavailable.')
    res.json({ data: asOrder(order, now(), whatsappEnabled, await orderShares(db, [order]), emailsEnabled, await courierRefunds(db, [order]),
      await mailFacts(db, [order])) })
  })

  // An admin sends one of three WhatsApp templates (owner, 21 Dec). Only the message name comes from the client; the
  // sender builds every parameter from the stored order when it sends, through the outbox and its retries.
  router.post('/orders/:orderId/whatsapp', json({ limit: '1kb', inflate: false }), async (req, res) => {
    const id = identifier.safeParse(req.params.orderId)
    const input = z.strictObject({ message: z.enum(ADMIN_MESSAGES) }).safeParse(req.body)
    if (!input.success) return adminFailure(res, 422, 'INVALID_MESSAGE', 'Choose order_confirmed, order_cancelled or delivery_charge.')
    if (!id.success) return adminFailure(res, 404, 'NOT_FOUND', 'Order unavailable.')
    const message = input.data.message
    const outcome = await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "CommerceOrder" WHERE "id" = ${id.data}::uuid FOR UPDATE`
      const row = await tx.commerceOrder.findFirst({ where: { id: id.data, adminArchivedAt: null }, include: orderData })
      if (!row) return 'NOT_FOUND'
      if (!whatsappEnabled) return 'WHATSAPP_OFF'
      const state = whatsAppMessages(row, true)
      if (!state.consent(message)) return 'NO_WHATSAPP_OPT_IN'
      if (state.done(message)) return 'ALREADY_SENT'
      if (!state.fits[message]) return 'NOT_ALLOWED_NOW'
      const channel = message === 'order_confirmed' ? 'WHATSAPP' : message === 'order_cancelled' ? 'WA_CANCELLED' : courierChannel(row.deliveryLinkId!)
      // The automatic confirmation's own row, so it is never sent twice; a failed row is queued again from now.
      const queued = await tx.$executeRaw`INSERT INTO "CommerceNotification" ("id", "orderId", "channel", "state", "attempts", "nextAttemptAt", "createdAt")
        VALUES (gen_random_uuid(), ${id.data}::uuid, ${channel}, 'QUEUED', 0, now(), now())
        ON CONFLICT ("orderId", "channel") DO UPDATE SET "state" = 'QUEUED', "attempts" = 0, "nextAttemptAt" = now(),
          "leaseUntil" = NULL, "claimToken" = NULL, "lastError" = NULL, "providerMessageId" = NULL, "sentAt" = NULL
        WHERE "CommerceNotification"."state" = 'FAILED'`
      if (!queued) return 'ALREADY_SENT'
      await recordAction(tx, res, 'WhatsApp message queued', id.data, message)
      return 'QUEUED'
    })
    const errors = { NOT_FOUND: [404, 'Order unavailable.'], WHATSAPP_OFF: [409, 'WhatsApp messages are switched off.'],
      NO_WHATSAPP_OPT_IN: [409, 'The customer did not agree to this WhatsApp message.'],
      ALREADY_SENT: [409, 'This message is already queued or sent for this order.'],
      NOT_ALLOWED_NOW: [409, 'This message does not fit the order right now.'] } as const
    if (outcome !== 'QUEUED') return adminFailure(res, errors[outcome][0], outcome, errors[outcome][1])
    res.status(202).json({ status: 'queued' })
  })

  // Sends one email of the order once more, or for the first time (owner, 2 Jan 2027). Only its name comes from the browser; the sender
  // writes it from the stored order, and its 24 hours count from this click.
  router.post('/orders/:orderId/emails', json({ limit: '1kb', inflate: false }), async (req, res) => {
    const id = identifier.safeParse(req.params.orderId)
    const input = z.strictObject({ mail: z.enum(ORDER_MAILS) }).safeParse(req.body)
    if (!id.success || !input.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Choose one of the emails of this order.')
    if (!await recheckAdmin(adminOnly, req, res)) return
    const { mail } = input.data
    if (mail === 'payment_failed' && emailsEnabled) {
      // The sender asks Razorpay too. Asked here first, before anything is locked or counted, so no click queues an email that can't go.
      const order = await db.commerceOrder.findFirst({ where: { id: id.data, adminArchivedAt: null }, include: orderData })
      if (order && orderMails(order, (await mailFacts(db, [order])).get(order.id)).some(item => item.mail === mail && item.canSend)) {
        const answer = await stillFailed?.(order.id).catch(() => undefined)
        if (!answer) return adminFailure(res, 503, 'PAYMENT_UNCONFIRMED', 'Razorpay did not answer. Try again in a minute.')
        if (answer === 'later') return adminFailure(res, 409, 'NOT_ALLOWED_NOW', 'The customer just tried again. This email waits 15 minutes.')
        if (answer === 'no') return adminFailure(res, 409, 'NOT_ALLOWED_NOW', 'Razorpay still shows a payment for this order. Check it there first.')
      }
    }
    const outcome = await db.$transaction(async tx => {
      // NO KEY, as in "dispatch": the sender may be adding a row of this order right now. Then the rows, so their states hold still.
      await tx.$queryRaw`SELECT "id" FROM "CommerceOrder" WHERE "id" = ${id.data}::uuid FOR NO KEY UPDATE`
      await tx.$queryRaw`SELECT "id" FROM "CommerceNotification" WHERE "orderId" = ${id.data}::uuid AND "channel" LIKE 'M%' ORDER BY "id" FOR UPDATE`
      const order = await tx.commerceOrder.findFirst({ where: { id: id.data, adminArchivedAt: null }, include: orderData })
      if (!order) return 'NOT_FOUND'
      if (!emailsEnabled) return 'NO_EMAIL'
      const check = orderMails(order, (await mailFacts(tx, [order])).get(order.id)).find(item => item.mail === mail)
      if (!check?.canSend) return check?.reason === 'NO_EMAIL' ? 'NO_EMAIL' : check?.state === 'waiting' ? 'MESSAGE_WAITING' : 'NOT_ALLOWED_NOW'
      const row = { orderId: order.id, channel: mailChannels(order)[mail] }
      if (check.state === 'waiting') {
        // The same row and id, so Resend never sends it twice when an answer got lost.
        await tx.commerceNotification.update({ where: { orderId_channel: row }, data: { nextAttemptAt: new Date(), lastError: null } })
      } else {
        if (await tx.adminAuditEvent.count({ where: { reference: order.id, occurredAt: { gt: new Date(Date.now() - 86_400_000) },
          OR: [{ action: HAND_SEND, detail: mail }, ...(mail === 'order_on_its_way' ? [{ action: 'Order on the way sent again' }] : [])] } }) >= 3) return 'MAIL_LIMIT'
        // A new row, because its id is the Idempotency-Key: Resend would not send the old one twice.
        await tx.commerceNotification.deleteMany({ where: row })
        // None added: the sender queued its own this moment.
        if (!(await tx.commerceNotification.createMany({ data: [{ ...row, nextAttemptAt: new Date() }], skipDuplicates: true })).count) return 'MESSAGE_WAITING'
      }
      await recordAction(tx, res, HAND_SEND, order.id, mail)
      return 'QUEUED'
    }, { isolationLevel: 'ReadCommitted' })
    const errors = { NOT_FOUND: [404, 'Order unavailable.'], NOT_ALLOWED_NOW: [409, 'This email does not fit the order right now.'],
      MESSAGE_WAITING: [409, 'The email is just going out. Try again in a minute.'],
      NO_EMAIL: [409, 'No email can go to this customer: there is no email address, or emails are off.'],
      MAIL_LIMIT: [409, 'This email was sent 3 times today. Please call the customer.'] } as const
    if (outcome !== 'QUEUED') return adminFailure(res, errors[outcome][0], outcome, errors[outcome][1])
    res.status(202).json({ status: 'queued' })
  })

  router.patch('/orders/:id', json({ limit: '4kb', inflate: false }), async (req, res) => {
    const id = identifier.safeParse(req.params.id)
    const input = z.strictObject({ note: z.string().trim().max(500) }).safeParse(req.body)
    if (!id.success || !input.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Use an order note of up to 500 characters.')
    const note = input.data.note || null
    const changed = await db.$transaction(async tx => {
      const result = await tx.commerceOrder.updateMany({ where: { id: id.data, adminArchivedAt: null }, data: { adminNote: note } })
      if (result.count) await recordAction(tx, res, 'Order note saved', id.data)
      return result.count
    })
    if (!changed) return adminFailure(res, 404, 'NOT_FOUND', 'Order unavailable.')
    res.json({ data: { adminNote: note } })
  })

  router.get('/inventory', async (req, res) => {
    const date = day.safeParse(req.query.date)
    const cursor = strongId.optional().safeParse(req.query.cursor)
    if (!date.success || !cursor.success || Object.keys(req.query).some(key => key !== 'date' && key !== 'cursor')) {
      return adminFailure(res, 400, 'INVALID_QUERY', 'Choose a dispatch date.')
    }
    const dispatchDate = new Date(date.data)
    const rows = await db.productVariant.findMany({
      where: { active: true, product: { active: true }, ...(cursor.data && { id: { gt: cursor.data } }) },
      orderBy: { id: 'asc' }, take: 51, include: {
        product: { select: { name: true } }, inventory: { where: { dispatchDate }, select: { stock: true } },
      },
    })
    const held = await db.commerceOrderLine.groupBy({ by: ['variantId'], _sum: { quantity: true },
      where: { variantId: { in: rows.map(row => row.id) }, order: { dispatchDate, heldUntil: { gt: new Date() }, paymentState: { not: 'PAID' } } },
    })
    const data = rows.slice(0, 50).map(row => ({ id: row.id, sku: row.sku, name: row.product.name,
      stock: row.inventory[0]?.stock ?? null, reserved: held.find(item => item.variantId === row.id)?._sum.quantity ?? 0 }))
    res.json({ data, nextCursor: rows.length > 50 ? String(rows[49].id) : null })
  })
  router.put('/inventory/:id', json({ limit: '1kb', inflate: false }), async (req, res) => {
    const id = strongId.safeParse(req.params.id)
    const body = z.strictObject({ date: day, stock: z.number().int().min(0).max(100_000) }).safeParse(req.body)
    if (!id.success || !body.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Enter a dispatch date and valid stock count.')
    const variantId = id.data
    const dispatchDate = new Date(body.data.date)
    const stock = body.data.stock
    const result = await db.$transaction(async tx => {
      if (!await tx.productVariant.findFirst({ where: { id: variantId, active: true, product: { active: true } } })) return 'missing'
      await tx.$executeRaw`INSERT INTO "InventoryDay" ("variantId", "dispatchDate", stock)
        VALUES (${variantId}, ${dispatchDate}::date, 0) ON CONFLICT ("variantId", "dispatchDate") DO NOTHING`
      await tx.$queryRaw`SELECT stock FROM "InventoryDay" WHERE "variantId" = ${variantId}
        AND "dispatchDate" = ${dispatchDate}::date FOR UPDATE`
      const held = await tx.commerceOrderLine.aggregate({ _sum: { quantity: true },
        where: { variantId, order: { dispatchDate, paymentState: { not: 'PAID' }, heldUntil: { gt: new Date() } } } })
      if (stock < (held._sum.quantity ?? 0)) return 'reserved'
      await tx.inventoryDay.update({ where: { variantId_dispatchDate: { variantId, dispatchDate } }, data: { stock } })
      await recordAction(tx, res, 'Inventory edited', String(variantId), body.data.date + ' stock set to ' + stock)
      return 'updated'
    })
    if (result === 'missing') return adminFailure(res, 404, 'NOT_FOUND', 'Variant unavailable.')
    if (result === 'reserved') return adminFailure(res, 409, 'STOCK_RESERVED', 'The stock count is below active reservations.')
    res.json({ data: { stock } })
  })

  router.delete('/inventory/:id', async (req, res) => {
    const variant = strongId.safeParse(req.params.id)
    const query = z.strictObject({ date: day }).safeParse(req.query)
    if (!variant.success || !query.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Choose a variant and dispatch date.')
    const variantId = variant.data
    const dispatchDate = new Date(query.data.date)
    const result = await db.$transaction(async tx => {
      const locked = await tx.$queryRaw<unknown[]>`SELECT stock FROM "InventoryDay" WHERE "variantId" = ${variantId}
        AND "dispatchDate" = ${dispatchDate}::date FOR UPDATE`
      if (!locked.length) return 'missing'
      const held = await tx.commerceOrderLine.findFirst({ select: { orderId: true },
        where: { variantId, order: { dispatchDate, paymentState: { not: 'PAID' }, heldUntil: { gt: new Date() } } } })
      if (held) return 'reserved'
      await tx.inventoryDay.delete({ where: { variantId_dispatchDate: { variantId, dispatchDate } } })
      await recordAction(tx, res, 'Inventory removed', String(variantId), query.data.date)
      return 'removed'
    })
    if (result === 'missing') return adminFailure(res, 404, 'NOT_FOUND', 'Inventory unavailable.')
    if (result === 'reserved') return adminFailure(res, 409, 'STOCK_RESERVED', 'This stock has active reservations.')
    res.sendStatus(204)
  })

  router.get('/inquiries', async (req, res) => {
    const query = z.strictObject({ archived: archiveFilter, cursor: identifier.optional() }).safeParse(req.query)
    if (!query.success) return adminFailure(res, 400, 'INVALID_QUERY', 'Check the enquiry filters.')
    const { archived, cursor } = query.data
    const where: Prisma.CustomerEnquiryWhereInput = { archivedAt: archived === '1' ? { not: null } : null }
    const anchor = cursor ? await db.customerEnquiry.findFirst({ where: { ...where, id: cursor }, select: { id: true, createdAt: true } }) : null
    if (cursor && !anchor) return adminFailure(res, 404, 'NOT_FOUND', 'Enquiry page unavailable. Refresh to continue.')
    const data = await db.customerEnquiry.findMany({ omit: { customerId: true },
      where: { ...where, ...(anchor && { OR: [{ createdAt: { lt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { lt: anchor.id } }] }) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 101,
    })
    res.json({ data: data.slice(0, 100), nextCursor: data.length > 100 ? data[99].id : null })
  })
  router.post('/inquiries', json({ limit: '8kb', inflate: false }), async (req, res) => {
    const input = adminEnquiryInput.safeParse(req.body)
    const id = identifier.safeParse(req.get('Idempotency-Key'))
    if (!input.success || !id.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Check the contact details, topic and message.')
    const fields = { ...input.data, phone: input.data.phone ?? null }
    const result = await db.$transaction(async tx => {
      const created = await tx.customerEnquiry.createMany({ data: { id: id.data, ...fields, source: 'admin' }, skipDuplicates: true })
      if (created.count) await recordAction(tx, res, 'Enquiry created', id.data)
      const data = await tx.customerEnquiry.findUniqueOrThrow({ where: { id: id.data }, omit: { customerId: true } })
      const persisted = { name: data.name, email: data.email, phone: data.phone, subject: data.subject, message: data.message }
      return { created: created.count > 0, data,
        matches: !data.archivedAt && data.source === 'admin' && isDeepStrictEqual(persisted, fields) }
    })
    if (!result.matches) return adminFailure(res, 409, 'ENQUIRY_CHANGED', 'The enquiry changed. Open a new form to create another.')
    res.status(result.created ? 201 : 200).json({ data: result.data })
  })
  router.patch('/inquiries/:id', json({ limit: '8kb', inflate: false }), async (req, res) => {
    const id = identifier.safeParse(req.params.id)
    const input = z.union([z.strictObject({ status: inquiryStatus }), adminEnquiryInput]).safeParse(req.body)
    if (!id.success || !input.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Check the enquiry details or status.')
    const fields = input.data
    const statusEdit = 'status' in fields
    const data = await db.$transaction(async tx => {
      const open = { id: id.data, archivedAt: null }
      // Customer enquiries keep their original words (audit R3-2); only status changes apply to them.
      const where = statusEdit ? open : { ...open, source: 'admin' }
      const changed = await tx.customerEnquiry.updateMany({ where, data: statusEdit ? fields : { ...fields, phone: fields.phone ?? null } })
      if (!changed.count) return !statusEdit && await tx.customerEnquiry.count({ where: open }) ? 'READ_ONLY' as const : undefined
      await recordAction(tx, res, statusEdit ? 'Enquiry status saved' : 'Enquiry edited', id.data, statusEdit ? fields.status : undefined)
      return tx.customerEnquiry.findUniqueOrThrow({ where, omit: { customerId: true } })
    })
    if (data === 'READ_ONLY') return adminFailure(res, 409, 'ENQUIRY_READ_ONLY', "Customer enquiries can't be edited. Change the status instead.")
    if (!data) return adminFailure(res, 404, 'NOT_FOUND', 'Enquiry unavailable.')
    res.json({ data })
  })

  function archive(kind: 'orders' | 'inquiries'): RequestHandler {
    return async (req, res) => {
      const id = identifier.optional().safeParse(req.params.id)
      if (!id.success || (!id.data && req.get('X-Admin-Confirm') !== 'archive-all') || Object.keys(req.query).length) {
        return adminFailure(res, 400, 'INVALID_INPUT', 'Confirm the archive operation.')
      }
      const when = new Date()
      const result = await db.$transaction(async tx => {
        const changed = kind === 'orders'
          ? await tx.commerceOrder.updateMany({ where: { id: id.data, adminArchivedAt: null }, data: { adminArchivedAt: when } })
          : await tx.customerEnquiry.updateMany({ where: { id: id.data, archivedAt: null }, data: { archivedAt: when } })
        if (changed.count) await recordAction(tx, res, kind === 'orders' ? 'Order archived' : 'Enquiry archived', id.data, String(changed.count) + ' archived')
        return changed.count
      })
      res.json({ data: { archived: result } })
    }
  }
  router.delete('/orders', archive('orders'))
  router.delete('/orders/:id', archive('orders'))
  router.delete('/inquiries', archive('inquiries'))
  router.delete('/inquiries/:id', archive('inquiries'))

  function restore(kind: 'orders' | 'inquiries'): RequestHandler {
    return async (req, res) => {
      const id = identifier.safeParse(req.params.id)
      if (!id.success) return adminFailure(res, 400, 'INVALID_INPUT', 'Use a valid record ID.')
      const restored = await db.$transaction(async tx => {
        const changed = kind === 'orders'
          ? await tx.commerceOrder.updateMany({ where: { id: id.data, adminArchivedAt: { not: null } }, data: { adminArchivedAt: null } })
          : await tx.customerEnquiry.updateMany({ where: { id: id.data, archivedAt: { not: null } }, data: { archivedAt: null } })
        if (changed.count) await recordAction(tx, res, kind === 'orders' ? 'Order restored' : 'Enquiry restored', id.data)
        return changed.count > 0
      })
      if (!restored) return adminFailure(res, 404, 'NOT_FOUND', 'Archived record unavailable.')
      res.sendStatus(204)
    }
  }
  router.post('/orders/:id/restore', restore('orders'))
  router.post('/inquiries/:id/restore', restore('inquiries'))

  const days = z.enum(['7', '30', '90', '365']).optional()
  router.get('/audit', async (req, res) => {
    const input = z.strictObject({ days, action: z.string().max(80).optional(),
      offset: z.string().regex(/^\d{1,5}$/).default('0') }).safeParse(req.query)
    if (!input.success) return adminFailure(res, 400, 'INVALID_QUERY', 'Check the audit filters.')
    const offset = Number(input.data.offset)
    const events = await db.adminAuditEvent.findMany({
      where: { action: input.data.action || undefined, occurredAt: { gte: new Date(reportingDays(Number(input.data.days ?? 30)).start) } },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }], take: 51, skip: offset,
    })
    res.json({ data: { events: events.slice(0, 50), nextOffset: events.length > 50 && offset < 99950 ? offset + 50 : null } })
  })
  router.get('/analytics', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    const input = z.strictObject({ days, rank: z.enum(['units', 'revenue']).optional() }).safeParse(req.query)
    if (!input.success) return adminFailure(res, 400, 'INVALID_QUERY', 'Check the report filters.')
    const period = Number(input.data.days ?? 30)
    const at = now()
    const start = new Date(reportingDays(period, at).start)
    const [figures, activeProducts, archivedProducts, orderStatuses, openEnquiries, activeOffers, topics] = await Promise.all([
      salesReport(db, start, new Date(at), new Date(start.getTime() - period * 86_400_000), input.data.rank ?? 'units'),
      db.product.count({ where: { active: true } }), db.product.count({ where: { active: false } }),
      db.commerceOrder.groupBy({ by: ['paymentState'], where: { createdAt: { gte: start } }, _count: true }),
      db.customerEnquiry.count({ where: { archivedAt: null, status: { not: 'Resolved' } } }),
      db.specialOffer.count({ where: { archived: false, published: true } }),
      db.customerEnquiry.groupBy({ by: ['subject'], where: { createdAt: { gte: start } },
        _count: { subject: true }, orderBy: [{ _count: { subject: 'desc' } }, { subject: 'asc' }], take: 10 }),
    ])
    // The figures are real sums; only a live checkout makes them real sales, so the page labels the rest as test payments.
    res.json({ data: { ...figures, salesAreTest: status.checkoutMode !== 'razorpay_live', activeProducts, archivedProducts, openEnquiries, activeOffers,
      orderStatuses: orderStatuses.map(row => ({ label: row.paymentState, count: row._count })),
      inquiryTopics: topics.map(row => ({ label: row.subject, count: row._count.subject })) } })
  })

  const handleError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
    if (error instanceof AdminMediaError) {
      return error.kind === 'invalid' ? adminFailure(res, 400, 'INVALID_MEDIA', 'Use an approved image or a downloadable JPEG, PNG or WebP up to 2 MB.')
        : adminFailure(res, 503, 'MEDIA_UNAVAILABLE', 'Cloudinary upload could not be completed.')
    }
    const status = (error as { status?: number })?.status
    if (status === 400 || status === 413 || status === 415) return adminFailure(res, status, 'INVALID_BODY', 'Check the request body and size.')
    next(error)
  }
  router.use(handleError)
  return router
}
