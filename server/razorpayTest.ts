import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { json, raw, Router, type ErrorRequestHandler, type Response } from 'express'
import { referenceNotifications } from './referenceNotifications.js'
import { reportingDays } from './adminReporting.js'

type Fail = (res: Response, status: number, code: string, message: string) => void
type Attempt = {
  reference: string; quote_hash: string; amount: number; order_id: string | null
  state: 'creating' | 'pending' | 'captured' | 'review'; payment_id: string | null; expires_at: number
}
type TestOrderQuote = { totalPaise: number; lines?: unknown[]; pincode?: string; slot?: unknown }
type HistoryAnchor = { id: string; createdAt: Date }
const historyWindow = 30 * 60_000

function customerOrder(row: Record<string, unknown>) {
  const quote = JSON.parse(String(row.snapshot)) as {
    customer?: { recipient?: string; contact?: string; email?: string; street?: string; city?: string; state?: string; pincode?: string }
    lines?: { sku: string; name: string; weight: string; quantity: number; totalPaise: number }[]
    subtotalPaise?: number
    deliveryPaise?: number
    slot?: { id?: string; startsAt?: string }
  }
  return {
    // Captured local orders are paid (docs/api-contracts.md, order stages).
    id: String(row.reference), status: 'PAID', stage: 'confirmed', lastPayment: null, afterClose: false, cancelledAt: null,
    createdAt: new Date(Number(row.expires_at) - historyWindow),
    totalPaise: Number(row.amount), subtotalPaise: quote.subtotalPaise, deliveryPaise: quote.deliveryPaise,
    dispatchDate: quote.slot?.startsAt?.slice(0, 10), deliverySlot: quote.slot?.id,
    deliveryAddress: quote.customer,
    items: (quote.lines ?? []).map(({ sku, name, weight, quantity, totalPaise }) => ({
      sku, productName: name, weightLabel: weight, quantity, lineTotalPaise: totalPaise,
    })),
  }
}

const orderId = /^order_[A-Za-z0-9]{1,64}$/
const paymentId = /^pay_[A-Za-z0-9]{1,64}$/
const capability = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

export function verifiesRazorpaySignature(secret: string, message: string | Buffer, signature: unknown) {
  return typeof signature === 'string' && /^[a-f0-9]{64}$/i.test(signature) &&
    timingSafeEqual(createHmac('sha256', secret).update(message).digest(), Buffer.from(signature, 'hex'))
}

// The thrown error carries Razorpay's HTTP status, so a caller can tell a refusal (400) from an outage.
export async function requestRazorpay(request: typeof fetch, key: string, secret: string, path: string, body?: object,
  extraHeaders?: Record<string, string>, timeoutMs = 8000) {
  const response = await request('https://api.razorpay.com/v1/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Basic ' + Buffer.from(key + ':' + secret).toString('base64'), 'Content-Type': 'application/json', ...extraHeaders },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  })
  if (!response.ok) {
    // Razorpay's own sentence about a refusal: for the log and the shop's admin, never for a customer.
    const words = (await response.json().catch(() => null) as { error?: { description?: unknown } } | null)?.error?.description
    throw Object.assign(new Error('Provider request failed'), { status: response.status, words: typeof words === 'string' ? words.slice(0, 200) : undefined })
  }
  return response.json()
}

// The listed item that carries our receipt: none means nothing of ours reached Razorpay. One that fails `parse`, or a
// second one, throws before anything is sent, because sending again could duplicate it (audit RL-1).
export function receiptMatch<T>(items: unknown[], receipt: string, parse: (item: unknown) => T) {
  const ours = items.filter(item => (item as { receipt?: unknown } | null)?.receipt === receipt)
  if (ours.length > 1) throw new Error('More than one provider item carries this receipt.')
  return ours.length ? parse(ours[0]) : undefined
}

