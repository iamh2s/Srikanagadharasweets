import { createHash } from 'node:crypto'
import type { Prisma, PrismaClient } from '../generated/prisma/client.js'
import { deliverySlotLabel } from '../delivery.js'
import { storedSend } from '../deliveryQuotes.js'
import type { WhatsAppError } from '../../shared/whatsapp.js'
import { topics } from '../../shared/supportTopics.js'

// WhatsApp order confirmation (docs/whatsapp-order-messages-spec.md, revision 2): one Utility template per paid,
// opted-in order, sent through the Meta Cloud API. The payment code is untouched: the sender finds paid, opted-in orders
// from stored data. Off unless WHATSAPP_ORDER_MESSAGES=1 and every value is valid. Logs carry codes and counts only,
// never the phone number, the token or provider text.
export const GRAPH_API = 'https://graph.facebook.com/v23.0'
// The checkout label version the buyer saw when opting in; change it whenever the label text changes.
// wa-v1 (until 21 Dec): "Send my order confirmation here." wa-v3: "Send my order confirmation, delivery charge link and order updates here."
export const WHATSAPP_OPT_IN_LABEL = 'wa-v3'
export type WhatsAppConfig = { phoneNumberId: string, templateName: string, language: string, token: string, headerImageBase: string,
  // On staging, or whenever WHATSAPP_ALLOWED_TO is set: the numbers (digits with country code) any message may go to;
  // empty or invalid sends nothing.
  allowedTo?: string[] }
// The owner's picture in the header of each order and request message (21 and 30 Dec). The server uploads them to Meta;
// Meta fetches the link itself when that fails, so the folder must be public: the real shop sets its own by env.
export const DEFAULT_HEADER_IMAGE_BASE = 'https://raw.githubusercontent.com/iamh2s/Srikanagadharasweets/main/public/brand/'
const headerImageBase = (value?: string) => value && value.length <= 2000 && value.endsWith('/') && URL.canParse(value)
  && new URL(value).protocol === 'https:' ? value : DEFAULT_HEADER_IMAGE_BASE
export const HEADER_IMAGES = { confirmed: 'whatsapp-confirmed.jpg', cancelled: 'whatsapp-cancelled.jpg',
  deliveryCharge: 'whatsapp-delivery-charge.jpg', dispatch: 'whatsapp-on-the-way.jpg', request: 'whatsapp-request-received.jpg' } as const

export function readWhatsAppConfig(env: Record<string, string | undefined> = process.env): WhatsAppConfig | undefined {
  if (env.WHATSAPP_ORDER_MESSAGES !== '1') return undefined
  const config = {
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID ?? '',
    templateName: env.WHATSAPP_CONFIRMED_TEMPLATE || 'sks_order_confirmed',
    language: env.WHATSAPP_TEMPLATE_LANGUAGE || 'en',
    token: env.WHATSAPP_ACCESS_TOKEN ?? '',
    headerImageBase: headerImageBase(env.WHATSAPP_HEADER_IMAGE_BASE_URL),
    ...((env.CHECKOUT_MODE === 'staging' || env.WHATSAPP_ALLOWED_TO?.trim()) && { allowedTo: allowList(env.WHATSAPP_ALLOWED_TO) }),
  }
  if (/^\d{5,20}$/.test(config.phoneNumberId) && /^[a-z0-9_]{1,512}$/.test(config.templateName)
    && /^[a-z]{2}(?:_[A-Z]{2})?$/.test(config.language) && /^[A-Za-z0-9._~+/=-]{20,1024}$/.test(config.token)) return config
  console.warn(JSON.stringify({ event: 'whatsapp_config_invalid', code: 'WHATSAPP_CONFIG_INVALID' }))
  return undefined
}

// R16 quote orders (docs/delivery-quotes-spec.md §7): the label a quote order's buyer ticked, and the templates of its
// messages. They ride on R8's switch and credentials; a bad value turns off only what it names.
export const QUOTE_OPT_IN_LABEL = 'wa-v2'
export type QuoteMessageConfig = { quote: string, dispatch: string, closed: string, cancelled: string, deliveryCharge: string,
  request: string, newOrder: string, shopAlert?: { to: string, template: string } }
const templateName = /^[a-z0-9_]{1,512}$/
const mobile = /^\+91[6-9]\d{9}$/
export const whatsAppMobile = (phone: string) => mobile.test(phone)

export function readQuoteMessages(env: Record<string, string | undefined> = process.env): QuoteMessageConfig | undefined {
  const config = {
    quote: env.WHATSAPP_QUOTE_TEMPLATE || 'delivery_quote',
    dispatch: env.WHATSAPP_DISPATCH_TEMPLATE || 'sks_order_on_the_way',
    closed: env.WHATSAPP_CLOSED_TEMPLATE || 'order_not_completed',
    cancelled: env.WHATSAPP_CANCELLED_TEMPLATE || 'sks_order_cancelled',
    deliveryCharge: env.WHATSAPP_DELIVERY_CHARGE_TEMPLATE || 'sks_delivery_charge',
    request: env.WHATSAPP_REQUEST_TEMPLATE || 'sks_request_received',
    newOrder: env.WHATSAPP_NEW_ORDER_TEMPLATE || 'sks_new_order',
  }
  if (!Object.values(config).every(name => templateName.test(name))) {
    console.warn(JSON.stringify({ event: 'whatsapp_config_invalid', code: 'WHATSAPP_CONFIG_INVALID' }))
    return undefined
  }
  const to = env.SHOP_ALERT_WHATSAPP_TO, template = env.WHATSAPP_SHOP_ALERT_TEMPLATE
  if (to && template && mobile.test(to) && templateName.test(template)) return { ...config, shopAlert: { to, template } }
  if (to || template) console.warn(JSON.stringify({ event: 'whatsapp_shop_alert_invalid', code: 'WHATSAPP_SHOP_ALERT_INVALID' }))
  return config
}

