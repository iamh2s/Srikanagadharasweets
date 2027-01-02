import { useEffect, useId, useRef, useState } from 'react'
import type { AdminRefund } from '../../shared/orderStages'
import { formatOfferPrice } from '../data/specialOfferClient'
import { allMoneyBack, type ChargeStatus, type OrderEmails } from './AdminCourierCharge'
import './AdminCourierCharge.css'
import './AdminCancelRefund.css'
import './AdminOrderChecks.css'

const mailNames = {
  order_confirmed: 'Order confirmed', payment_failed: 'Payment failed', order_cancelled: 'Order cancelled', delivery_charge: 'Delivery charge',
  order_on_its_way: 'Order is on the way', shop_new_order: 'New order', shop_charge_paid: 'Delivery charge paid',
}
export type MailKind = keyof typeof mailNames
// GET /admin/orders: `mails` (only the e-mails that belong to this order now; [] when e-mails are off) and `paymentFailed`.
export type OrderMail = { mail: MailKind; to: 'customer' | 'shop'; state: 'sent' | 'waiting' | 'failed' | 'not_yet'; at: string | null; reason: string | null; canSend: boolean }

const mailReasons: Record<string, string> = {
  NO_EMAIL: 'no email address for this customer', NO_ANSWER: 'the email service did not answer', DAY_LIMIT: 'today’s email limit is used up',
  KEY_REFUSED: 'the email service refused the shop’s key', GAVE_UP: 'not sent within 24 hours', NOT_FITTING: 'it no longer fits this order',
  ANOTHER_TRY: 'it goes out 15 minutes after the failed payment',
}
const paymentReasons: Record<string, string> = {
  cancelled: 'the customer closed the payment', timed_out: 'the payment took too long', authentication: 'the OTP or PIN check did not pass',
  declined: 'the bank said no', insufficient_funds: 'not enough money in the account', bank_error: 'the bank had a problem', other: 'no reason given',
}

const when = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' })
const at = (iso?: string | null) => iso ? ' · ' + when.format(new Date(iso)) : ''

type Check = { tone: 'ok' | 'bad' | 'wait' | 'none'; words: string }
// A sign and a word in every row: never colour alone. The word says it, so the sign is hidden from screen readers.
const signs = { ok: '✓', bad: '✗', wait: '…', none: '–' }

export type CheckedOrder = {
  reference: string; orderStatus?: string; paidAt?: string | null; paymentFailed?: { at: string | null; reason: string | null } | null
  refunds?: AdminRefund[]; cancel?: { missingPaise?: number | null } | null
  deliveryChargePaise?: number | null; courierRefundDue?: boolean; courierRefundedAt?: string | null; courierRefundFailed?: boolean
  mails?: OrderMail[]; emails?: OrderEmails
  stage?: string; amountPaise?: number; deliveryChargeStatus?: ChargeStatus; deliveryPaidAt?: string | null; quote?: { deliveryPaise?: number } | null
}

// The delivery charge is paid apart from the order, not as part of its price.
const paidApart = ({ deliveryChargeStatus: charge, quote }: CheckedOrder) => charge !== undefined && !(charge === 'NONE' && (quote?.deliveryPaise ?? 0) > 0)
const cancelled = (order: CheckedOrder) => Boolean(order.cancel) || order.stage === 'cancelled' || allMoneyBack(order)

function paymentCheck({ orderStatus, paidAt, paymentFailed }: CheckedOrder): Check {
  if (orderStatus === 'Paid') return { tone: 'ok', words: 'Paid' + at(paidAt) }
  if (orderStatus === 'Payment review') return { tone: 'wait', words: 'Being checked' }
  if (paymentFailed) return { tone: 'bad', words: `Failed: ${paymentReasons[paymentFailed.reason ?? ''] ?? paymentReasons.other}${at(paymentFailed.at)}` }
  return { tone: 'none', words: orderStatus === 'Expired' ? 'Not paid: the time to pay is over' : 'Not paid yet' }
}