export function testPaymentStore(db: DatabaseSync) {
  referenceNotifications(db)
  db.exec(`CREATE TABLE IF NOT EXISTS test_payment_attempts (
    owner_hash TEXT PRIMARY KEY, reference TEXT UNIQUE NOT NULL, quote_hash TEXT NOT NULL,
    amount INTEGER NOT NULL, order_id TEXT UNIQUE, state TEXT NOT NULL, payment_id TEXT UNIQUE,
    expires_at INTEGER NOT NULL
  ) STRICT`)
  db.exec(`CREATE TABLE IF NOT EXISTS test_payment_quotes (
    reference TEXT PRIMARY KEY REFERENCES test_payment_attempts(reference), snapshot TEXT NOT NULL
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS enqueue_order_reference AFTER UPDATE OF state ON test_payment_attempts
    WHEN OLD.state <> 'captured' AND NEW.state = 'captured'
    BEGIN
      INSERT OR IGNORE INTO reference_notifications(kind, reference, channel, recipient)
        SELECT 'order', NEW.reference, 'email', json_extract(snapshot, '$.customer.email')
        FROM test_payment_quotes WHERE reference = NEW.reference AND json_type(snapshot, '$.customer.email') = 'text';
      INSERT OR IGNORE INTO reference_notifications(kind, reference, channel, recipient)
        SELECT 'order', NEW.reference, 'sms', json_extract(snapshot, '$.customer.contact')
        FROM test_payment_quotes WHERE reference = NEW.reference AND json_type(snapshot, '$.customer.contact') = 'text'
          AND (json_extract(snapshot, '$.customer.recipient') <> 'Sample Guest'
            OR json_extract(snapshot, '$.customer.contact') <> '+919000000000');
    END`)
  db.exec(`CREATE TABLE IF NOT EXISTS admin_order_archives (
    reference TEXT PRIMARY KEY REFERENCES test_payment_attempts(reference), archivedAt TEXT NOT NULL, actor TEXT NOT NULL
  ) STRICT`)
  const find = db.prepare('SELECT * FROM test_payment_attempts WHERE owner_hash = ?')
  const findOrder = db.prepare('SELECT * FROM test_payment_attempts WHERE order_id = ?')
  const insert = db.prepare("INSERT OR IGNORE INTO test_payment_attempts VALUES (?, ?, ?, ?, NULL, 'creating', NULL, ?)")
  const attach = db.prepare("UPDATE test_payment_attempts SET order_id = ?, state = 'pending' WHERE reference = ? AND state = 'creating'")
  const resolve = db.prepare("UPDATE test_payment_attempts SET state = ?, payment_id = ? WHERE reference = ? AND state = 'pending'")
  const saveQuote = db.prepare('INSERT INTO test_payment_quotes VALUES (?, ?)')
  const orders = db.prepare(`SELECT a.reference, a.amount, a.expires_at, a.order_id, a.payment_id, q.snapshot
    FROM test_payment_attempts a LEFT JOIN test_payment_quotes q ON q.reference = a.reference
    WHERE a.state = 'captured' AND NOT EXISTS (SELECT 1 FROM admin_order_archives h WHERE h.reference = a.reference)
    ORDER BY a.expires_at DESC LIMIT 100`)
  const archive = db.prepare(`INSERT OR IGNORE INTO admin_order_archives
    SELECT reference, ?, ? FROM test_payment_attempts WHERE state = 'captured' AND (? IS NULL OR reference = ?)`)
  const captured = db.prepare(`SELECT a.amount, a.expires_at, q.snapshot
    FROM test_payment_attempts a LEFT JOIN test_payment_quotes q ON q.reference = a.reference
    WHERE a.state = 'captured' AND a.expires_at >= ?`)
  const customerOrders = `SELECT a.reference, a.amount, a.expires_at, q.snapshot
    FROM test_payment_attempts a JOIN test_payment_quotes q ON q.reference = a.reference
    WHERE a.state = 'captured' AND json_extract(q.snapshot, '$.customerUid') = ?`
  const customerOrderById = db.prepare(customerOrders + ' AND a.reference = ?')
  const customerOrderPage = db.prepare(customerOrders + `
    AND (? IS NULL OR a.expires_at < ? OR (a.expires_at = ? AND a.reference < ?))
    ORDER BY a.expires_at DESC, a.reference DESC LIMIT 21`)
  function report(days: number, rank: 'units' | 'revenue') {
    const { start, date } = reportingDays(days)
    const trend = new Map<string, { paise: number; orders: number }>()
    const products = new Map<string, { label: string; count: number; paise: number }>()
    const cities = new Map<string, number>()
    let revenuePaise = 0
    let deliveryPaise = 0
    const rows = captured.all(start + 30 * 60_000)
    for (const row of rows) {
      const amount = Number(row.amount)
      const day = date(Number(row.expires_at) - 30 * 60_000)
      const daily = trend.get(day) ?? { paise: 0, orders: 0 }
      daily.paise += amount
      daily.orders++
      trend.set(day, daily)
      revenuePaise += amount
      if (typeof row.snapshot !== 'string') continue
      const quote = JSON.parse(row.snapshot) as {
        deliveryPaise?: number; customer?: { city?: string; state?: string }
        lines?: { sku: string; name: string; quantity: number; totalPaise: number }[]
      }
      deliveryPaise += quote.deliveryPaise ?? 0
      if (quote.customer?.city) {
        const city = [quote.customer.city, quote.customer.state].filter(Boolean).join(', ')
        cities.set(city, (cities.get(city) ?? 0) + 1)
      }
      for (const line of quote.lines ?? []) {
        const productId = line.sku.split('-').slice(0, 2).join('-')
        const product = products.get(productId) ?? { label: line.name, count: 0, paise: 0 }
        product.count += line.quantity
        product.paise += line.totalPaise
        products.set(productId, product)
      }
    }
    return {
      revenuePaise, deliveryPaise, orderCount: rows.length,
      averagePaise: rows.length ? Math.round(revenuePaise / rows.length) : 0,
      trend: [...trend].sort(([a], [b]) => a.localeCompare(b)).map(([day, values]) => ({ day, ...values })),
      products: [...products].map(([id, product]) => ({ id, ...product }))
        .sort((a, b) => (rank === 'revenue' ? b.paise - a.paise : b.count - a.count) || a.label.localeCompare(b.label)).slice(0, 10),
      cities: [...cities].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)).slice(0, 10),
    }
  }
  return {
    find, findOrder, attach, resolve, report,
    customerHistory: {
      find(uid: string, id: string) {
        const row = customerOrderById.get(uid, id)
        return row ? customerOrder(row) : null
      },
      list(uid: string, anchor: HistoryAnchor | null) {
        const cutoff = anchor ? anchor.createdAt.getTime() + historyWindow : null
        return customerOrderPage.all(uid, cutoff, cutoff, cutoff, anchor?.id ?? null).map(customerOrder)
      },
    },
    archiveOrders: (reference: string | null, actor: string) =>
      Number(archive.run(new Date().toISOString(), actor, reference, reference).changes),
    create(owner: string, reference: string, quoteHash: string, quote: TestOrderQuote) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const created = insert.run(owner, reference, quoteHash, quote.totalPaise, Date.now() + 30 * 60_000).changes === 1
        if (created) saveQuote.run(reference, JSON.stringify(quote))
        db.exec('COMMIT')
        return created
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    orders: () => orders.all().map(row => ({
      reference: String(row.reference), amountPaise: Number(row.amount),
      providerOrderId: row.order_id, providerPaymentId: row.payment_id,
      createdAt: new Date(Number(row.expires_at) - 30 * 60_000).toISOString(),
      quote: typeof row.snapshot === 'string' ? JSON.parse(row.snapshot) : null,
    })),
  }
}