// Meta refuses newlines, tabs and long runs of spaces in template parameters.
export function sanitize(text: string, max: number) {
  return [...text.replace(/[\p{Cc}\u2028\u2029]/gu, ' ').replace(/\s+/gu, ' ').trim()].slice(0, max).join('').trim()
}

// {{1}}, the only parameter the customer controls: the first part of the buyer's own name, split on spaces and dots,
// with 2-30 letters, ' or - and at least one letter, that is not a title. Initials and titles are skipped ("Dr. S. Ramesh"
// gives Ramesh) and no dot survives (WA-1). Hangul filler letters look blank in many apps, so they split too (WA-4).
const titles = new Set(['dr', 'mr', 'mrs', 'ms', 'miss', 'prof', 'smt', 'shri', 'sri', 'thiru', 'திரு', 'திருமதி'])
export function buyerFirstName(name: string | null | undefined) {
  const parts = (name ?? '').replace(/\p{Cf}/gu, '').split(/[\s.\u115F\u1160\u3164\uFFA0]+/u)
  return parts.find(part => /^(?=.*\p{L})[\p{L}\p{M}'-]{2,30}$/u.test(part) && !titles.has(part.toLowerCase())) ?? 'there'
}

type MessageOrder = { id: string, totalPaise: number, dispatchDate: Date, deliverySlot: string, buyerName: string | null,
  deliveryMinDays?: number | null, deliveryMaxDays?: number | null }
const longDate = (date: Date) => date.toLocaleDateString('en-IN', { dateStyle: 'long', timeZone: 'UTC' })

// A dispatched order's expected arrival: 15–18 December 2026, 30 December 2026 – 2 January 2027, or one date.
function arrivalWindow(dispatch: Date, minDays: number, maxDays: number) {
  const from = new Date(dispatch.getTime() + minDays * 86_400_000), to = new Date(dispatch.getTime() + maxDays * 86_400_000)
  if (minDays === maxDays) return longDate(to)
  const sameYear = from.getUTCFullYear() === to.getUTCFullYear()
  if (sameYear && from.getUTCMonth() === to.getUTCMonth()) return from.getUTCDate() + '–' + longDate(to)
  return (sameYear ? from.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', timeZone: 'UTC' }) : longDate(from)) + ' – ' + longDate(to)
}

export const rupees = (paise: number) => (paise / 100).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 })

// The template's {{1}}..{{5}}: buyer's first name, order id, amount in rupees, delivery date and slot as the checkout shows them.
export function orderParameters(order: MessageOrder) {
  const amount = rupees(order.totalPaise)
  // dispatchDate is a DATE column, so format it in UTC to avoid a day shift, as the checkout's "Delivery slot on" label does.
  const date = longDate(order.dispatchDate)
  // "We will deliver it on {{4}}, {{5}}.": a dispatched order names its window and dispatch date; the wording stays approved.
  if (order.deliverySlot === 'dispatch' && order.deliveryMinDays != null && order.deliveryMaxDays != null) {
    return [buyerFirstName(order.buyerName), order.id, amount, arrivalWindow(order.dispatchDate, order.deliveryMinDays, order.deliveryMaxDays),
      'after dispatch on ' + date].map(text => sanitize(text, 60))
  }
  const slot = deliverySlotLabel(order.deliverySlot) ?? order.deliverySlot
  return [buyerFirstName(order.buyerName), order.id, amount, date, slot].map(text => sanitize(text, 60))
}

// "12 December 2026, 3:40 pm IST", put together by hand so the text doesn't change with the ICU version.
export function istTime(instant: Date) {
  const ist = new Date(instant.getTime() + 330 * 60_000)
  const hours = ist.getUTCHours()
  return longDate(ist) + ', ' + (hours % 12 || 12) + ':' + String(ist.getUTCMinutes()).padStart(2, '0') + (hours < 12 ? ' am' : ' pm') + ' IST'
}

type QuoteOrder = { id: string, subtotalPaise: number, discountPaise: number, buyerName: string | null }
type SentQuote = { deliveryPaise: number, totalPaise: number, shortUrl: string, sendKind: string, sendAt: Date, expireBy: Date }
// delivery_quote's {{1}}..{{8}} (§7). The link ({{6}}) goes whole: it was checked when it was stored, and a cut link is useless.
export function quoteParameters(order: QuoteOrder, quote: SentQuote) {
  // {{3}} is the sweets after any coupon, so {{3}} + {{4}} = {{5}} (docs/coupon-codes-spec.md).
  return [buyerFirstName(order.buyerName), order.id, rupees(order.subtotalPaise - order.discountPaise), rupees(quote.deliveryPaise), rupees(quote.totalPaise),
    quote.shortUrl, storedSend(quote).sendText, istTime(quote.expireBy)].map((text, index) => index === 5 ? text : sanitize(text, 60))
}

// sks_order_on_the_way's {{1}}..{{4}} (body only): a blank courier or tracking number reads as the template's fallback text.
export const dispatchParameters = (order: { id: string, buyerName: string | null, courierName: string | null, trackingNumber: string | null }) =>
  [buyerFirstName(order.buyerName), order.id, sanitize(order.courierName ?? '', 60) || "the shop's delivery",
    sanitize(order.trackingNumber ?? '', 60) || 'not available'].map(text => sanitize(text, 60))

export const endTexts: Record<string, string> = {
  LINK_EXPIRED: 'the payment link expired', NOT_CONFIRMED: 'the shop could not confirm delivery in time',
  NOT_DELIVERABLE: 'the shop cannot deliver to this address', CUSTOMER_CANCELLED: 'you asked us to cancel it',
}
// order_not_completed's {{1}}..{{3}}.
export const closedParameters = (order: { id: string, buyerName: string | null, quoteEndReason: string }) =>
  [buyerFirstName(order.buyerName), order.id, endTexts[order.quoteEndReason]].map(text => sanitize(text, 60))

// shop_new_quote_order's {{1}}..{{4}}: the order, never the customer's name or phone (§7). {{2}} is the sweets after any
// coupon, so the shop never expects more than the customer pays (docs/coupon-codes-spec.md).
export const shopAlertParameters = (order: { id: string, subtotalPaise: number, discountPaise: number, deliveryAddress: unknown, heldUntil: Date }) =>
  [order.id, rupees(order.subtotalPaise - order.discountPaise), String((order.deliveryAddress as { pincode?: unknown } | null)?.pincode ?? ''),
    istTime(order.heldUntil)].map(text => sanitize(text, 60))

// "Ghee Mysore Pak 500g × 2, Kaju Katli 250g × 1": at most 5 whole items; the rest is counted ("and 3 more").
const SWEETS_SHOWN = 5, SWEETS_LENGTH = 400
type OrderItems = { lines: { productName: string, weightGrams: number, quantity: number }[], offerLines: { title: string, quantity: number }[] }
export function sweetsText({ lines, offerLines }: OrderItems) {
  const items = [...lines.map(line => sanitize(line.productName, 120) + ' ' + (line.weightGrams === 1000 ? '1kg' : line.weightGrams + 'g') + ' × ' + line.quantity),
    ...offerLines.map(line => sanitize(line.title, 120) + ' × ' + line.quantity)]
  let shown = Math.min(items.length, SWEETS_SHOWN)
  while (shown > 1 && [...items.slice(0, shown).join(', ')].length > SWEETS_LENGTH) shown--
  return items.slice(0, shown).join(', ') + (shown < items.length ? ' and ' + (items.length - shown) + ' more' : '')
}
// sks_new_order's {{1}}..{{4}}, for the shop itself: the order number as the admin card shows it, the sweets, the rupees paid,
// city and PIN (Meta refuses an empty one). Never the customer's name, phone or street. The city is typed by the customer, so only letters go (no link, no number).
export function newOrderParameters(order: { id: string, totalPaise: number, deliveryAddress: unknown } & OrderItems) {
  const { city, pincode } = (order.deliveryAddress ?? {}) as { city?: unknown, pincode?: unknown }
  const place = [String(city ?? '').replace(/[^\p{L}\p{M}'-]+/gu, ' '), String(pincode ?? '')].map(text => sanitize(text, 60)).filter(Boolean).join(', ')
  return [order.id.slice(0, 8).toUpperCase(), sanitize(sweetsText(order), SWEETS_LENGTH + 20), rupees(order.totalPaise), place || 'not given']
}

// The messages an admin sends by hand (owner, 21 Dec). The old confirmation consent (wa-v1) covers only the confirmation;
// the cancelled and delivery charge messages need an order-updates consent (wa-v2 quote orders, wa-v3 other orders).
export const ADMIN_MESSAGES = ['order_confirmed', 'order_cancelled', 'delivery_charge'] as const
export type AdminMessage = typeof ADMIN_MESSAGES[number]
export const UPDATE_OPT_IN_LABELS = new Set([QUOTE_OPT_IN_LABEL, WHATSAPP_OPT_IN_LABEL])
// One row per courier link (the column holds 16 characters, a link id more), so a new link can be sent again.
export const courierChannel = (linkId: string) => 'WA_DC_' + createHash('sha256').update(linkId).digest('hex').slice(0, 10)
// The courier fee behind a stored charge: the charge is ceil(courier × 1.03) whole rupees, which grows by more than a
// rupee per courier rupee, so floor(charge / 1.03) gives the courier rupees back exactly (deliveryQuoteService.ts).
export const courierRupees = (chargePaise: number) => Math.floor(chargePaise / 103)
// order_cancelled's {{1}}..{{3}}: name, order id, the amount refunded.
export const cancelledParameters = (order: { id: string, buyerName: string | null, refundedPaise: number }) =>
  [buyerFirstName(order.buyerName), order.id, rupees(order.refundedPaise)].map(text => sanitize(text, 60))
// delivery_charge's {{1}}..{{5}}: name, order id, courier, online payment fee, total. The link goes in the Pay now button.
export function deliveryChargeParameters(order: { id: string, buyerName: string | null, deliveryChargePaise: number }) {
  const courier = courierRupees(order.deliveryChargePaise) * 100
  return [buyerFirstName(order.buyerName), order.id, rupees(courier), rupees(order.deliveryChargePaise - courier),
    rupees(order.deliveryChargePaise)].map(text => sanitize(text, 60))
}
// The template's URL button has the base https://rzp.io/; only a link on it can go, and the button gets the rest.
export const PAY_BUTTON_BASE = 'https://rzp.io/'
export const payButtonSuffix = (link: string | null) => link && /^https:\/\/rzp\.io\/[^\s]{1,200}$/.test(link)
  ? link.slice(PAY_BUTTON_BASE.length) : undefined

// sks_request_received's {{1}}..{{3}} (body only): name, enquiry reference, and the form's topic from a fixed map.
export const REQUEST_TOPICS = { contact: 'Message to the shop', concern: 'Concern', bulk: 'Bulk order', festival: 'Festival preorder' } as const
// No typed text goes out: {{1}} is the fixed word "there" ("Hello there,"), never the typed name (auditor, 21 Dec).
export function requestParameters(enquiry: { id: string, subject: string }) {
  const subject = enquiry.subject.trim().toLowerCase()
  const topic = subject === REQUEST_TOPICS.contact.toLowerCase() ? REQUEST_TOPICS.contact
    : subject === topics['bulk-enquiry'].title.toLowerCase() ? REQUEST_TOPICS.bulk
      : subject === topics['festival-preorders'].title.toLowerCase() ? REQUEST_TOPICS.festival : REQUEST_TOPICS.concern
  return ['there', enquiry.id, topic]
}

// Every WhatsApp send goes through here: the order, admin, enquiry and code messages. On staging, a number off the list
// gets nothing (fail closed) and a code in the log.
// Up to 20 comma-separated numbers, digits with country code, "+" optional. One bad entry empties the list (fail closed).
function allowList(value = '') {
  const numbers = value.split(',').map(number => number.trim().replace(/^\+/, '')).filter(Boolean)
  return numbers.length <= 20 && numbers.every(number => /^[1-9]\d{7,14}$/.test(number)) ? numbers : []
}

const offList = (config: WhatsAppConfig, contact: string) => config.allowedTo && !config.allowedTo.includes(contact.replace(/^\+/, ''))

export async function sendTemplate(config: WhatsAppConfig, request: typeof fetch, contact: string, template: string,
  components: unknown[]): Promise<Outcome> {
  if (offList(config, contact)) {
    console.warn(JSON.stringify({ event: 'whatsapp_not_allowlisted',
      code: config.allowedTo?.length ? 'WHATSAPP_NOT_ALLOWLISTED' : 'WHATSAPP_ALLOWLIST_EMPTY' }))
    return { kind: 'fail', code: 'NOT_ELIGIBLE' }
  }
  try {
    const response = await request(`${GRAPH_API}/${config.phoneNumberId}/messages`, {
      method: 'POST', headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: contact.slice(1), type: 'template',
        template: { name: template, language: { code: config.language }, components } }),
      signal: AbortSignal.timeout(10_000),
    })
    return classify(response.status, await response.json().catch(() => undefined))
  } catch (error) {
    return { kind: 'retry', code: (error as Error)?.name === 'TimeoutError' ? 'TIMEOUT' : 'PROVIDER_ERROR' }
  }
}

const pictureLimit = 5 * 1024 * 1024
const pictureKeptMs = 25 * 86_400_000 // Meta keeps an upload for 30 days.

// Sends one template message. A header picture goes by the id of an upload: a link is fetched by Meta only after it
// accepted the message, so a failed fetch would lose the message unseen. The link stays the fallback.
// Slowest way: read, upload and three sends of 10 s each, well inside the 2-minute lease.
export function templatePoster(config: WhatsAppConfig, request: typeof fetch = fetch, now = Date.now) {
  const pictures = new Map<string, { id: Promise<string | undefined>, until: number }>()

  async function upload(file: string) {
    try {
      const picture = await request(config.headerImageBase + file, { redirect: 'error', signal: AbortSignal.timeout(10_000) })
      if (!picture.ok || !/^image\/jpeg\b/i.test(picture.headers.get('content-type') ?? '')
        || Number(picture.headers.get('content-length')) > pictureLimit) throw new Error('PICTURE')
      const bytes = await picture.arrayBuffer()
      if (!bytes.byteLength || bytes.byteLength > pictureLimit) throw new Error('PICTURE')
      const body = new FormData()
      body.set('messaging_product', 'whatsapp')
      body.set('type', 'image/jpeg')
      body.set('file', new Blob([bytes], { type: 'image/jpeg' }), file)
      const response = await request(`${GRAPH_API}/${config.phoneNumberId}/media`, { method: 'POST',
        headers: { Authorization: 'Bearer ' + config.token }, body, redirect: 'error', signal: AbortSignal.timeout(10_000) })
      const id = response.ok ? (await response.json() as { id?: unknown } | null)?.id : undefined
      if (typeof id !== 'string' || !/^[\w.:-]{1,128}$/.test(id)) throw new Error('UPLOAD')
      return id
    } catch {
      pictures.delete(file)
      console.warn(JSON.stringify({ event: 'whatsapp_picture_upload_failed' }))
      return undefined
    }
  }

  // The order and request messages carry their header picture; delivery charge also a Pay now button.
  return async function post(contact: string, template: string, parameters: string[], extra: { header?: string, button?: string } = {}): Promise<Outcome> {
    const rest = [
      { type: 'body', parameters: parameters.map(text => ({ type: 'text', text })) },
      ...extra.button ? [{ type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: extra.button }] }] : [],
    ]
    const { header } = extra
    if (!header) return sendTemplate(config, request, contact, template, rest)
    const send = (image: { id: string } | { link: string }) => sendTemplate(config, request, contact, template,
      [{ type: 'header', parameters: [{ type: 'image', image }] }, ...rest])
    let kept = pictures.get(header)
    if (!offList(config, contact) && !(kept && kept.until > now())) {
      kept = { id: upload(header), until: now() + pictureKeptMs }
      pictures.set(header, kept)
    }
    const link = { link: config.headerImageBase + header }
    const id = await kept?.id
    let outcome = await send(id ? { id } : link)
    // Meta sent nothing and names no other reason: the id may be gone.
    if (id && outcome.kind === 'fail' && outcome.code === 'PROVIDER_ERROR' && !outcome.accepted) {
      if (pictures.get(header) === kept) pictures.delete(header)
      outcome = await send(link)
    }
    // Meta refuses the picture when the template has a plain text header, and sends nothing then: once more without it.
    return outcome.kind === 'fail' && outcome.code === 'TEMPLATE_ERROR' ? sendTemplate(config, request, contact, template, rest) : outcome
  }
}

