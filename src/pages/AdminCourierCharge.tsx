import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { AdminRefund } from '../../shared/orderStages'
import { formatOfferPrice } from '../data/specialOfferClient'
import { storePhone } from '../data/storeContact'
import type { WhatsAppMessages } from './AdminWhatsAppPanel'
import './AdminCourierCharge.css'
import './AdminCancelRefund.css'

export type ChargeStatus = 'NONE' | 'SENT' | 'PAID'
/** The customer mails of an order. Missing: email is off or the customer has no address. */
export type OrderEmails = Partial<Record<'order_confirmed' | 'order_cancelled' | 'delivery_charge' | 'order_on_its_way', 'queued' | 'sent' | 'failed'>>
/** True while the server's mail of this one is waiting or gone, so nobody sends it by hand. */
export const mailed = (emails: OrderEmails | undefined, kind: keyof OrderEmails) => emails?.[kind] === 'queued' || emails?.[kind] === 'sent'
/** For what was done on this page a moment ago: the server has no row yet but is about to mail it, when email is on. */
export const mailComing = (emails: OrderEmails | undefined, kind: keyof OrderEmails) => Boolean(emails) && emails![kind] !== 'failed'
export type CourierOrder = {
  reference: string; recipient?: string; contact?: string
  deliveryChargeStatus?: ChargeStatus; deliveryChargePaise?: number | null; deliveryLinkUrl?: string | null
  quote?: { deliveryPaise?: number } | null; emails?: OrderEmails; deliveryPaidAt?: string | null
}

// The customer pays the courier's charge plus the 3% online payment fee, rounded up to the whole rupee (the server's rule; its answer is the one sent).
export function chargePreview(typed: string) {
  const text = typed.trim()
  const rupees = /^\d{1,4}$/.test(text) ? Number(text) : 0
  return rupees >= 1 && rupees <= 5000 ? { courierPaise: rupees * 100, amountPaise: Math.floor((rupees * 103 + 99) / 100) * 100 } : null
}
export const previewText = (preview: ReturnType<typeof chargePreview>) => preview
  ? `Customer pays ${formatOfferPrice(preview.amountPaise)} (courier ${formatOfferPrice(preview.courierPaise)} + 3% payment fee)`
  : 'Enter a whole rupee amount from ₹1 to ₹5,000.'

/** The server refuses a courier charge (409) until the sweets are paid and once the order is cancelled; a charge already paid still shows. */
export const courierPanelShows = (order: { orderStatus?: string; stage?: string; deliveryChargeStatus?: string; quote?: { deliveryPaise?: number } | null }) =>
  order.orderStatus === 'Paid' && order.deliveryChargeStatus !== undefined && (order.stage !== 'cancelled' || order.deliveryChargeStatus === 'PAID')
  // Delivery paid with the sweets: there is no courier link to send (409). One already sent still shows.
  && !(order.deliveryChargeStatus === 'NONE' && (order.quote?.deliveryPaise ?? 0) > 0)

const paidTime = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })
const refundDay = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' })

/** A paid delivery charge goes back by itself when the order is cancelled. When it is due and not back, this button sends it
 *  (a second press is harmless); once back, it says when. */
