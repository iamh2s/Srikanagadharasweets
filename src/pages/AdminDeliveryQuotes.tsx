import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { adminPath } from '../data/adminRoute'
import { formatPrice } from '../data/storefront'
import { Field } from '../components/Field'
import { reportFieldError } from '../data/formValidation'
import { decimalOnly } from '../data/numberInput'
import { rupeesToPaise } from './AdminDeliveryZones'
import { authWrite } from './PostgresCheckoutPayment'
import { chargeLine, orderNumber, quoteTime, safePayUrl, type EndedCharge } from './QuoteOrders'

// The admin's "Delivery quotes" panel (docs/delivery-quotes-spec.md §9, §10). The server computes every total and has the last word.

type Item = { name: string; weight: number | null; quantity: number }
type Quote = { deliveryPaise: number; totalPaise: number; payUrl: string; expireBy: string; sendText: string; notified: boolean }
export type WaitingOrder = {
  orderId: string; quoteVersion: number; quoteState: string; createdAt: string; deadline: string; buyerFirstName: string | null
  city: string | null; pincode: string | null; zoneName: string | null; items: Item[]; subtotalPaise: number; quote: Quote | null
  /** R17: the order's coupon snapshot, when the server sends it. */
  discountPaise?: number; coupon?: { code: string; percentOff: number } | null
}
export type ReadyOrder = {
  orderId: string; paidAt: string; buyerFirstName: string | null; city: string | null; pincode: string | null; zoneName: string | null
  items: Item[]; totalPaise: number; dispatchDate: string
}
type Quotes = { counts: { waiting: number; readyToSend: number; toRefund: number }; waiting: WaitingOrder[]; readyToSend: ReadyOrder[] }
type SendChoice = 'SOON' | 'TOMORROW' | 'TWO_DAYS' | 'PICK'
type Draft = { charge: string; send: SendChoice; date: string }
type QuoteRequest = { deliveryPaise: number; send: { kind: 'SOON' } | { kind: 'DATE'; date: string }; version: number }

const rupees = (paise: number) => formatPrice(paise / 100)
const istDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' })
/** Today in IST as YYYY-MM-DD. */
export const todayIst = (now = Date.now()) => istDay.format(new Date(now))
const addDays = (day: string, days: number) => new Date(Date.parse(day + 'T00:00:00Z') + days * 86_400_000).toISOString().slice(0, 10)
const sends: [SendChoice, string][] = [['SOON', 'In 30 minutes'], ['TOMORROW', 'Tomorrow'], ['TWO_DAYS', 'In 2 days'], ['PICK', 'Pick a date']]

/** What to send for a quote, or the field to fix. A picked date runs from tomorrow up to 30 days ahead, in IST. */
export function quoteBody(order: WaitingOrder, draft: Draft, today: string): { body: QuoteRequest } | { field: 'charge' | 'date'; problem: string } {
  const deliveryPaise = rupeesToPaise(draft.charge)
  if (deliveryPaise == null) return { field: 'charge', problem: 'Enter a delivery charge from ₹0 to ₹5,000, such as 60 or 60.50.' }
  let date = draft.send === 'TOMORROW' ? addDays(today, 1) : draft.send === 'TWO_DAYS' ? addDays(today, 2) : draft.date
  if (draft.send === 'PICK' && !(/^\d{4}-\d{2}-\d{2}$/.test(date) && date >= addDays(today, 1) && date <= addDays(today, 30))) {
    return { field: 'date', problem: 'Pick a day from tomorrow up to 30 days ahead.' }
  }
  if (draft.send === 'SOON') date = ''
  return { body: { deliveryPaise, send: date ? { kind: 'DATE', date } : { kind: 'SOON' }, version: order.quoteVersion } }
}