export type FailureCode = WhatsAppError
// `accepted`: Meta took the message but its answer was unreadable, so it is never sent a second time.
export type Outcome = { kind: 'sent', id: string } | { kind: 'retry' | 'auth' | 'fail', code: FailureCode, accepted?: true }
const throttling = new Set([4, 80007, 130429, 131048, 131056])

export function classify(status: number, body: unknown): Outcome {
  const answer = body && typeof body === 'object' ? body as { error?: { code?: unknown }, messages?: { id?: unknown }[] } : {}
  const meta = Number.isSafeInteger(answer.error?.code) ? answer.error!.code as number : undefined
  if (status >= 200 && status < 300) {
    const id = Array.isArray(answer.messages) ? answer.messages[0]?.id : undefined
    return typeof id === 'string' && /^[\w.+/=:-]{1,128}$/.test(id) ? { kind: 'sent', id } : { kind: 'fail', code: 'PROVIDER_ERROR', accepted: true }
  }
  if (status === 401 || meta === 190 || meta === 10 || (meta !== undefined && meta >= 200 && meta < 300)) return { kind: 'auth', code: 'AUTH_ERROR' }
  if (meta === 131026) return { kind: 'fail', code: 'NOT_WHATSAPP_USER' }
  if (meta !== undefined && meta >= 132000 && meta <= 132999) return { kind: 'fail', code: 'TEMPLATE_ERROR' }
  if (status === 429 || (meta !== undefined && throttling.has(meta))) return { kind: 'retry', code: 'RATE_LIMITED' }
  return { kind: status >= 500 ? 'retry' : 'fail', code: 'PROVIDER_ERROR' }
}

