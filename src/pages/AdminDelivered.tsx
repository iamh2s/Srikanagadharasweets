import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { OrderShare } from '../../shared/codeGift'
import type { AdminRefund } from '../../shared/orderStages'
import { formatOfferPrice } from '../data/specialOfferClient'
import { allMoneyBack } from './AdminCourierCharge'
import './AdminCourierCharge.css'

/** The times of the code that works now, never the code itself. */
export type DeliveryCodeTimes = { sentAt: string; expiresAt: string }
type DeliveredUpdate = { stage?: 'delivered'; deliveredAt?: string; deliveryCode: DeliveryCodeTimes | null }

const clock = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' })
const time = (iso: string) => clock.format(new Date(iso))

/** "Order delivered" (owner, 2 Jan 2027): a press emails the customer a code, and the code they tell the shop confirms the delivery.
 *  The commission of a code's person can be paid only after that. */
export function ConfirmDelivery({ order, csrfToken, changed }: {
  order: { reference: string; stage?: string; sentAt?: string | null; deliveredAt?: string | null; deliveryCode?: DeliveryCodeTimes | null
    cancel?: object | null; amountPaise?: number; refunds?: AdminRefund[]; couponShare?: OrderShare | null }
  csrfToken: string; changed: (update: DeliveredUpdate) => void
}) {
  const [typed, setTyped] = useState('')
  const [pending, setPending] = useState<'' | 'send' | 'confirm'>('')
  const [error, setError] = useState('')
  const [done, setDone] = useState(0)
  const result = useRef<HTMLParagraphElement>(null)
  useEffect(() => { if (done) result.current?.focus() }, [done])
  const { deliveredAt, deliveryCode } = order
  if (!order.sentAt || order.cancel || order.stage === 'cancelled' || (!deliveredAt && allMoneyBack(order))) return null
  const share = order.couponShare && order.couponShare.sharePaise > 0 ? `${order.couponShare.name}’s commission of ${formatOfferPrice(order.couponShare.sharePaise)}` : ''

  async function ask(step: 'send' | 'confirm', path: string, body: object) {
    if (pending) return
    setPending(step); setError('')
    const response = await fetch(`/api/v1/admin/orders/${order.reference}/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SKS-Auth': '1', 'X-CSRF-Token': csrfToken }, body: JSON.stringify(body),
    }).catch(() => null)
    const answer = await response?.json().catch(() => null)
    setPending('')
    if (response?.ok && answer?.data) { setTyped(''); setDone(count => count + 1); return answer.data }
    setError(answer?.error?.message ?? 'No answer from the shop server. Try again.')
    // No code works any more: the first button is back.
    if (['MAIL_NOT_SENT', 'CODE_EXPIRED', 'TOO_MANY_TRIES'].includes(answer?.error?.code)) changed({ deliveryCode: null })
  }
  async function send() {
    const sent: DeliveryCodeTimes | undefined = await ask('send', 'delivery-code', {})
    if (sent) changed({ deliveryCode: sent })
  }
  async function confirm(event: FormEvent) {
    event.preventDefault()
    const saved: { deliveredAt: string } | undefined = await ask('confirm', 'delivered', { code: typed })
    if (saved) changed({ stage: 'delivered', deliveredAt: saved.deliveredAt, deliveryCode: null })
  }

  if (deliveredAt) return <div className="ks-admin-courier">
    <p ref={result} tabIndex={-1} role="status" className="ks-courier-success"><strong>✓ Delivered</strong><span>{time(deliveredAt)} IST{share && `. ${share} is now in “To pay”.`}</span></p>
  </div>
  return <section className="ks-admin-courier" aria-label="Delivery confirmation">
    <p ref={result} tabIndex={-1} role="status" className={deliveryCode ? 'ks-courier-success' : 'ks-courier-news'}>{deliveryCode && <>
      <strong>✓ Code sent to the customer’s email</strong><span>{time(deliveryCode.sentAt)} IST. Call the customer and ask for the code.</span></>}</p>
    {/* aria-disabled, not disabled: the pressed button keeps the focus. When an error takes the form away, the button gets it. */}
    {!deliveryCode ? <>
      <button type="button" className="ks-admin-primary ks-courier-next" autoFocus={error !== ''} aria-disabled={pending !== ''} aria-busy={pending === 'send'} onClick={() => void send()}>
        {pending === 'send' ? 'Sending the code…' : 'Order delivered'}</button>
      <p className="ks-field-hint">The customer gets a code by email. Type it here to confirm the delivery.</p>
    </> : <form className="ks-courier-form" onSubmit={event => void confirm(event)}>
      <label className="ks-courier-field">Code from the customer<input className="ks-control" name="delivery-code" inputMode="numeric" autoComplete="off" maxLength={7}
        value={typed} readOnly={pending !== ''} onChange={event => setTyped(event.target.value.replace(/\D/g, '').slice(0, 6))} /></label>
      <div className="ks-courier-actions">
        <button type="submit" className="ks-admin-primary ks-courier-send" disabled={typed.length !== 6} aria-disabled={pending !== ''} aria-busy={pending === 'confirm'}>
          {pending === 'confirm' ? 'Checking…' : 'Confirm delivery'}</button>
        <button type="button" className="ks-admin-edit ks-courier-link" aria-disabled={pending !== ''} aria-busy={pending === 'send'} onClick={() => void send()}>
          {pending === 'send' ? 'Sending…' : 'Send a new code'}</button>
      </div>
      <p className="ks-field-hint">The code works until {time(deliveryCode.expiresAt)}.</p>
    </form>}
    {share && <p className="ks-field-hint">{share} waits until the delivery is confirmed.</p>}
    {error && <p role="alert" className="ks-courier-error">{error}</p>}
  </section>
}