/** Under the order's own payment: the delivery charge. None on a cancelled order that never paid it. */
function chargeCheck(order: CheckedOrder): Check | null {
  const { orderStatus, deliveryChargeStatus: charge, deliveryChargePaise: paise, deliveryPaidAt } = order
  if (orderStatus !== 'Paid' || order.stage === 'awaiting_quote' || !paidApart(order)) return null
  const amount = paise ? formatOfferPrice(paise) : ''
  if (charge === 'PAID') return { tone: 'ok', words: 'Paid' + (amount && ': ' + amount) + at(deliveryPaidAt) }
  if (cancelled(order)) return null
  if (charge === 'SENT') return { tone: 'wait', words: 'Not paid yet' + (amount && ': the customer pays ' + amount) }
  return { tone: 'none', words: 'Not sent yet' }
}

function mailCheck({ mail, state, at: time, reason, canSend }: OrderMail): Check {
  // The server sends codes only; one this page does not know gets a plain sentence.
  // Right before the payment-failed email the server also asks Razorpay, which may be the one that did not answer.
  const known = mail === 'payment_failed' && reason === 'NO_ANSWER' ? 'Razorpay or the email service did not answer' : reason && mailReasons[reason]
  const why = known ? ': ' + known : '. It did not go out.'
  if (state === 'sent') return { tone: 'ok', words: 'Sent' + at(time) }
  if (state === 'failed') return { tone: 'bad', words: 'Failed' + why }
  if (state === 'waiting') return { tone: 'wait', words: reason ? 'Waiting' + why : 'Going out now' }
  // Nothing was ever made: with a button it can still be sent (an order from before the emails).
  return { tone: 'none', words: canSend ? 'Not sent' : 'Not yet' }
}

/** Only when there is money to speak of: the sweets' refunds, and the delivery charge that goes back. */
function moneyBack(order: CheckedOrder) {
  const rows: (Check & { name: string })[] = []
  const add = (name: string, paise: number, tone: Check['tone'], words: string) => rows.push({ name: `${name}: ${formatOfferPrice(paise)}`, tone, words })
  const refunds = order.refunds ?? []
  const going = refunds.filter(refund => refund.state !== 'FAILED')
  const sum = going.reduce((total, refund) => total + refund.amountPaise, 0)
  if (sum > 0) {
    const done = going.every(refund => refund.state === 'PROCESSED')
    add('Sweets', sum, done ? 'ok' : 'wait', (done ? 'Sent back' : 'On its way') + at(going[going.length - 1].createdAt))
  }
  const missing = order.cancel?.missingPaise ?? (sum ? 0 : refunds.filter(refund => refund.state === 'FAILED').pop()?.amountPaise ?? 0)
  if (missing > 0) add('Sweets', missing, 'bad', 'Failed: the money did not go back')
  const charge = order.deliveryChargePaise
  if (charge && order.courierRefundedAt) add('Delivery charge', charge, 'ok', 'Sent back' + at(order.courierRefundedAt))
  else if (charge && order.courierRefundFailed) add('Delivery charge', charge, 'bad', 'Failed: the money did not go back')
  else if (charge && order.courierRefundDue) add('Delivery charge', charge, 'wait', 'Not sent back yet')
  return rows
}

/** What a card keeps once an e-mail is queued: its row says "Going out now", and the quiet read shows how it ended. */
export function mailSent(order: { mails?: OrderMail[]; emails?: OrderEmails }, kind: MailKind) {
  return {
    ...(order.mails && { mails: order.mails.map(mail => mail.mail === kind ? { ...mail, state: 'waiting' as const, at: null, reason: null, canSend: false } : mail) }),
    ...(order.emails && (kind === 'order_confirmed' || kind === 'order_cancelled' || kind === 'delivery_charge' || kind === 'order_on_its_way')
      && { emails: { ...order.emails, [kind]: 'queued' as const } }),
  }
}

/** Asks the server to send one e-mail of an order. Null: queued. Else the words to show. No address or text goes with it. */
export async function sendMail(reference: string, mail: MailKind, csrfToken: string) {
  const response = await fetch(`/api/v1/admin/orders/${reference}/emails`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SKS-Auth': '1', 'X-CSRF-Token': csrfToken }, body: JSON.stringify({ mail }),
  }).catch(() => null)
  if (response?.ok) return null
  const answer = await response?.json().catch(() => null)
  return (answer?.error?.message as string | undefined) ?? 'Not sent. Try again.'
}