export function CourierRefund({ order, csrfToken, done }: {
  order: { reference: string; courierRefundDue?: boolean; courierRefundedAt?: string | null; deliveryChargePaise?: number | null
    courierRefundId?: string | null; courierRefundFailed?: boolean }
  csrfToken: string; done: (courierRefundedAt: string, courierRefundId: string | null) => void
}) {
  const [pending, setPending] = useState(false)
  const [pressed, setPressed] = useState(false)
  // The second step, like the other money buttons: nothing is sent before it.
  const [asking, setAsking] = useState(false)
  const [error, setError] = useState('')
  const question = useRef<HTMLParagraphElement>(null)
  const result = useRef<HTMLParagraphElement>(null)
  const amount = order.deliveryChargePaise ? formatOfferPrice(order.deliveryChargePaise) : ''
  const due = Boolean(order.courierRefundDue && amount)
  // The button goes away with the money: focus moves to what took its place.
  useEffect(() => { if (pressed && !due) result.current?.focus() }, [pressed, due])
  useEffect(() => { if (asking) question.current?.focus() }, [asking])
  async function send() {
    if (pending) return
    setPending(true); setError('')
    const response = await fetch(`/api/v1/admin/orders/${order.reference}/courier-refunded`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SKS-Auth': '1', 'X-CSRF-Token': csrfToken },
    }).catch(() => null)
    const answer = await response?.json().catch(() => null)
    const at = answer?.data?.courierRefundedAt
    if (response?.ok && typeof at === 'string') { setPressed(true); done(at, answer.data.courierRefundId ?? null) }
    else setError(answer?.error?.message ?? 'No answer from the shop server. Try again.')
    setPending(false)
  }
  if (!due) return order.courierRefundedAt && amount
    ? <p ref={result} tabIndex={-1} role="status">The delivery charge of {amount} was sent back on {refundDay.format(new Date(order.courierRefundedAt))}{order.courierRefundId ? ` (refund id ending ${order.courierRefundId.slice(-6)})` : ''}.</p> : null
  return <div className="ks-admin-courier">
    {order.courierRefundFailed && <p role="alert" className="ks-courier-error"><strong>The money did not go back.</strong></p>}
    {!asking ? <button type="button" className="ks-admin-primary ks-courier-send" onClick={() => setAsking(true)}>Send the delivery charge back: {amount}</button>
      : <div className="ks-refund-confirm" role="group" aria-labelledby={'courier-' + order.reference}>
        <p id={'courier-' + order.reference} ref={question} tabIndex={-1}><strong>Send {amount} back to the customer?</strong></p>
        <div className="ks-courier-actions">
          <button type="button" className="ks-admin-primary ks-courier-send" disabled={pending} aria-busy={pending} onClick={() => void send()}>
            {pending ? 'Sending…' : 'Yes, send it back'}</button>
          <button type="button" className="ks-admin-edit ks-courier-link" disabled={pending} onClick={() => { setAsking(false); setError('') }}>Go back</button>
        </div>
      </div>}
    {error && <p role="alert" className="ks-courier-error">{error}</p>}
  </div>
}

type SentChatOrder = { reference: string; recipient?: string; contact?: string }

/** The WhatsApp chat saying the parcel is on its way, sent from the shop's own phone. Null without a phone number.
 *  Offered when the server sends no message of its own, or could not send it. */