const backoffMinutes = [1, 2, 5, 15, 30, 60]
const authBackoffMinutes = 30
const maxAttempts = 8
// A message can be sent only within 24 h of payment; the sender's SQL and the admin's "waiting" label share this rule.
export const SEND_WINDOW_HOURS = 24

// The admin's state for an opted-in order that has no message row: waiting while the sender may still queue one.
export function unqueuedWhatsApp(order: { paymentState: string, paidAt: Date | null, expiresAt: Date, cancelledAt: Date | null }, now = Date.now()) {
  if (order.cancelledAt) return { state: 'FAILED' as const, lastError: 'NOT_ELIGIBLE' as const }
  if (order.paymentState === 'PAID') {
    return order.paidAt && order.paidAt.getTime() > now - SEND_WINDOW_HOURS * 3_600_000
      ? { state: 'QUEUED' as const, lastError: null } : { state: 'FAILED' as const, lastError: 'GAVE_UP' as const }
  }
  if (order.paymentState === 'UNPAID' && order.expiresAt.getTime() <= now) return { state: 'FAILED' as const, lastError: 'NOT_ELIGIBLE' as const }
  return { state: 'QUEUED' as const, lastError: null }
}
export type QuoteChannel = `WA_QUOTE_${number}` | 'WA_DISPATCH' | 'WA_CLOSED' | 'WA_SHOP_NEW' | 'WA_CANCELLED' | `WA_DC_${string}`
// Whose consent covers a message: "on its way" and the admin's messages go on any order-updates consent, the quote messages
// on the quote one only.
const consentLabels = (channel: string) => channel === 'WA_DISPATCH' || channel === 'WA_CANCELLED' || channel.startsWith('WA_DC_')
  ? UPDATE_OPT_IN_LABELS : new Set([QUOTE_OPT_IN_LABEL])
