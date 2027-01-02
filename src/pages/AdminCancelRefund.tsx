import { useEffect, useId, useRef, useState } from 'react'
import { REFUND_BUSINESS_DAYS, suggestedRefund, type CancelledBy } from '../../shared/cancelRule'
import { internationalPhone } from '../../shared/storeLocation'
import type { AdminOrderStageFields, AdminRefund, RefundRequest } from '../../shared/orderStages'
import { paidToCourier } from '../data/courier'
import { decimalOnly } from '../data/numberInput'
import { formatPrice } from '../data/storefront'
import { mailComing, mailed, type OrderEmails } from './AdminCourierCharge'
import { authWrite } from './PostgresCheckoutPayment'
import './AdminCourierCharge.css'
import './AdminCancelRefund.css'

// Cancel a paid order, or send money back, from its card (docs/cancel-and-code-owners-spec.md). The server decides
// everything; the numbers here only fill the form.

export type CancelRefundOrder = Pick<Partial<AdminOrderStageFields>, 'cancel' | 'refunds'> & {
  reference: string; totalPaise: number; recipient?: string; contact?: string
  // The delivery part of totalPaise: it goes back in full, the fee is on the sweets only.
  quote?: { deliveryPaise?: number } | null
  whatsappMessages?: { allowed: { order_cancelled: boolean }; status: { order_cancelled?: string } }
  emails?: OrderEmails
  // The delivery charge, paid apart from the order: it goes back with a cancel or a full refund.
  deliveryChargeStatus?: 'NONE' | 'SENT' | 'PAID'; deliveryChargePaise?: number | null; courierRefundedAt?: string | null; sentAt?: string | null
}
export type Choice = CancelledBy | 'money'

const rupees = (paise: number) => formatPrice(paise / 100)
const day = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' })
const number = (id: string) => id.slice(0, 8).toUpperCase()

/** What has been asked back from the payment company and has not failed: the server's own sum. */
export const sentBack = (refunds: AdminRefund[]) => refunds.reduce((sum, refund) => sum + (refund.state === 'FAILED' ? 0 : refund.amountPaise), 0)

export const suggestedPaise = (choice: Choice, order: CancelRefundOrder) => choice === 'money' ? null
  : suggestedRefund({ paidPaise: order.totalPaise, deliveryPaise: order.quote?.deliveryPaise ?? 0, refundedPaise: sentBack(order.refunds ?? []), by: choice }).refundPaise

export const parseRupees = (text: string) => /^\d{1,7}(\.\d{0,2})?$/.test(text) ? Math.round(Number(text) * 100) : null

/** Why the typed amount can't be sent, or ''. left: what was paid and not yet sent back. */
export function amountProblem(choice: Choice, paise: number | null, left: number) {
  if (paise === null) return 'Enter the amount in rupees.'
  if (paise > left) return `Only ${rupees(left)} is left to send back.`
  return choice === 'money' && !paise ? 'Enter an amount above ₹0.' : ''
}

/** The paid delivery charge, and whether this cancel or refund sends it back (the server's rule). Null: nothing to say. */
export function chargeBack(choice: Choice, order: CancelRefundOrder, amountPaise: number | null) {
  if (order.deliveryChargeStatus !== 'PAID' || !order.deliveryChargePaise || order.courierRefundedAt) return null
  const full = amountPaise !== null && amountPaise >= order.totalPaise - sentBack(order.refunds ?? [])
  // Only money back, and the order goes on: the charge goes with the whole amount only.
  if (choice === 'money' && !(full && amountPaise)) return null
  return { paise: order.deliveryChargePaise, goes: full || choice === 'shop' || !order.sentAt }
}
export const chargeLine = ({ paise, goes }: { paise: number; goes: boolean }) => goes
  ? `The delivery charge of ${rupees(paise)} goes back too, all of it.`
  : `The parcel is already sent: the delivery charge of ${rupees(paise)} stays with you.`

/** Said once the server answered. The delivery charge's own result shows on the card, which is read again. */
export function refundWords(by: Choice, refund: AdminRefund | null, back: ReturnType<typeof chargeBack>) {
  const charge = back?.goes ? `the delivery charge of ${rupees(back.paise)}` : ''
  const money = refund?.state === 'FAILED' ? 'The money did not go back.'
    : refund && charge ? `${rupees(refund.amountPaise)} and ${charge} are on their way back.`
      : refund ? `${rupees(refund.amountPaise)} is on its way back.`
        : charge ? `T${charge.slice(1)} is on its way back.` : ''
  return [by === 'money' ? '' : 'Order cancelled.', money].filter(Boolean).join(' ')
}