/** An admin write: the server's code and message come back on a refusal, so the UI shows its text as it is. */
export async function adminPost<T>(path: string, body: unknown, csrfToken: string, idempotencyKey?: string): Promise<T> {
  const response = await fetch('/api/v1' + path, {
    method: 'POST', headers: authWrite(csrfToken, idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined), body: JSON.stringify(body),
  }).catch(() => null)
  const answer = await response?.json().catch(() => null)
  if (!response?.ok) throw Object.assign(new Error(answer?.error?.message ?? 'The shop’s server couldn’t be reached. Try again in a minute.'),
    { code: answer?.error?.code as string | undefined, status: response?.status ?? 0 })
  return answer?.data as T
}
const outcomes: Record<string, string> = {
  paid: 'Paid. The order is now under Paid, ready to send.', expired: 'The payment link expired.',
  waiting: 'Still waiting for the customer’s payment.', review: 'The payment was sent to payment review.',
}
/** The line for a "Check payment" answer; an expired link says what happened to any late payment (auditor U-2). */
export const checkedLine = ({ outcome, endedCharge }: { outcome: string; endedCharge?: EndedCharge }) =>
  [outcomes[outcome] ?? 'Checked.', outcome === 'expired' ? chargeLine(endedCharge, 'admin') : ''].filter(Boolean).join(' ')
/** The line after the shop cancels an order. */
export const cancelledLine = (id: string, { endedCharge }: { endedCharge?: EndedCharge }) =>
  [`Order ${orderNumber(id)} cancelled.`, chargeLine(endedCharge, 'admin')].filter(Boolean).join(' ')
const failure = (err: unknown) => err as Error & { code?: string; status?: number }

/** The preview total: sweets less the order's coupon, plus the typed charge. Display only; the server computes the real one. */
export const quotePreview = (order: WaitingOrder, deliveryPaise: number) => order.subtotalPaise - (order.discountPaise ?? 0) + deliveryPaise
const itemLine = (item: Item) => `${item.name}${item.weight ? ` · ${item.weight} g` : ''} × ${item.quantity}`
function OrderSummary({ order }: { order: Pick<WaitingOrder, 'orderId' | 'buyerFirstName' | 'city' | 'pincode' | 'zoneName' | 'items'> }) {
  return <>
    <p>{[order.buyerFirstName ?? 'Customer', order.city, order.pincode, order.zoneName && 'zone ' + order.zoneName].filter(Boolean).join(' · ')}</p>
    <ul>{order.items.map((item, index) => <li key={index}>{itemLine(item)}</li>)}</ul>
  </>
}

/** "N payments to refund", linking to Payment review, when there are any. */
export function RefundLine({ count }: { count: number }) {
  if (!count) return null
  return <p className="ks-admin-quote-refund"><Link to={adminPath + '/payments'}>{count} {count === 1 ? 'payment' : 'payments'} to refund</Link></p>
}