function Row({ name, tone, words }: Check & { name: string }) {
  return <>
    <span className="ks-check-sign" aria-hidden="true">{signs[tone]}</span>
    <span className="ks-check-text"><strong>{name}</strong><span>{words}</span></span>
  </>
}

type Step = { name: string; state: 'done' | 'now' | 'later' | 'failed'; word: string }

/** "Steps of this order": where it stands and, in one sentence, what comes next. Nothing for a cancelled order or one paid back. */
export function AdminOrderSteps({ order }: { order: CheckedOrder & { sentAt?: string | null; deliveredAt?: string | null; deliveryCode?: object | null } }) {
  const { orderStatus, sentAt, deliveredAt, deliveryChargeStatus: charge } = order
  // An order still waiting for its delivery quote has nothing to pay yet: no line.
  if (!orderStatus || order.stage === 'awaiting_quote' || cancelled(order)) return null
  const paid = orderStatus === 'Paid', review = orderStatus === 'Payment review', over = orderStatus === 'Expired'
  const failed = !paid && !review && Boolean(order.paymentFailed)
  // The email with "Try again": only one that is going out or went.
  const told = order.mails?.some(mail => mail.mail === 'payment_failed' && (mail.state === 'waiting' || mail.state === 'sent'))
  // Delivery paid with the sweets: no charge to wait for.
  const apart = paidApart(order)
  const step = (name: string, state: Step['state'], word = { done: 'Done', now: 'Now', later: 'Later', failed: 'Failed' }[state]) => ({ name, state, word })
  const steps: Step[] = [
    paid ? step('Order paid', 'done') : failed ? step('Order paid', 'failed') : over ? step('Order paid', 'failed', 'Time over')
      : step('Order paid', 'now', review ? 'Being checked' : 'Now'),
    ...(!apart ? [] : [charge === 'PAID' ? step('Delivery charge paid', 'done') : sentAt ? step('Delivery charge paid', 'later', 'Not paid')
      : step('Delivery charge paid', paid ? 'now' : 'later')]),
    step('On the way', sentAt ? 'done' : paid && (!apart || charge === 'PAID') ? 'now' : 'later'),
    step('Delivered', deliveredAt ? 'done' : sentAt ? 'now' : 'later'),
  ]
  const [lead, next] = deliveredAt ? ['Done.', 'The order is delivered.']
    : sentAt ? ['Next:', order.deliveryCode ? 'ask the customer for the code and type it below.' : 'when the sweets have arrived, press “Order delivered”.']
    : review ? ['Next:', 'nothing to do yet. The shop keeps checking this payment with Razorpay.']
    : failed ? ['Next:', told ? 'nothing to do. The customer gets an email with “Try again”.' : 'call the customer.']
    : over ? ['Nothing to do.', 'The time to pay is over.']
    : !paid ? ['Next:', 'wait for the customer to pay.']
    : apart && charge === 'NONE' ? ['Next:', 'type the courier charge and send it.']
    : apart && charge === 'SENT' ? ['Next:', 'wait. When the customer pays, it shows here by itself.']
    : ['Next:', 'give the parcel to the courier, then press “Send: order is on the way”.']
  return <div className="ks-admin-courier ks-admin-steps">
    <ol aria-label="Steps of this order">{steps.map(({ name, state, word }, index) => <li key={name} className="ks-step" data-state={state} aria-current={state === 'now' ? 'step' : undefined}>
      <span className="ks-step-sign" aria-hidden="true">{state === 'done' ? '✓' : state === 'failed' ? '✗' : index + 1}</span>
      <strong>{name}</strong><small>{word}</small>
    </li>)}</ol>
    <p aria-live="polite"><strong>{lead}</strong> {next}</p>
  </div>
}