export function confirmText(choice: Choice, id: string, paise: number) {
  const back = paise ? `send ${rupees(paise)} back to the customer` : 'send no money back'
  return choice === 'money' ? `Send ${rupees(paise)} back to the customer? Order ${number(id)} goes on. You can’t undo this.`
    : `Cancel order ${number(id)} and ${back}? You can’t undo this.`
}

export const refundRequest = (orderId: string, choice: Choice, amountPaise: number): RefundRequest => ({
  orderId, amountPaise, reason: choice === 'customer' ? 'CUSTOMER_REQUEST' : 'ORDER_ISSUE', ...(choice !== 'money' && { cancel: choice }),
})

/** The WhatsApp chat with the buyer about their cancelled order, sent from the shop's own phone. Null without a number. */
export function cancelledChat({ reference, recipient = '', contact = '', totalPaise }: CancelRefundOrder, keptPaise: number, refundPaise: number) {
  const digits = contact.replace(/\D/g, '')
  if (!digits) return null
  const text = [`Hello ${recipient.trim().split(/\s+/)[0] || 'there'}, your Sri Kanagadhara Sweets order ${number(reference)} is cancelled.`,
    `You paid ${rupees(totalPaise)}.`,
    keptPaise ? `Cancellation fee ${rupees(keptPaise)}.` : '',
    refundPaise ? `We send ${rupees(refundPaise)} back to the account or card you paid with, within ${REFUND_BUSINESS_DAYS} business days.` : '',
  ].filter(Boolean).join(' ')
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`
}

export type ConfirmedOrder = Pick<Partial<AdminOrderStageFields>, 'stage' | 'sentAt' | 'cancel'> & {
  reference: string; totalPaise: number; recipient?: string; contact?: string
  quote?: { deliveryPaise?: number; slot?: { startsAt?: string }; lines?: { name: string; weight: string; quantity: number }[] } | null
  deliveryChargeStatus?: 'NONE' | 'SENT' | 'PAID'
  whatsappMessages?: { enabled: boolean; allowed: { order_confirmed: boolean }; status: { order_confirmed?: string } }
  emails?: OrderEmails
}

/**
 * The WhatsApp chat that tells the buyer their paid order is confirmed, sent from the shop's own phone. Null without a
 * number, once the order is sent or cancelled, when the server mails it, and when the automatic message has gone or can still go.
 */
export function confirmedChat({ reference, recipient = '', contact = '', totalPaise, quote, stage, sentAt, cancel, deliveryChargeStatus, whatsappMessages: auto, emails }: ConfirmedOrder) {
  const digits = contact.replace(/\D/g, '')
  // With automatic messages off, the server's "queued" means nothing: nothing will send it.
  const automatic = auto && (auto.status.order_confirmed === 'sent' || (auto.enabled && (auto.allowed.order_confirmed || auto.status.order_confirmed === 'queued')))
  if (!digits || automatic || mailed(emails, 'order_confirmed') || cancel || stage === 'cancelled' || sentAt) return null
  const lines = quote?.lines ?? []
  const items = lines.slice(0, 5).map(line => `${line.quantity} × ${line.name} (${line.weight})`).join(', ') + (lines.length > 5 ? ` and ${lines.length - 5} more` : '')
  const sendOn = new Date(quote?.slot?.startsAt || NaN)
  const text = [`Hello ${recipient.trim().split(/\s+/)[0] || 'there'}, thank you for your order at Sri Kanagadhara Sweets!`,
    `Your order ${number(reference)} is confirmed.`,
    `You paid ${rupees(totalPaise)}.`,
    lines.length ? `Your sweets: ${items}.` : '',
    Number.isNaN(sendOn.getTime()) ? '' : `We send them on ${day.format(sendOn)}.`,
    paidToCourier(quote?.deliveryPaise) && (deliveryChargeStatus ?? 'NONE') === 'NONE' ? 'The courier charge comes in a separate message with a payment link.' : '',
    `Questions? Call ${internationalPhone.replace(/^(\+91)(\d{5})/, '$1 $2 ')}. Thank you!`,
  ].filter(Boolean).join(' ')
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`
}

export function ConfirmedLink({ order }: { order: ConfirmedOrder }) {
  const chat = confirmedChat(order)
  // A plain box: on a phone it then stands above "Cancel and refund", as on the computer.
  return chat && <div>
    <a href={chat} className="ks-admin-edit ks-courier-link" target="_blank" rel="noopener noreferrer">Order confirmed on WhatsApp</a>
  </div>
}