export function sentChat({ reference, recipient = '', contact = '' }: SentChatOrder, courier: string | null, tracking: string | null) {
  const digits = contact.replace(/\D/g, '')
  if (!digits) return null
  const phone = storePhone.replace(/\D/g, '')
  const text = [`Hello ${recipient.trim().split(/\s+/)[0] || 'there'}, your Sri Kanagadhara Sweets order ${reference.slice(0, 8).toUpperCase()} is on its way.`,
    courier && `Courier: ${courier}.`, tracking && `Tracking number: ${tracking}.`,
    `Questions? Call +91 ${phone.slice(0, 5)} ${phone.slice(5)}. Thank you!`].filter(Boolean).join(' ')
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`
}

export type SentAs = { at: string; courier: string | null; tracking: string | null }
type MarkedOrder = SentChatOrder & { whatsappMessages?: WhatsAppMessages; emails?: OrderEmails; deliveryChargeStatus?: ChargeStatus }

/** True when the server queued its own "on its way" message and messages are on, so nobody has to send one by hand. */
export const sendsItself = (messages?: WhatsAppMessages) => Boolean(messages?.enabled && ['queued', 'sent'].includes(messages.status.order_on_its_way ?? ''))

/** Marks the order sent. With messages on, it then reads the order again: only the server knows whether it queued its message.
 *  again: the order is sent already and only the e-mail goes once more. */
export async function markSent(order: MarkedOrder, courier: string, tracking: string, csrfToken: string, again = false) {
  const response = await fetch(`/api/v1/admin/orders/${order.reference}/dispatch`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SKS-Auth': '1', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ courier: courier.trim(), tracking: tracking.trim(), again: again || undefined }),
  }).catch(() => null)
  const answer = await response?.json().catch(() => null)
  const dispatch = answer?.data?.dispatch as SentAs | undefined
  if (!response?.ok || !dispatch) throw new Error(answer?.error?.message ?? 'Not saved. Try again.')
  if (again || !order.whatsappMessages?.enabled) return { dispatch }
  // If this read fails the hand button shows: better told twice than not at all.
  const fresh = await fetch(`/api/v1/admin/orders/${order.reference}`, { cache: 'no-store' }).then(read => read.ok ? read.json() : null).catch(() => null)
  const whatsappMessages = fresh?.data?.whatsappMessages as WhatsAppMessages | undefined
  return { dispatch, ...(whatsappMessages && { whatsappMessages }) }
}

/** What the card keeps after a send: the mail, if this order has one, is waiting to go. */
export const sentUpdate = (emails: OrderEmails | undefined, done: { dispatch: SentAs; whatsappMessages?: WhatsAppMessages }) =>
  ({ ...done, sentAt: done.dispatch.at, ...(emails && { emails: { ...emails, order_on_its_way: 'queued' as const } }) })

/** Every paisa of the order's own payment is back, or on its way. */
export const allMoneyBack = (order: { amountPaise?: number; refunds?: AdminRefund[] }) =>
  (order.refunds ?? []).reduce((sum, refund) => sum + (refund.state === 'FAILED' ? 0 : refund.amountPaise), 0) >= (order.amountPaise ?? Infinity)

/** "Send: order is on the way" on a paid order, asked twice because it can't be undone. Once sent it stays, to send the
 *  e-mail again. The shop tells the customer on WhatsApp itself when there is no e-mail, unless the server does. */
export function MarkSent({ order, csrfToken, changed, startOpen }: {
  order: MarkedOrder & Parameters<typeof courierPanelShows>[0] & { sentAt?: string | null; deliveredAt?: string | null; cancel?: object | null; dispatch?: SentAs | null; amountPaise?: number; refunds?: AdminRefund[] }
  csrfToken: string; startOpen?: boolean; changed: (sent: ReturnType<typeof sentUpdate>) => void
}) {
  const id = useId()
  // null until the button is first pressed, so that only "Go back" moves the focus to it.
  const [asking, setAsking] = useState<boolean | null>(startOpen ?? null)
  const [courier, setCourier] = useState(order.dispatch?.courier ?? '')
  const [tracking, setTracking] = useState(order.dispatch?.tracking ?? '')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [sent, setSent] = useState<(SentAs & { itself: boolean; again: boolean }) | null>(null)
  const question = useRef<HTMLParagraphElement>(null)
  const result = useRef<HTMLParagraphElement>(null)
  useEffect(() => { if (asking) question.current?.focus() }, [asking])
  useEffect(() => { if (sent) result.current?.focus() }, [sent])
  // Once sent, only an e-mail can go again. Nothing for an order that is delivered, cancelled or paid back in full.
  const canSend = !order.cancel && !order.deliveredAt && !allMoneyBack(order) && (!order.sentAt || Boolean(order.emails))
  // The box stays after its own send, to say what happened.
  if (!sent && !canSend) return null
  const again = Boolean(order.sentAt) && mailed(order.emails, 'order_on_its_way')
  // A charge still to be paid, or not even sent from the box next to the button, is said first: nobody sends by mistake.
  const warning = order.deliveryChargeStatus === 'SENT' ? 'The delivery charge is not paid yet. '
    : order.deliveryChargeStatus === 'NONE' && courierPanelShows(order) ? 'The delivery charge is not sent yet. ' : ''
  function open() {
    // A second send starts from what is stored; a first one keeps what was typed before "Go back".
    if (order.sentAt) { setCourier(order.dispatch?.courier ?? ''); setTracking(order.dispatch?.tracking ?? '') }
    setSent(null); setError(''); setAsking(true)
  }
  async function mark() {
    if (pending) return
    setPending(true); setError('')
    try {
      const resend = Boolean(order.sentAt)
      const done = await markSent(order, courier, tracking, csrfToken, resend)
      setSent({ ...done.dispatch, itself: sendsItself(done.whatsappMessages), again: resend })
      setAsking(null)
      changed(sentUpdate(order.emails, done))
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Not saved. Try again.') }
    setPending(false)
  }
  const byMail = mailComing(order.emails, 'order_on_its_way')
  const chat = sent && !sent.itself && !byMail && sentChat(order, sent.courier, sent.tracking)
  return <div className="ks-admin-courier ks-admin-refund">
    {sent && <>
      <p ref={result} tabIndex={-1} role="status">{sent.again ? 'The customer gets it by email in a minute.' : sent.itself ? 'Marked as sent. The customer gets a WhatsApp message by itself.' : byMail ? 'Marked as sent. The customer gets it by email in a minute.' : 'Marked as sent.'}</p>
      {chat && <a href={chat} className="ks-admin-edit ks-courier-link" target="_blank" rel="noopener noreferrer">Tell the customer on WhatsApp</a>}
    </>}
    {!canSend ? null : !asking ? <button type="button" className={order.sentAt ? 'ks-admin-edit ks-courier-link' : 'ks-admin-primary ks-courier-next'} autoFocus={asking === false} onClick={open}>
      {again ? 'Send again: order is on the way' : 'Send: order is on the way'}</button>
      : <div className="ks-refund-confirm" role="group" aria-labelledby={id + 'question'}>
        <p id={id + 'question'} ref={question} tabIndex={-1}><strong>{order.sentAt ? `Send the “on the way” email${again ? ' again' : ''}?`
          : warning + 'Is the parcel with the courier? You can’t undo this.'}</strong></p>
        {([['Courier', courier, setCourier], ['Tracking number', tracking, setTracking]] as const).map(([label, value, set]) => <label key={label} className="ks-courier-field">
          {label} (optional)<input className="ks-control" maxLength={60} autoComplete="off" value={value} disabled={pending} onChange={event => set(event.target.value)} /></label>)}
        <div className="ks-courier-actions">
          <button type="button" className="ks-admin-primary ks-courier-send" disabled={pending} aria-busy={pending} onClick={() => void mark()}>
            {pending ? 'Saving…' : 'Yes, send it'}</button>
          <button type="button" className="ks-admin-edit ks-courier-link" disabled={pending} onClick={() => { setAsking(false); setError('') }}>Go back</button>
        </div>
      </div>}
    {error && <p role="alert" className="ks-courier-error">{error}</p>}
  </div>
}

/** What the order list keeps after a send: the buyer's amount (as the server's list shows it after a reload), the status and the link. */
export const chargeUpdate = (data: { amountPaise: number; status: ChargeStatus; shortUrl: string }) =>
  ({ deliveryChargePaise: data.amountPaise, deliveryChargeStatus: data.status, deliveryLinkUrl: data.shortUrl })

/** The WhatsApp chat with the buyer, the message filled in with the server's amount and payment link. Null without a phone number. */
export function whatsappLink({ recipient = '', contact = '', id, amountPaise, shortUrl }: { recipient?: string; contact?: string; id: string; amountPaise: number; shortUrl: string }) {
  const digits = contact.replace(/\D/g, '')
  if (!digits) return null
  const first = recipient.trim().split(/\s+/)[0] || 'there'
  const text = `Hello ${first}, the courier charge for your Sri Kanagadhara Sweets order ${id.slice(0, 8).toUpperCase()} is ${formatOfferPrice(amountPaise)} (includes the 3% online payment fee). Please pay here: ${shortUrl}. We will send your sweets once it is paid. Thank you!`
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`
}