/** One order waiting for its delivery charge: the form, or the sent quote with its link. */
export function WaitingCard({ order, csrfToken, now, today, reload }: {
  order: WaitingOrder; csrfToken: string; now: number; today: string; reload: (orderId: string) => void
}) {
  const id = order.orderId
  const [draft, setDraft] = useState<Draft>({ charge: '', send: 'TOMORROW', date: '' })
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [cancelling, setCancelling] = useState(false)
  const [reason, setReason] = useState<'NOT_DELIVERABLE' | 'CUSTOMER_ASKED'>('NOT_DELIVERABLE')
  const [copied, setCopied] = useState('')
  const statusLine = useRef<HTMLParagraphElement>(null)
  const linkBox = useRef<HTMLInputElement>(null)
  // One Idempotency-Key per intent (version, charge and send): reused after a network error or a 502, new when anything changes.
  const intent = useRef<{ text: string; key: string } | null>(null)
  // Focus moves to the status line once it is on the page (the effect-after-commit pattern).
  const [announce, setAnnounce] = useState(0)
  useEffect(() => { if (announce) statusLine.current?.focus() }, [announce])
  const name = (field: string) => `quote-${id}-${field}`
  const quote = order.quote
  const payUrl = safePayUrl(quote?.payUrl)
  const showForm = !quote || editing
  const charge = rupeesToPaise(draft.charge)
  const soon = Date.parse(order.deadline) - now < 2 * 3_600_000
  const report = (text: string) => { setStatus(text); setAnnounce(value => value + 1) }

  function refused(err: unknown) {
    const { code, message } = failure(err)
    setError(message)
    // A changed card reloads and keeps the typed values; a gone card moves focus to the panel's status line.
    if (code && !['STOCK_UNAVAILABLE', 'QUOTE_IN_PROGRESS', 'PAYMENT_LINK_UNAVAILABLE', 'PAYMENT_UNCONFIRMED', 'NOTIFY_LIMIT', 'INVALID_INPUT'].includes(code)) reload(id)
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const result = quoteBody(order, draft, today)
    if ('problem' in result) return reportFieldError(event.currentTarget, name(result.field), result.problem)
    const text = JSON.stringify(result.body)
    if (intent.current?.text !== text) intent.current = { text, key: crypto.randomUUID() }
    setBusy(true)
    setError('')
    try {
      const sent = await adminPost<{ notified: boolean; totalPaise: number; sendText: string }>('/admin/delivery-quotes/' + id, result.body, csrfToken, intent.current.key)
      intent.current = null
      setEditing(false)
      report(`Sent the total of ${rupees(sent.totalPaise)}. The order goes out ${sent.sendText}. ` + (sent.notified ? 'The link reached the customer.' : 'The link hasn’t reached the customer yet: use Send again.'))
      reload(id)
    } catch (err) {
      // A refusal is final for this intent; a lost answer or a 502 keeps the key for the retry.
      const { status: code } = failure(err)
      if (code && code !== 502) intent.current = null
      refused(err)
    } finally { setBusy(false) }
  }

  async function act(path: string, body: unknown, done: (data: never) => string) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const data = await adminPost<never>('/admin/delivery-quotes/' + id + path, body, csrfToken)
      report(done(data))
      reload(id)
    } catch (err) { refused(err) } finally { setBusy(false) }
  }

  async function copy() {
    try { await navigator.clipboard.writeText(quote!.payUrl); setCopied('Link copied.') }
    catch { linkBox.current?.select(); setCopied('Copy the selected link with Ctrl+C, or long-press it on a phone.') }
  }

  return <article className="ks-admin-quote" aria-labelledby={name('title')}>
    <div className="ks-admin-zone-head">
      <h3 id={name('title')}>Order {orderNumber(id)}</h3>
      <span className="ks-admin-pill">Quote by {quoteTime(order.deadline)}{soon && <> · <b>Soon</b></>}</span>
    </div>
    <OrderSummary order={order} />
    <p>Sweets {rupees(order.subtotalPaise)}</p>
    {order.coupon && <p>Coupon {order.coupon.code} ({order.coupon.percentOff}% off sweets) −{rupees(order.discountPaise ?? 0)}</p>}
    {quote && payUrl && <div className="ks-admin-quote-sent">
      <p>Delivery {rupees(quote.deliveryPaise)} · Total {rupees(quote.totalPaise)} · goes out {quote.sendText}</p>
      <Field label="Payment link">
        <input ref={linkBox} name={name('link')} readOnly value={payUrl} onFocus={event => event.currentTarget.select()} />
      </Field>
      <button type="button" className="ks-admin-edit" onClick={() => void copy()}>Copy<span className="sr-only"> the payment link</span></button>
      <p role="status">{copied}</p>
      <p>Valid until {quoteTime(quote.expireBy)}</p>
      {quote.notified ? <p>The link reached the customer.</p> : <>
        <p>Not sent yet: the link hasn’t reached the customer by SMS or email.</p>
        <button type="button" className="ks-admin-edit" disabled={busy}
          onClick={() => void act('/notify', { version: order.quoteVersion }, (data: { sms: boolean; email: boolean }) =>
            data.sms || data.email ? `Sent again${data.sms ? ' by SMS' : ''}${data.sms && data.email ? ' and' : ''}${data.email ? ' by email' : ''}.` : 'The link couldn’t be sent. Copy it and send it yourself.')}>Send again</button>
      </>}
      <div className="ks-admin-record-actions">
        <button type="button" className="ks-admin-primary" disabled={busy}
          onClick={() => void act('/check', {}, (data: { outcome: string; endedCharge?: EndedCharge }) => checkedLine(data))}>Check payment</button>
        {!editing && <button type="button" className="ks-admin-edit" disabled={busy} onClick={() => setEditing(true)}>Change charge</button>}
        {!cancelling && <button type="button" className="ks-admin-edit" disabled={busy} onClick={() => setCancelling(true)}>Cancel order</button>}
      </div>
    </div>}
    {quote && !payUrl && <p>The payment link isn’t shown because it isn’t a secure https link. Check payment, or send the total again.</p>}
    {!quote && order.quoteState === 'QUOTED' && <p>No active payment link. Send the total again.</p>}
    {cancelling && <fieldset className="ks-admin-choices" disabled={busy}>
      <legend>Why cancel order {orderNumber(id)}?</legend>
      {([['NOT_DELIVERABLE', 'The shop can’t deliver to this address'], ['CUSTOMER_ASKED', 'The customer asked to cancel']] as const).map(([value, label]) =>
        <label key={value}><input type="radio" name={name('reason')} value={value} checked={reason === value} onChange={() => setReason(value)} /><span>{label}</span></label>)}
      <div className="ks-admin-record-actions">
        <button type="button" className="ks-admin-primary" onClick={() => void act('/cancel', { version: order.quoteVersion, reason }, (data: { endedCharge?: EndedCharge } | null) => cancelledLine(id, data ?? {}))}>Cancel this order</button>
        <button type="button" className="ks-admin-edit" onClick={() => setCancelling(false)}>Keep the order</button>
      </div>
    </fieldset>}
    {!quote && !cancelling && <button type="button" className="ks-admin-edit" disabled={busy} onClick={() => setCancelling(true)}>Cancel order</button>}
    {showForm && <form className="ks-form ks-admin-zone-fields" onSubmit={event => void send(event)} noValidate>
      <Field label="Delivery charge (₹)">
        <input name={name('charge')} inputMode="decimal" autoComplete="off" value={draft.charge} disabled={busy}
          onChange={event => setDraft(current => ({ ...current, charge: decimalOnly(event.target.value) }))} />
      </Field>
      <fieldset className="ks-admin-choices" disabled={busy}>
        <legend>Send</legend>
        {sends.map(([value, label]) => <label key={value}>
          <input type="radio" name={name('send')} value={value} checked={draft.send === value} onChange={() => setDraft(current => ({ ...current, send: value }))} /><span>{label}</span>
        </label>)}
      </fieldset>
      {draft.send === 'PICK' && <Field label="Send on">
        <input type="date" name={name('date')} min={addDays(today, 1)} max={addDays(today, 30)} value={draft.date} disabled={busy}
          onChange={event => setDraft(current => ({ ...current, date: event.target.value }))} />
      </Field>}
      <p aria-live="polite">{typeof charge === 'number' ? `Total ${rupees(quotePreview(order, charge))}` : ''}</p>
      <button type="submit" className="ks-admin-primary" disabled={busy} aria-busy={busy}>Send total to customer<span className="sr-only">: order {orderNumber(id)}</span></button>
    </form>}
    <p className="ks-admin-status" role="status" ref={statusLine} tabIndex={-1}>{status}</p>
    {error && <p role="alert">{error}</p>}
  </article>
}