/** "Cancelled on 29 December 2026. ₹800 is on its way back. You keep ₹200." */
export function cancelledText({ cancel, refunds = [] }: CancelRefundOrder) {
  const back = (cancel?.refundPaise ?? 0) - (cancel?.missingPaise ?? 0)
  const done = refunds.reduce((sum, refund) => sum + (refund.state === 'PROCESSED' ? refund.amountPaise : 0), 0) >= back
  return [cancel?.at ? `Cancelled on ${day.format(new Date(cancel.at))}.` : 'Cancelled.',
    back ? done ? `${rupees(back)} has been sent back.` : `${rupees(back)} is on its way back.` : cancel?.missingPaise ? '' : 'No money goes back.',
    cancel?.keptPaise ? `You keep ${rupees(cancel.keptPaise)}.` : ''].filter(Boolean).join(' ')
}

async function write(path: string, csrfToken: string, body?: RefundRequest, key?: string) {
  const response = await fetch(path, {
    method: 'POST', headers: authWrite(csrfToken, key ? { 'Idempotency-Key': key } : undefined), body: body && JSON.stringify(body),
  }).catch(() => null)
  const answer = await response?.json().catch(() => null)
  if (!response?.ok) throw new Error(answer?.error?.message ?? 'No answer from the shop server. Press the button again: the money is not sent twice.')
  return (answer?.data ?? null) as AdminRefund | null
}

const CHOICES: [Choice, string][] = [
  ['customer', 'The customer asked to cancel'], ['shop', 'Our shop cancels'], ['money', 'Only send money back, the order goes on'],
]