/** On an order: the admin types the courier's charge, and the customer gets it with a Razorpay link, by email or on WhatsApp. */
export function AdminCourierCharge({ order, csrfToken, changed, children }: {
  order: CourierOrder; csrfToken: string; children?: ReactNode
  changed: (update: { deliveryChargePaise: number; deliveryChargeStatus: ChargeStatus; deliveryLinkUrl: string }) => void
}) {
  const fieldId = useId()
  const [typed, setTyped] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [chat, setChat] = useState<string | null>(null)
  const [mailing, setMailing] = useState(false)
  const status = order.deliveryChargeStatus ?? 'NONE'
  const preview = chargePreview(typed)
  // Email is on but no mail of this link is waiting or gone: the hand message is there again, also when the page was opened again.
  const storedChat = order.emails && !mailed(order.emails, 'delivery_charge') && status === 'SENT' && order.deliveryChargePaise && order.deliveryLinkUrl
    ? whatsappLink({ recipient: order.recipient, contact: order.contact, id: order.reference, amountPaise: order.deliveryChargePaise, shortUrl: order.deliveryLinkUrl }) : null
  const handChat = mailing ? null : chat ?? storedChat

  async function send() {
    if (!preview || pending) return
    setPending(true); setError(''); setChat(null); setMailing(false)
    try {
      const response = await fetch(`/api/v1/admin/orders/${order.reference}/delivery-charge`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SKS-Auth': '1', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ courierRupees: preview.courierPaise / 100 }),
      })
      const body = await response.json().catch(() => null)
      const data = body?.data
      if (!response.ok || !data || typeof data.shortUrl !== 'string' || !Number.isSafeInteger(data.amountPaise)) throw new Error(body?.error?.message ?? 'The delivery charge could not be sent.')
      changed(chargeUpdate(data))
      if (order.emails) return setMailing(true)
      const url = whatsappLink({ recipient: order.recipient, contact: order.contact, id: order.reference, amountPaise: data.amountPaise, shortUrl: data.shortUrl })
      if (!url) throw new Error('The link is ready, but this order has no phone number to WhatsApp.')
      setChat(url)
      window.open(url, '_blank', 'noopener')
    } catch (err) { setError(err instanceof Error ? err.message : 'The delivery charge could not be sent.') }
    finally { setPending(false) }
  }

  return <section className="ks-admin-courier" aria-label="Courier charge">
    <div className="ks-courier-head">
      <strong>Delivery charge</strong>
      <span className="ks-courier-pill" data-state={status}><i aria-hidden="true" />{status === 'PAID' ? 'Paid ✓' : status === 'SENT' ? 'Not paid yet' : 'Not sent'}</span>
      {status !== 'PAID' && order.deliveryChargePaise ? <span className="ks-courier-paid">{`(customer pays ${formatOfferPrice(order.deliveryChargePaise)})`}</span> : null}
    </div>
    {/* Empty until paid, and always here: a screen reader reads what appears in it. */}
    <div className="ks-courier-news" role="status">{status === 'PAID' && <p className="ks-courier-success">
      <strong>✓ The customer has paid the delivery charge{order.deliveryChargePaise ? `: ${formatOfferPrice(order.deliveryChargePaise)}` : ''}</strong>
      {order.deliveryPaidAt && <span>{paidTime.format(new Date(order.deliveryPaidAt))} IST</span>}
    </p>}</div>
    {status === 'SENT' && <p className="ks-field-hint">When the customer pays, it shows here by itself.</p>}
    {status !== 'PAID' && <>
      <div className="ks-courier-field">
        <label htmlFor={fieldId}>Courier charge (₹)</label>
        <div className="ks-courier-input"><span aria-hidden="true">₹</span>
          <input id={fieldId} className="ks-control" name="courier-rupees" inputMode="numeric" maxLength={6} value={typed} disabled={pending}
            onChange={event => setTyped(event.target.value.replace(/\D/g, ''))} /></div>
      </div>
      <p className="ks-field-hint ks-courier-total" data-ready={preview ? 'yes' : 'no'} aria-live="polite">{previewText(preview)}</p>
      <div className="ks-courier-actions">
        <button type="button" className="ks-admin-primary ks-courier-send" disabled={!preview || pending} onClick={() => void send()}>{order.emails ? 'Send the delivery charge' : 'Delivery charge on WhatsApp'}</button>
        {status === 'SENT' && order.deliveryLinkUrl && <a href={order.deliveryLinkUrl} className="ks-admin-edit ks-courier-link" target="_blank" rel="noopener noreferrer">Payment link</a>}
      </div>
      {mailing && <p role="status">The customer gets it by email in a minute.</p>}
      {handChat && <p><a href={handChat} className="ks-admin-edit ks-courier-link" target="_blank" rel="noopener noreferrer">Open WhatsApp</a></p>}
      {error && <p role="alert" className="ks-courier-error">{error}</p>}
    </>}
    {children}
  </section>
}