/** "Checks for this order": the payments, the money back and every e-mail, each e-mail with its send button. */
export function AdminOrderChecks({ order, csrfToken, canAct, queued }: {
  order: CheckedOrder; csrfToken: string; canAct: boolean; queued: (mail: MailKind) => void
}) {
  const id = useId()
  const [asking, setAsking] = useState<MailKind | null>(null)
  // The row whose question was closed: its button gets the focus back.
  const [back, setBack] = useState<MailKind | null>(null)
  const [pending, setPending] = useState<MailKind | null>(null)
  const [error, setError] = useState<{ mail: MailKind; text: string } | null>(null)
  const [said, setSaid] = useState('')
  const question = useRef<HTMLParagraphElement>(null)
  const result = useRef<HTMLParagraphElement>(null)
  useEffect(() => { if (asking) question.current?.focus() }, [asking])
  useEffect(() => { if (said) result.current?.focus() }, [said])
  if (!order.orderStatus) return null
  async function send(mail: MailKind) {
    if (pending) return
    setPending(mail); setSaid(''); setError(null)
    const refused = await sendMail(order.reference, mail, csrfToken)
    if (refused) setError({ mail, text: refused })
    else { setAsking(null); setBack(null); setSaid(`${mailNames[mail]}: going out now.`); queued(mail) }
    setPending(null)
  }
  const money = moneyBack(order), charge = chargeCheck(order)
  const mails = (to: OrderMail['to'], title: string) => {
    const rows = (order.mails ?? []).filter(mail => mail.to === to)
    if (!rows.length) return null
    return <><h5>{title}</h5><ul>{rows.map(mail => {
      const name = mailNames[mail.mail] ?? mail.mail
      const label = !canAct || !mail.canSend || (mail.state === 'waiting' && !mail.reason) ? ''
        : mail.state === 'sent' ? 'Send again' : mail.state === 'waiting' ? 'Try now' : 'Send now'
      const check = mailCheck(mail)
      return <li key={mail.mail} className="ks-check" data-tone={check.tone}>
        <Row name={name} {...check} />
        {label && asking !== mail.mail && <button type="button" aria-label={`${label}: ${name} email`} autoFocus={back === mail.mail}
          className={mail.state === 'failed' ? 'ks-admin-primary ks-check-now' : 'ks-admin-edit ks-check-button'} disabled={pending !== null}
          onClick={() => { if (mail.state !== 'sent') return void send(mail.mail); setError(null); setAsking(mail.mail) }}>
          {pending === mail.mail ? 'Sending…' : label}</button>}
        {label && asking === mail.mail && <div className="ks-refund-confirm" role="group" aria-labelledby={id + mail.mail}>
          <p id={id + mail.mail} ref={question} tabIndex={-1}><strong>Send this email again?</strong></p>
          <div className="ks-courier-actions">
            <button type="button" className="ks-admin-primary ks-courier-send" disabled={pending !== null} aria-busy={pending === mail.mail}
              onClick={() => void send(mail.mail)}>{pending === mail.mail ? 'Sending…' : 'Yes, send it'}</button>
            <button type="button" className="ks-admin-edit ks-courier-link" disabled={pending !== null}
              onClick={() => { setAsking(null); setBack(mail.mail); setError(null) }}>Go back</button>
          </div>
        </div>}
        {error?.mail === mail.mail && <p role="alert" className="ks-courier-error">{error.text}</p>}
      </li>
    })}</ul></>
  }
  return <section className="ks-admin-courier ks-admin-checks" aria-labelledby={id + 'title'}>
    <h4 id={id + 'title'}>Checks for this order</h4>
    <ul>
      <li className="ks-check" data-tone={paymentCheck(order).tone}><Row name="Order payment" {...paymentCheck(order)} /></li>
      {charge && <li className="ks-check" data-tone={charge.tone}><Row name="Delivery charge" {...charge} /></li>}
    </ul>
    {money.length > 0 && <><h5>Money back</h5><ul>{money.map(row => <li key={row.name + row.tone} className="ks-check" data-tone={row.tone}><Row {...row} /></li>)}</ul></>}
    {mails('customer', 'Emails to the customer')}
    {mails('shop', 'Emails to the shop')}
    {/* Always here: a screen reader reads what appears in it. */}
    <p ref={result} tabIndex={-1} role="status" className="ks-check-said">{said}</p>
  </section>
}