// One row per order and channel, written in the transaction that makes the change (§7), only for a buyer whose consent covers
// it; the sender checks each row again before it sends.
export function enqueueMessage(tx: Prisma.TransactionClient, orderId: string, channel: QuoteChannel) {
  return tx.$executeRaw`INSERT INTO "CommerceNotification" ("id", "orderId", "channel", "state", "attempts", "nextAttemptAt", "createdAt")
    SELECT gen_random_uuid(), "id", ${channel}::varchar, 'QUEUED', 0, now(), now() FROM "CommerceOrder"
    WHERE "id" = ${orderId}::uuid AND (${channel === 'WA_SHOP_NEW'} OR "whatsappOptInLabel" = ANY(${[...consentLabels(channel)]}))
    ON CONFLICT ("orderId", "channel") DO NOTHING`
}

const maxRowsPerRun = 10
type Claimed = { id: string, orderId: string, channel: string, attempts: number, claimToken: string }
type Recheck = { id: string, totalPaise: number, dispatchDate: Date, deliverySlot: string, deliveryAddress: unknown,
  deliveryMinDays: number | null, deliveryMaxDays: number | null,
  buyerName: string | null, eligible: boolean, inWindow: boolean }
type QuoteRecheck = { id: string, subtotalPaise: number, discountPaise: number, paymentState: string, quoteState: string | null, quoteEndReason: string | null,
  heldUntil: Date, dispatchedAt: Date | null, courierName: string | null, trackingNumber: string | null, deliveryAddress: unknown,
  whatsappOptInLabel: string | null, buyerName: string | null, paidAt: Date | null, cancelledAt: Date | null, captured: boolean, totalPaise: number, refundedPaise: number,
  deliveryChargeStatus: string, deliveryChargePaise: number | null, deliveryLinkId: string | null, deliveryLinkUrl: string | null }