/** One paid order to send: optional courier and tracking number, and one button. No confirm (§9). */
export function ReadyCard({ order, csrfToken, sent }: { order: ReadyOrder; csrfToken: string; sent: (orderId: string, text: string) => void }) {
  const [courier, setCourier] = useState('')
  const [tracking, setTracking] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const number = orderNumber(order.orderId)
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await adminPost('/admin/orders/' + order.orderId + '/dispatch', { courier: courier.trim() || undefined, tracking: tracking.trim() || undefined }, csrfToken)
      sent(order.orderId, `Order ${number} marked as sent. The customer is told.`)
    } catch (err) { setError(failure(err).message) } finally { setBusy(false) }
  }
  return <form className="ks-form ks-admin-quote" aria-labelledby={`ready-${order.orderId}-title`} onSubmit={event => void submit(event)}>
    <div className="ks-admin-zone-head">
      <h3 id={`ready-${order.orderId}-title`}>Order {number}</h3>
      <span className="ks-admin-pill">Paid {quoteTime(order.paidAt)}</span>
    </div>
    <OrderSummary order={order} />
    <p>Total {rupees(order.totalPaise)}</p>
    <div className="ks-admin-zone-fields">
      <Field label="Courier (optional)"><input name="courier" maxLength={60} autoComplete="off" value={courier} disabled={busy} onChange={event => setCourier(event.target.value)} /></Field>
      <Field label="Tracking number (optional)"><input name="tracking" maxLength={60} autoComplete="off" value={tracking} disabled={busy} onChange={event => setTracking(event.target.value)} /></Field>
      <button type="submit" className="ks-admin-primary" disabled={busy} aria-busy={busy}>Mark as sent and tell the customer<span className="sr-only">: order {number}</span></button>
    </div>
    {error && <p role="alert">{error}</p>}
  </form>
}