export function razorpayTestPayments(store: ReturnType<typeof testPaymentStore>, fail: Fail, request = fetch) {
  const key = process.env.RAZORPAY_KEY_ID ?? ''
  const secret = process.env.RAZORPAY_KEY_SECRET ?? ''
  const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET ?? ''
  const enabled = /^rzp_test_[A-Za-z0-9]+$/.test(key) && /\S/.test(secret) && !/^\*+$/.test(secret)
  const router = Router()
  const options = { limit: '8kb', inflate: false }
  router.use(['/payments', '/webhooks/razorpay'], (_req, res, next) => { res.set('Cache-Control', 'no-store'); next() })
  const describe = (row: Attempt) => ({
    reference: row.reference, orderId: row.order_id, keyId: key,
    amount: row.amount, currency: 'INR',
    status: (row.state === 'pending' || row.state === 'creating') && row.expires_at <= Date.now() ? 'expired' : row.state,
  })
  const provider = (path: string, body?: object) => requestRazorpay(request, key, secret, path, body)
  function applyPayment(row: Attempt, payment: { id: string; order_id: string; amount: number; currency: string; status: string }) {
    if (payment.order_id !== row.order_id || !paymentId.test(payment.id) || payment.status !== 'captured') return
    const state = payment.amount === row.amount && payment.currency === 'INR' && row.expires_at > Date.now() ? 'captured' : 'review'
    store.resolve.run(state, payment.id, row.reference)
  }
  router.get('/payments/test/status', (_req, res) => res.json({ data: { enabled } }))
  router.get('/payments/attempts/:reference/status', (req, res) => {
    const token = req.get('Idempotency-Key') ?? ''
    const row = enabled && capability.test(token) ? store.find.get(hash(token)) as Attempt | undefined : undefined
    if (!row || row.reference !== req.params.reference) return fail(res, 404, 'NOT_FOUND', 'Payment unavailable.')
    res.json({ data: describe(row) })
  })
  router.post('/payments/verify', json(options), async (req, res) => {
    const token = req.get('Idempotency-Key') ?? ''
    if (!enabled || !capability.test(token)) return fail(res, 404, 'NOT_FOUND', 'Payment unavailable.')
    const row = store.find.get(hash(token)) as Attempt | undefined
    const callback = req.body
    if (!row?.order_id || !callback || typeof callback.razorpay_payment_id !== 'string' || !paymentId.test(callback.razorpay_payment_id) ||
      callback.razorpay_order_id !== row.order_id ||
      !verifiesRazorpaySignature(secret, row.order_id + '|' + callback.razorpay_payment_id, callback.razorpay_signature)) {
      return fail(res, 400, 'INVALID_PAYMENT', 'Payment verification failed.')
    }
    try {
      if (row.state === 'pending') {
        const payment = await provider('payments/' + callback.razorpay_payment_id)
        if (payment.id === callback.razorpay_payment_id) applyPayment(row, payment)
      }
      res.json({ data: describe(store.find.get(hash(token)) as Attempt) })
    } catch {
      fail(res, 503, 'PAYMENT_CHECK_UNAVAILABLE', 'Could not check the payment. Its status is pending.')
    }
  })
  router.post('/webhooks/razorpay', raw({ limit: '64kb', type: 'application/json', inflate: false }), (req, res) => {
    if (!enabled || !webhookSecret) return fail(res, 404, 'NOT_FOUND', 'Webhook unavailable.')
    if (!Buffer.isBuffer(req.body) || !verifiesRazorpaySignature(webhookSecret, req.body, req.get('X-Razorpay-Signature'))) {
      return fail(res, 400, 'INVALID_SIGNATURE', 'Invalid webhook signature.')
    }
    let event
    try { event = JSON.parse(req.body.toString('utf8')) } catch {
      return fail(res, 400, 'INVALID_INPUT', 'Invalid webhook body.')
    }
    const payment = event?.payload?.payment?.entity
    if (event?.event === 'payment.captured' && payment && typeof payment.order_id === 'string' && orderId.test(payment.order_id)) {
      const row = store.findOrder.get(payment.order_id) as Attempt | undefined
      if (!row) return fail(res, 503, 'PAYMENT_NOT_READY', 'The payment has not been recorded yet.')
      applyPayment(row, payment)
    }
    res.sendStatus(204)
  })
  const bodyError: ErrorRequestHandler = (err, _req, res, next) => {
    if ([400, 413, 415].includes(err.status)) fail(res, err.status, 'INVALID_INPUT', 'Invalid payment request body.')
    else next(err)
  }
  router.use(bodyError)
  return {
    router,
    async begin(token: string, quote: TestOrderQuote, res: Response) {
      if (!enabled) return fail(res, 503, 'TEST_PAYMENT_UNAVAILABLE', 'Online payment is not available right now. Please try again later.')
      if (!capability.test(token)) return fail(res, 400, 'INVALID_REQUEST_KEY', 'Use a random UUID as the Idempotency-Key.')
      const owner = hash(token)
      const quoteHash = hash(JSON.stringify(quote))
      const reference = randomUUID()
      const created = store.create(owner, reference, quoteHash, quote)
      if (!created) {
        const row = store.find.get(owner) as Attempt
        if (row.quote_hash !== quoteHash) return fail(res, 409, 'CHECKOUT_CHANGED', 'Start a new checkout when order details change.')
        if (!row.order_id) return fail(res, 409, 'PAYMENT_NOT_READY', 'The provider order is still unconfirmed.')
        return res.json({ data: describe(row) })
      }
      try {
        const order = await provider('orders', { amount: quote.totalPaise, currency: 'INR', receipt: reference })
        if (typeof order.id !== 'string' || !orderId.test(order.id) || order.amount !== quote.totalPaise || order.currency !== 'INR' || order.receipt !== reference) {
          throw new Error('Invalid provider order')
        }
        store.attach.run(order.id, reference)
        res.status(201).json({ data: describe(store.find.get(owner) as Attempt) })
      } catch {
        fail(res, 503, 'PAYMENT_START_UNAVAILABLE', 'The payment could not be started. Please try again.')
      }
    },
  }
}