export function AdminCancelRefund({ order, csrfToken, changed, startOpen = false }: {
  order: CancelRefundOrder; csrfToken: string; changed: () => void; startOpen?: boolean
}) {
  const id = useId()
  const [open, setOpen] = useState(startOpen)
  const [choice, setChoice] = useState<Choice>('customer')
  // Null until the admin types: the box then shows the rule's amount.
  const [typed, setTyped] = useState<string | null>(null)
  // The amount the second step named; it is the amount sent.
  const [asking, setAsking] = useState<number | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  // Cancelled here with money going back: the server mails that, but has no row yet when the list is read again.
  const [mailing, setMailing] = useState(false)
  // One key per request, kept until the server answers well, so a second press never sends the money twice.
  const keys = useRef(new Map<string, string>())
  const question = useRef<HTMLParagraphElement>(null)
  const result = useRef<HTMLParagraphElement>(null)
  useEffect(() => { if (asking !== null) question.current?.focus() }, [asking])
  useEffect(() => { if (status) result.current?.focus() }, [status])

  const { cancel, refunds = [] } = order
  const left = order.totalPaise - sentBack(refunds)
  const suggestion = suggestedPaise(choice, order)
  const text = typed ?? (suggestion === null ? '' : String(suggestion / 100))
  const paise = parseRupees(text)
  const problem = amountProblem(choice, paise, left)
  const back = problem ? null : chargeBack(choice, order, paise)
  const askedBack = asking === null ? null : chargeBack(choice, order, asking)
  const waiting = refunds.filter(refund => refund.state === 'UNCONFIRMED' || refund.state === 'PENDING')

  async function run(action: () => Promise<string>) {
    if (pending) return
    setPending(true); setError(''); setStatus('')
    try { setStatus(await action()); changed() }
    // The card reads the order again: a refused request often means it changed in the meantime.
    catch (err) { setError(err instanceof Error ? err.message : 'The refund could not be started.'); setAsking(null); changed() }
    finally { setPending(false) }
  }
  const send = (by: Choice, amountPaise: number) => run(async () => {
    const body = refundRequest(order.reference, by, amountPaise)
    const back = chargeBack(by, order, amountPaise)
    const intent = JSON.stringify(body)
    const key = keys.current.get(intent) ?? crypto.randomUUID()
    keys.current.set(intent, key)
    const refund = await write('/api/v1/admin/refunds', csrfToken, body, key)
    keys.current.delete(intent)
    if (by !== 'money' && refund && refund.state !== 'FAILED') setMailing(true)
    setOpen(false); setAsking(null); setTyped(null)
    return refundWords(by, refund, back)
  })
  const check = () => run(async () => {
    const checked = await Promise.all(waiting.map(refund => write(`/api/v1/admin/refunds/${refund.id}/check`, csrfToken)))
    return checked.every(refund => refund?.state === 'PROCESSED') ? 'The money has been sent back.'
      : checked.some(refund => refund?.state === 'FAILED') ? 'The money did not go back.' : 'Still on its way. Check again later.'
  })

  const kept = cancel?.keptPaise ?? 0
  const chat = cancel && cancelledChat(order, kept, cancel.refundPaise ?? 0)
  // With automatic messages able to send it, the WhatsApp panel above has its own button.
  const automatic = order.whatsappMessages && (order.whatsappMessages.allowed.order_cancelled || ['queued', 'sent'].includes(order.whatsappMessages.status.order_cancelled ?? ''))
  const lastFailed = !cancel && refunds.at(-1)?.state === 'FAILED' ? refunds.at(-1) : undefined

  return <section className="ks-admin-courier ks-admin-refund" aria-label="Cancel and refund">
    <div className="ks-courier-head"><strong>{cancel ? 'Cancelled order' : 'Cancel and refund'}</strong></div>
    {cancel && <p>{cancelledText(order)}</p>}
    {cancel?.missingPaise ? <div className="ks-refund-missing">
      <p role="alert"><strong>The money did not go back.</strong> {rupees(cancel.missingPaise)} is still owed to the customer.</p>
      <button type="button" className="ks-admin-primary ks-courier-send" disabled={pending} onClick={() => void send('money', cancel.missingPaise!)}>Try again</button>
    </div> : null}
    {lastFailed && <p className="ks-courier-error" role="alert">The money did not go back: a refund of {rupees(lastFailed.amountPaise)} failed.</p>}
    {!cancel && !open && <>
      {sentBack(refunds) > 0 && <p>Already sent back {rupees(sentBack(refunds))} of {rupees(order.totalPaise)}.</p>}
      <button type="button" className="ks-admin-edit ks-courier-link" onClick={() => { setOpen(true); setStatus('') }}>Cancel or send money back</button>
    </>}
    {!cancel && open && <>
      <p>Customer paid {rupees(order.totalPaise)}. Already sent back {rupees(sentBack(refunds))}.</p>
      <fieldset className="ks-refund-choices" disabled={pending || asking !== null}>
        <legend>What happens?</legend>
        {CHOICES.map(([value, label]) => <label key={value}>
          <input type="radio" name={id + 'choice'} value={value} checked={choice === value} onChange={() => { setChoice(value); setTyped(null) }} />{label}
        </label>)}
      </fieldset>
      {choice === 'customer' && <p className="ks-field-hint">Did the customer say no to the delivery charge? Then choose “Our shop cancels”: all the money goes back.</p>}
      <div className="ks-courier-field">
        <label htmlFor={id}>Send back (₹)</label>
        <div className="ks-courier-input"><span aria-hidden="true">₹</span>
          <input id={id} className="ks-control" name="refund-rupees" inputMode="decimal" value={text} disabled={pending || asking !== null}
            aria-describedby={id + 'keep'} onChange={event => setTyped(decimalOnly(event.target.value, 2, 10))} /></div>
      </div>
      <p id={id + 'keep'} className="ks-courier-total" data-ready={problem ? 'no' : 'yes'} aria-live="polite">
        {problem || (choice === 'money' ? `${rupees(left - paise!)} of the payment stays with the shop.` : `You keep ${rupees(left - paise!)}.`)}
        {back && <span className="ks-refund-charge">{chargeLine(back)}</span>}</p>
      <p className="ks-field-hint">First check that the request came from the phone number on the order.</p>
      {asking === null ? <div className="ks-courier-actions">
        <button type="button" className="ks-admin-primary ks-courier-send" disabled={Boolean(problem)} onClick={() => setAsking(paise)}>Continue</button>
        <button type="button" className="ks-admin-edit ks-courier-link" onClick={() => { setOpen(false); setTyped(null); setError('') }}>Close</button>
      </div> : <div className="ks-refund-confirm" role="group" aria-labelledby={id + 'question'}>
        <p id={id + 'question'} ref={question} tabIndex={-1}><strong>{confirmText(choice, order.reference, asking)}{askedBack && ' ' + chargeLine(askedBack)}</strong></p>
        <div className="ks-courier-actions">
          <button type="button" className="ks-admin-primary ks-courier-send" disabled={pending} aria-busy={pending} onClick={() => void send(choice, asking)}>
            {pending ? 'Sending…' : choice === 'money' ? 'Yes, send the money' : 'Yes, cancel the order'}</button>
          <button type="button" className="ks-admin-edit ks-courier-link" disabled={pending} onClick={() => setAsking(null)}>Go back</button>
        </div>
      </div>}
    </>}
    {status && <p role="status" ref={result} tabIndex={-1}><strong>{status}</strong></p>}
    <div className="ks-courier-actions">
      {waiting.length > 0 && <button type="button" className="ks-admin-edit ks-courier-link" disabled={pending} onClick={() => void check()}>Check again</button>}
      {chat && !automatic && !(mailing ? mailComing(order.emails, 'order_cancelled') : mailed(order.emails, 'order_cancelled')) && <a href={chat} className="ks-admin-edit ks-courier-link" target="_blank" rel="noopener noreferrer">Tell the customer on WhatsApp</a>}
    </div>
    {error && <p role="alert" className="ks-courier-error">{error}</p>}
  </section>
}