/** The panel: orders waiting for their charge, then paid orders to send, each oldest first. */
export function DeliveryQuotesAdmin({ csrfToken, counted }: { csrfToken: string; counted?: (counts: Quotes['counts']) => void }) {
  const [quotes, setQuotes] = useState<Quotes | null>(null)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [status, setStatus] = useState('')
  const [announce, setAnnounce] = useState(0)
  const statusLine = useRef<HTMLParagraphElement>(null)
  // The order an action came from: if the reload no longer lists it as waiting, the panel says so and takes focus.
  const watched = useRef<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { if (announce) statusLine.current?.focus() }, [announce])
  useEffect(() => {
    const request = new AbortController()
    fetch('/api/v1/admin/delivery-quotes', { cache: 'no-store', signal: request.signal }).then(async response => {
      const body = await response.json().catch(() => null)
      if (!response.ok || !body?.data) throw new Error(body?.error?.message ?? 'The delivery quotes could not be loaded.')
      if (request.signal.aborted) return
      const data = body.data as Quotes
      setQuotes(data)
      setNow(Date.now())
      setError('')
      counted?.(data.counts)
      const gone = watched.current
      watched.current = null
      if (gone && !data.waiting.some(order => order.orderId === gone)) {
        setStatus(`Order ${orderNumber(gone)} is no longer waiting for a delivery charge: it was paid, cancelled or has expired.`)
        setAnnounce(value => value + 1)
      }
    }).catch(failed => { if (!request.signal.aborted) setError(failed instanceof Error ? failed.message : 'The delivery quotes could not be loaded.') })
    return () => request.abort()
  }, [reload, counted])
  const refresh = (orderId: string) => { watched.current = orderId; setReload(value => value + 1) }
  const today = todayIst(now)

  return <section className="ks-admin-panel" aria-labelledby="delivery-quotes-title">
    <div className="ks-admin-panel-title"><h2 id="delivery-quotes-title">Delivery quotes</h2>
      <button type="button" className="ks-admin-edit" onClick={() => setReload(value => value + 1)}>Refresh</button></div>
    <div className="ks-admin-zones">
      {quotes && <RefundLine count={quotes.counts.toRefund} />}
      <p className="ks-admin-status" role="status" ref={statusLine} tabIndex={-1}>{status}</p>
      {error && <p role="alert">{error}{' '}<button type="button" className="ks-admin-edit" onClick={() => setReload(value => value + 1)}>Try again</button></p>}
      {!quotes && !error && <p role="status">Loading the delivery quotes…</p>}
      {quotes && <>
        <h3>Waiting for the delivery charge ({quotes.counts.waiting})</h3>
        {!quotes.waiting.length && <p>No orders are waiting for a delivery charge.</p>}
        {/* Keyed by order, not version: a reload after a conflict keeps the typed values. */}
        <ol>{quotes.waiting.map(order => <li key={order.orderId}>
          <WaitingCard order={order} csrfToken={csrfToken} now={now} today={today} reload={refresh} />
        </li>)}</ol>
        <h3>Paid, ready to send ({quotes.counts.readyToSend})</h3>
        {!quotes.readyToSend.length && <p>No paid orders are waiting to be sent.</p>}
        <ol>{quotes.readyToSend.map(order => <li key={order.orderId}>
          <ReadyCard order={order} csrfToken={csrfToken} sent={(_, text) => { setStatus(text); setAnnounce(value => value + 1); setReload(value => value + 1) }} />
        </li>)}</ol>
      </>}
    </div>
  </section>
}