// `messages` adds the quote-order rows (§7); without it the sender claims R8's confirmations only, as before.
export function whatsAppSender(db: PrismaClient, config: WhatsAppConfig, request: typeof fetch = fetch, messages?: QuoteMessageConfig,
  now = Date.now) {
  const post = templatePoster(config, request, now)

  // Paid, opted-in orders paid within 24 h get one QUEUED row. Orders made while the feature was off have no opt-in.
  // While a shop number is saved, every order paid within 24 h also gets one for the shop: no consent, it holds no customer contact.
  // The shop's comes second and may fail: it never holds up the customers' messages.
  async function enqueue() {
    const customers = await db.$executeRaw`INSERT INTO "CommerceNotification" ("id", "orderId", "channel", "state", "attempts", "nextAttemptAt", "createdAt")
      SELECT gen_random_uuid(), o."id", 'WHATSAPP', 'QUEUED', 0, now(), now() FROM "CommerceOrder" o
      WHERE o."paymentState" = 'PAID' AND o."cancelledAt" IS NULL AND o."whatsappOptInAt" IS NOT NULL AND o."paidAt" > now() - ${SEND_WINDOW_HOURS}::int * interval '1 hour'
        AND NOT EXISTS (SELECT 1 FROM "CommerceNotification" n WHERE n."orderId" = o."id" AND n."channel" = 'WHATSAPP')
      ON CONFLICT ("orderId", "channel") DO NOTHING`
    if (!messages) return customers
    return customers + await db.$executeRaw`INSERT INTO "CommerceNotification" ("id", "orderId", "channel", "state", "attempts", "nextAttemptAt", "createdAt")
      SELECT gen_random_uuid(), o."id", 'WA_SHOP_ORDER', 'QUEUED', 0, now(), now() FROM "CommerceOrder" o
      WHERE o."paymentState" = 'PAID' AND o."cancelledAt" IS NULL AND o."paidAt" > now() - ${SEND_WINDOW_HOURS}::int * interval '1 hour'
        AND EXISTS (SELECT 1 FROM "OrderAlert" WHERE "phone" IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM "CommerceNotification" n WHERE n."orderId" = o."id" AND n."channel" = 'WA_SHOP_ORDER')
      ON CONFLICT ("orderId", "channel") DO NOTHING`.catch(() => {
      console.warn(JSON.stringify({ event: 'whatsapp_shop_order_unavailable' }))
      return 0
    })
  }

  // One row at a time, on the database clock: a due QUEUED row, or a SENDING row whose lease ran out (its holder died).
  async function claim() {
    const [row] = await db.$queryRaw<Claimed[]>`
      WITH due AS (
        SELECT "id" FROM "CommerceNotification"
        WHERE (${Boolean(messages)} OR "channel" = 'WHATSAPP') AND (("state" = 'QUEUED' AND "nextAttemptAt" <= now()) OR ("state" = 'SENDING' AND "leaseUntil" < now()))
        ORDER BY "nextAttemptAt", "id" LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE "CommerceNotification" AS n
      SET "state" = 'SENDING', "leaseUntil" = now() + interval '2 minutes', "claimToken" = gen_random_uuid(), "attempts" = n."attempts" + 1
      FROM due WHERE n."id" = due."id"
      RETURNING n."id", n."orderId", n."channel", n."attempts", n."claimToken"::text AS "claimToken"`
    return row
  }

  // An erased order's contact is gone (docs/customer-data-deletion-spec.md §5 step 6): end the row and send nothing.
  const erased = (order?: { deliveryAddress: unknown }) => (order?.deliveryAddress as { erased?: unknown } | null)?.erased === true

  // Re-read the order, then send unless it no longer qualifies.
  async function attempt(row: Claimed): Promise<Outcome> {
    if (row.channel !== 'WHATSAPP') return quoteAttempt(row)
    const [order] = await db.$queryRaw<Recheck[]>`
      SELECT o."id", o."totalPaise", o."dispatchDate", o."deliverySlot", o."deliveryAddress", c."name" AS "buyerName",
        o."deliveryMinDays", o."deliveryMaxDays",
        (o."paymentState" = 'PAID' AND o."cancelledAt" IS NULL AND o."whatsappOptInAt" IS NOT NULL) AS "eligible", (o."paidAt" > now() - ${SEND_WINDOW_HOURS}::int * interval '1 hour') AS "inWindow"
      FROM "CommerceOrder" o JOIN "Customer" c ON c."id" = o."customerId" WHERE o."id" = ${row.orderId}::uuid`
    if (erased(order)) return { kind: 'fail', code: 'ERASED' }
    if (!order?.eligible) return { kind: 'fail', code: 'NOT_ELIGIBLE' }
    if (!order.inWindow) return { kind: 'fail', code: 'GAVE_UP' }
    const contact = (order.deliveryAddress as { contact?: unknown } | null)?.contact
    if (typeof contact !== 'string' || !mobile.test(contact)) return { kind: 'fail', code: 'INVALID_NUMBER' }
    return post(contact, config.templateName, orderParameters(order), { header: HEADER_IMAGES.confirmed })
  }

  // §7: re-read the order, then send unless the message no longer fits. Times on the injected clock, as holds are.
  async function quoteAttempt(row: Claimed): Promise<Outcome> {
    const fail = (code: FailureCode): Outcome => ({ kind: 'fail', code })
    const [order] = await db.$queryRaw<QuoteRecheck[]>`
      SELECT o."id", o."subtotalPaise", o."discountPaise", o."paymentState"::text AS "paymentState", o."quoteState", o."quoteEndReason", o."heldUntil",
        o."dispatchedAt", o."courierName", o."trackingNumber", o."deliveryAddress", o."whatsappOptInLabel", c."name" AS "buyerName", o."paidAt", o."cancelledAt",
        EXISTS (SELECT 1 FROM "CommerceCapture" k WHERE k."orderId" = o."id") AS "captured", o."totalPaise",
        GREATEST(COALESCE(o."cancelRefundPaise", 0), (SELECT COALESCE(SUM(r."amountPaise"), 0) FROM "CommerceRefund" r
          WHERE r."orderId" = o."id" AND r."providerPaymentId" IS NULL AND r."state" <> 'FAILED'))::int AS "refundedPaise",
        o."deliveryChargeStatus"::text AS "deliveryChargeStatus", o."deliveryChargePaise", o."deliveryLinkId", o."deliveryLinkUrl"
      FROM "CommerceOrder" o JOIN "Customer" c ON c."id" = o."customerId" WHERE o."id" = ${row.orderId}::uuid`
    // The shop's own alert has no customer contact in it; every other channel ends for an erased order.
    if (row.channel !== 'WA_SHOP_NEW' && erased(order)) return fail('ERASED')
    if (!messages || !order) return fail('NOT_ELIGIBLE')
    const instant = now()
    const sendWindow = SEND_WINDOW_HOURS * 3_600_000
    if (row.channel === 'WA_SHOP_NEW') {
      if (!messages.shopAlert || order.quoteState !== 'AWAITING_QUOTE') return fail('NOT_ELIGIBLE')
      if (order.heldUntil.getTime() <= instant) return fail('GAVE_UP')
      return post(messages.shopAlert.to, messages.shopAlert.template, shopAlertParameters(order))
    }
    if (row.channel === 'WA_SHOP_ORDER') {
      // Read now, so a number changed or removed after the payment counts.
      const to = (await db.orderAlert.findUnique({ where: { id: 1 } }))?.phone
      if (!to || order.paymentState !== 'PAID' || order.cancelledAt || order.refundedPaise >= order.totalPaise) return fail('NOT_ELIGIBLE')
      if (!order.paidAt || order.paidAt.getTime() <= instant - sendWindow) return fail('GAVE_UP')
      const [lines, offerLines] = await Promise.all([
        db.commerceOrderLine.findMany({ where: { orderId: order.id }, orderBy: { variantId: 'asc' } }),
        db.commerceOrderOfferLine.findMany({ where: { orderId: order.id }, orderBy: { offerId: 'asc' } })])
      return post(to, messages.newOrder, newOrderParameters({ ...order, lines, offerLines }))
    }
    if (!consentLabels(row.channel).has(order.whatsappOptInLabel ?? '')) return fail('NOT_ELIGIBLE')
    const contact = (order.deliveryAddress as { contact?: unknown } | null)?.contact
    if (typeof contact !== 'string' || !mobile.test(contact)) return fail('INVALID_NUMBER')
    // An admin's message (owner, 21 Dec): sent only while the order still fits it.
    if (row.channel === 'WA_CANCELLED') {
      if (order.paymentState !== 'PAID' || !order.refundedPaise || (!order.cancelledAt && order.refundedPaise < order.totalPaise)) return fail('NOT_ELIGIBLE')
      return post(contact, messages.cancelled, cancelledParameters(order), { header: HEADER_IMAGES.cancelled })
    }
    if (row.channel.startsWith('WA_DC_')) {
      const button = payButtonSuffix(order.deliveryLinkUrl)
      if (order.cancelledAt || order.deliveryChargeStatus !== 'SENT' || !order.deliveryLinkId || !button || order.deliveryChargePaise === null
        || courierChannel(order.deliveryLinkId) !== row.channel || order.refundedPaise >= order.totalPaise) return fail('NOT_ELIGIBLE')
      return post(contact, messages.deliveryCharge, deliveryChargeParameters({ ...order, deliveryChargePaise: order.deliveryChargePaise }),
        { header: HEADER_IMAGES.deliveryCharge, button })
    }
    const version = /^WA_QUOTE_(\d+)$/.exec(row.channel)?.[1]
    if (version) {
      const quote = await db.deliveryQuote.findUnique({ where: { orderId_version: { orderId: order.id, version: Number(version) } } })
      if (quote?.state !== 'ACTIVE' || !quote.shortUrl || order.paymentState !== 'UNPAID') return fail('NOT_ELIGIBLE')
      if (quote.expireBy.getTime() <= instant) return fail('GAVE_UP')
      return post(contact, messages.quote, quoteParameters(order, { ...quote, shortUrl: quote.shortUrl }))
    }
    if (row.channel === 'WA_DISPATCH') {
      if (order.paymentState !== 'PAID' || order.cancelledAt || !order.dispatchedAt || order.refundedPaise >= order.totalPaise) return fail('NOT_ELIGIBLE')
      if (order.dispatchedAt.getTime() <= instant - sendWindow) return fail('GAVE_UP')
      return post(contact, messages.dispatch, dispatchParameters(order), { header: HEADER_IMAGES.dispatch })
    }
    // "Nothing was charged" must be true, so a recorded capture, even one to refund, stops the message.
    if (row.channel === 'WA_CLOSED' && order.paymentState === 'UNPAID' && !order.captured && order.quoteEndReason && endTexts[order.quoteEndReason]) {
      if (order.heldUntil.getTime() <= instant - sendWindow) return fail('GAVE_UP')
      return post(contact, messages.closed, closedParameters({ ...order, quoteEndReason: order.quoteEndReason }))
    }
    return fail('NOT_ELIGIBLE')
  }

  // Every result write is fenced by the claim token, so a late worker can't overwrite a newer claim.
  async function record(row: Claimed, outcome: Outcome) {
    if (outcome.kind === 'sent') {
      return db.$queryRaw<{ state: string }[]>`UPDATE "CommerceNotification" SET "state" = 'SENT', "providerMessageId" = ${outcome.id},
        "sentAt" = now(), "leaseUntil" = NULL, "lastError" = NULL
        WHERE "id" = ${row.id}::uuid AND "claimToken" = ${row.claimToken}::uuid RETURNING "state"`
    }
    if (outcome.kind === 'fail') {
      return db.$queryRaw<{ state: string }[]>`UPDATE "CommerceNotification" SET "state" = 'FAILED', "lastError" = ${outcome.code},
        "leaseUntil" = NULL WHERE "id" = ${row.id}::uuid AND "claimToken" = ${row.claimToken}::uuid RETURNING "state"`
    }
    // An auth error undoes the claim's attempt, so fixing the token sends the row. A confirmation gives up 24 h after
    // payment; a quote-order row gives up at its own check (§7).
    const counted = outcome.kind === 'retry'
    const minutes = counted ? backoffMinutes[Math.min(row.attempts, backoffMinutes.length) - 1] : authBackoffMinutes
    const exhausted = counted && row.attempts >= maxAttempts
    return db.$queryRaw<{ state: string }[]>`UPDATE "CommerceNotification" AS n SET
      "state" = CASE WHEN ${exhausted} OR (n."channel" = 'WHATSAPP' AND o."paidAt" <= now() - ${SEND_WINDOW_HOURS}::int * interval '1 hour')
        THEN 'FAILED' ELSE 'QUEUED' END,
      "lastError" = CASE WHEN ${exhausted} OR (n."channel" = 'WHATSAPP' AND o."paidAt" <= now() - ${SEND_WINDOW_HOURS}::int * interval '1 hour')
        THEN 'GAVE_UP' ELSE ${outcome.code} END,
      "attempts" = n."attempts" - ${counted ? 0 : 1}, "nextAttemptAt" = now() + ${minutes}::int * interval '1 minute', "leaseUntil" = NULL
      FROM "CommerceOrder" o
      WHERE o."id" = n."orderId" AND n."id" = ${row.id}::uuid AND n."claimToken" = ${row.claimToken}::uuid RETURNING n."state"`
  }

  async function run() {
    const counts = { enqueued: await enqueue(), claimed: 0, sent: 0, retried: 0, failed: 0 }
    let authFailed = false
    while (counts.claimed < maxRowsPerRun) {
      const row = await claim()
      if (!row) break
      counts.claimed++
      let outcome: Outcome
      try {
        outcome = await attempt(row)
      } catch {
        outcome = { kind: 'retry', code: 'PROVIDER_ERROR' }
      }
      if (outcome.kind === 'auth') authFailed = true
      const [saved] = await record(row, outcome)
      if (saved?.state === 'SENT') counts.sent++
      else if (saved?.state === 'FAILED') counts.failed++
      else if (saved?.state === 'QUEUED') counts.retried++
    }
    if (authFailed) console.warn(JSON.stringify({ event: 'whatsapp_auth_failed', code: 'AUTH_ERROR' }))
    if (counts.enqueued || counts.claimed) console.info(JSON.stringify({ event: 'whatsapp_send_tick', ...counts }))
    return counts
  }

  // Enquiry "request received" rows: the same claim, lease, retry and give-up rules on their own table.
  async function claimEnquiry() {
    if (!messages) return undefined
    const [row] = await db.$queryRaw<{ id: string, enquiryId: string, attempts: number, claimToken: string }[]>`
      WITH due AS (
        SELECT "id" FROM "EnquiryNotification"
        WHERE ("state" = 'QUEUED' AND "nextAttemptAt" <= now()) OR ("state" = 'SENDING' AND "leaseUntil" < now())
        ORDER BY "nextAttemptAt", "id" LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE "EnquiryNotification" AS n
      SET "state" = 'SENDING', "leaseUntil" = now() + interval '2 minutes', "claimToken" = gen_random_uuid(), "attempts" = n."attempts" + 1
      FROM due WHERE n."id" = due."id"
      RETURNING n."id", n."enquiryId", n."attempts", n."claimToken"::text AS "claimToken"`
    return row
  }

  async function enquiryAttempt(enquiryId: string): Promise<Outcome> {
    const enquiry = await db.customerEnquiry.findUnique({ where: { id: enquiryId },
      select: { id: true, subject: true, phone: true, whatsappOptIn: true } })
    if (!enquiry || !enquiry.whatsappOptIn) return { kind: 'fail', code: 'NOT_ELIGIBLE' }
    if (!enquiry.phone || !mobile.test(enquiry.phone)) return { kind: 'fail', code: 'INVALID_NUMBER' }
    return post(enquiry.phone, messages!.request, requestParameters(enquiry), { header: HEADER_IMAGES.request })
  }

  async function recordEnquiry(row: { id: string, attempts: number, claimToken: string }, outcome: Outcome) {
    const counted = outcome.kind === 'retry'
    const minutes = counted ? backoffMinutes[Math.min(row.attempts, backoffMinutes.length) - 1] : authBackoffMinutes
    const exhausted = counted && row.attempts >= maxAttempts
    const state = outcome.kind === 'sent' ? 'SENT' : outcome.kind === 'fail' || exhausted ? 'FAILED' : 'QUEUED'
    const error = outcome.kind === 'sent' ? null : exhausted ? 'GAVE_UP' : outcome.code
    return db.$queryRaw<{ state: string }[]>`UPDATE "EnquiryNotification" SET "state" = ${state}, "lastError" = ${error},
      "providerMessageId" = ${outcome.kind === 'sent' ? outcome.id : null}, "sentAt" = ${outcome.kind === 'sent' ? new Date() : null},
      "attempts" = "attempts" - ${counted || outcome.kind !== 'auth' ? 0 : 1}, "leaseUntil" = NULL,
      "nextAttemptAt" = now() + ${minutes}::int * interval '1 minute'
      WHERE "id" = ${row.id}::uuid AND "claimToken" = ${row.claimToken}::uuid RETURNING "state"`
  }

  async function runEnquiries() {
    const counts = { claimed: 0, sent: 0, retried: 0, failed: 0 }
    while (counts.claimed < maxRowsPerRun) {
      const row = await claimEnquiry()
      if (!row) break
      counts.claimed++
      let outcome: Outcome
      try { outcome = await enquiryAttempt(row.enquiryId) } catch { outcome = { kind: 'retry', code: 'PROVIDER_ERROR' } }
      if (outcome.kind === 'auth') console.warn(JSON.stringify({ event: 'whatsapp_auth_failed', code: 'AUTH_ERROR' }))
      const [saved] = await recordEnquiry(row, outcome)
      if (saved?.state === 'SENT') counts.sent++
      else if (saved?.state === 'FAILED') counts.failed++
      else if (saved?.state === 'QUEUED') counts.retried++
    }
    if (counts.claimed) console.info(JSON.stringify({ event: 'whatsapp_enquiry_tick', ...counts }))
    return counts
  }

  return { enqueue, run, runEnquiries }
}

// Render: in process and non-reentrant; the next run starts 30 s after the current one finishes. Hostinger runs the same
// run() from its cron instead; the claim token and lease make overlapping runs safe. The returned function stops the
// loop and waits for a run in progress.
export function startWhatsAppLoop(run: () => Promise<unknown>, everyMs = 30_000, failure = 'whatsapp_send_unavailable') {
  let stopped = false
  let timer: NodeJS.Timeout | undefined
  let current: Promise<void> | undefined
  const schedule = () => {
    if (stopped) return
    timer = setTimeout(() => {
      current = run().then(() => {}, () => { console.warn(JSON.stringify({ event: failure })) })
        .finally(() => { current = undefined; schedule() })
    }, everyMs)
    timer.unref()
  }
  schedule()
  return async () => {
    stopped = true
    clearTimeout(timer)
    await current
  }
}
