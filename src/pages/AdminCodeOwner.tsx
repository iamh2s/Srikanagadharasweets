import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { GIFT_STEPS, type CodeOwner, type CodePayout, type CodeStatement, type GiftStep, type OrderShare, type ShareFlag } from '../../shared/codeGift'
import { Field } from '../components/Field'
import { reportFieldError } from '../data/formValidation'
import { digitsOnly } from '../data/numberInput'
import { formatOfferPrice as rupees } from '../data/specialOfferClient'
import { CODE_PROBLEM, couponCode } from './CouponCheckout'
import { authWrite } from './PostgresCheckoutPayment'
import './AdminCodeOwner.css'

// Codes for people (docs/cancel-and-code-owners-spec.md, part 2). Money is paid by hand; these screens only note it.
// A person's name and phone never go into a page address: the WhatsApp links carry no number, and the month message only counts and sums.

/** An admin coupon write. A refusal carries the server's code and message; a delete answers 204 with no body. */
export async function couponRequest<T = unknown>(method: 'POST' | 'PATCH' | 'DELETE', path: string, body: unknown, csrfToken: string): Promise<T> {
  const response = await fetch('/api/v1/admin/coupons' + path, {
    method, headers: authWrite(csrfToken), body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(() => null)
  const answer = response?.status === 204 ? null : await response?.json().catch(() => null)
  if (!response?.ok) throw Object.assign(new Error(answer?.error?.message ?? 'The shop’s server couldn’t be reached. Try again in a minute.'),
    { code: answer?.error?.code as string | undefined })
  return answer?.data as T
}

/** ₹20,000 paid to one person in a tax year is where 2% tax may have to be held back. */
const TDS_LIMIT_PAISE = 2_000_000
const FLAG_WORDS: Record<ShareFlag, string> = {
  OWNER: 'the person’s own number, no share',
  SAME_CONTACT: 'this number was used before with this code',
  SAME_ADDRESS: 'this address was used before',
}
export const flagLine = (flags: ShareFlag[]) => flags.length ? 'Please check: ' + flags.map(flag => FLAG_WORDS[flag]).join('; ') + '.' : ''

const day = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' })
export const indiaMonth = (at = new Date()) => at.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7)
const monthName = (month: string) => new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(month + '-01T00:00:00Z'))

export const codeLink = (code: string, origin: string) => `${origin}/?code=${encodeURIComponent(code)}`
const whatsAppText = (text: string) => 'https://wa.me/?text=' + encodeURIComponent(text)

/** The month's numbers for the person: counts and sums only (the privacy page promises it), no order and no customer. */
export function monthMessage({ code, month, orders }: CodeStatement, toPayPaise: number) {
  const counted = orders.filter(order => order.state !== 'cancelled')
  const sum = (list: typeof orders, part: 'sweetsPaise' | 'sharePaise') => rupees(list.reduce((total, order) => total + order[part], 0))
  const waiting = counted.filter(order => order.state === 'waiting')
  return [
    `Code ${code}, ${monthName(month)}`,
    `Orders: ${counted.length}. Sweets: ${sum(counted, 'sweetsPaise')}. Your share: ${sum(counted, 'sharePaise')}`,
    ...waiting.length ? [`Not sent yet: ${waiting.length}, share ${sum(waiting, 'sharePaise')}`] : [],
    toPayPaise < 0 ? `${rupees(-toPayPaise)} comes off the next payment.` : `To pay now: ${rupees(toPayPaise)}`,
  ].join('\n')
}

export type OwnerFields = { name: string; phone: string; percent: string; steps: { from: string; percent: string }[] | null }
export const blankOwner: OwnerFields = { name: '', phone: '', percent: '5', steps: null }
const stepFields = (steps: GiftStep[]) => steps.map(step => ({ from: String(step.fromPaise / 100), percent: String(step.percent) }))
export const ownerFields = (owner: CodeOwner): OwnerFields =>
  ({ name: owner.name, phone: owner.phone.replace(/^\+91/, ''), percent: String(owner.percent), steps: null })

/** The `owner` to send, or the box to fix and why. Without changed steps none are sent, so the server keeps its own. */
export function ownerInput({ name, phone, percent, steps }: OwnerFields):
  { owner: { name: string; phone: string; percent: number; steps?: GiftStep[] } } | { field: string; problem: string } {
  if (!name.trim() || name.trim().length > 80) return { field: 'owner-name', problem: 'Enter the person’s name.' }
  if (!/^\d{10}$/.test(phone)) return { field: 'owner-phone', problem: 'Enter the 10-digit phone number.' }
  if (!/^\d{1,2}$/.test(percent) || Number(percent) < 1 || Number(percent) > 30) return { field: 'owner-percent', problem: 'Enter a whole percent from 1 to 30.' }
  const owner = { name: name.trim(), phone: '+91' + phone, percent: Number(percent) }
  if (!steps) return { owner }
  const sent = steps.map(step => ({ fromPaise: Number(step.from) * 100, percent: Number(step.percent) }))
  const bad = sent.findIndex((step, i) => !(step.fromPaise > 0) || !(step.percent >= 1 && step.percent <= 90)
    || (i > 0 && (step.fromPaise <= sent[i - 1].fromPaise || step.percent <= sent[i - 1].percent)))
  return bad < 0 ? { owner: { ...owner, steps: sent } }
    : { field: `step-from-${bad}`, problem: 'Each step needs more rupees and a bigger percent than the one before.' }
}

/** Name, phone, share and the gift steps, shared by "add" and "change". `children` goes first in the row; `undo` names the way back from own steps. */
function OwnerBoxes({ fields, change, busy, kept, undo, children }: { fields: OwnerFields; change: (next: OwnerFields) => void; busy: boolean; kept: GiftStep[]; undo: string; children?: ReactNode }) {
  const steps = fields.steps
  const setStep = (index: number, part: Partial<{ from: string; percent: string }>) =>
    change({ ...fields, steps: steps!.map((step, i) => i === index ? { ...step, ...part } : step) })
  return <>
    <div className="ks-code-who">
    {children}
    <Field label="Person’s name">
      <input name="owner-name" maxLength={80} autoComplete="off" value={fields.name} disabled={busy} onChange={e => change({ ...fields, name: e.target.value })} />
    </Field>
    <Field label="Phone number" hint="10 digits, without +91">
      <input name="owner-phone" inputMode="numeric" maxLength={20} autoComplete="off" value={fields.phone} disabled={busy}
        onChange={e => change({ ...fields, phone: digitsOnly(e.target.value, 10) })} />
    </Field>
    <Field label="Person’s share %" hint="Of the sweets the customer pays for">
      <input name="owner-percent" inputMode="numeric" maxLength={20} autoComplete="off" value={fields.percent} disabled={busy}
        onChange={e => change({ ...fields, percent: digitsOnly(e.target.value, 2) })} />
    </Field>
    </div>
    <p>Customer’s gift: {(steps ? [] : kept).map(step => `${step.percent}% from ${rupees(step.fromPaise)}`).join(', ')}{steps && 'your own steps below'}.</p>
    {!steps ? <button type="button" className="ks-admin-edit ks-code-change" disabled={busy} onClick={() => change({ ...fields, steps: stepFields(kept) })}>Change the gift</button>
      : <>
        <div className="ks-code-steps">{steps.map((step, i) => <fieldset className="ks-code-step" key={i}>
          <legend>Step {i + 1}</legend>
          <Field label="From ₹">
            <input name={`step-from-${i}`} inputMode="numeric" maxLength={12} value={step.from} disabled={busy}
              onChange={e => setStep(i, { from: digitsOnly(e.target.value, 6) })} />
          </Field>
          <Field label="Gift %">
            <input name={`step-percent-${i}`} inputMode="numeric" maxLength={12} value={step.percent} disabled={busy}
              onChange={e => setStep(i, { percent: digitsOnly(e.target.value, 2) })} />
          </Field>
        </fieldset>)}</div>
        <div className="ks-admin-record-actions">
          {steps.length < 5 && <button type="button" className="ks-admin-edit" disabled={busy} onClick={() => change({ ...fields, steps: [...steps, { from: '', percent: '' }] })}>Add a step</button>}
          {steps.length > 1 && <button type="button" className="ks-admin-edit" disabled={busy} onClick={() => change({ ...fields, steps: steps.slice(0, -1) })}>Remove the last step</button>}
          <button type="button" className="ks-admin-edit" disabled={busy} onClick={() => change({ ...fields, steps: null })}>{undo}</button>
        </div>
      </>}
  </>
}

export function AddOwnerCode({ csrfToken, added }: { csrfToken: string; added: (text: string) => void }) {
  const [code, setCode] = useState('')
  const [fields, setFields] = useState(blankOwner)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const form = event.currentTarget
    const sentCode = couponCode(code)
    if (!sentCode) return reportFieldError(form, 'owner-code', CODE_PROBLEM)
    const result = ownerInput(fields)
    if ('problem' in result) return reportFieldError(form, result.field, result.problem)
    setBusy(true)
    setError('')
    try {
      await couponRequest('POST', '', { code: sentCode, owner: result.owner }, csrfToken)
      setCode('')
      setFields(blankOwner)
      added(`${sentCode} added for ${result.owner.name}.`)
    } catch (err) {
      const { code: reason, message } = err as Error & { code?: string }
      if (reason === 'COUPON_EXISTS') reportFieldError(form, 'owner-code', message)
      else setError(message)
    } finally { setBusy(false) }
  }
  return <form className="ks-form ks-code-form" onSubmit={event => void submit(event)} noValidate aria-labelledby="owner-add-title">
    <h3 id="owner-add-title">Add a code for a person</h3>
    <p className="ks-field-hint">Ask the person first: we keep the name and phone number for the payments. The person should say that they earn money with the code.</p>
    <OwnerBoxes fields={fields} change={setFields} busy={busy} kept={GIFT_STEPS} undo="Use the normal gift">
      <Field label="Code">
        <input name="owner-code" maxLength={20} autoComplete="off" autoCapitalize="characters" spellCheck={false} value={code} disabled={busy}
          onChange={e => setCode(e.target.value.toUpperCase())} />
      </Field>
    </OwnerBoxes>
    <button type="submit" className="ks-admin-primary" disabled={busy} aria-busy={busy}>Add the person’s code</button>
    {error && <p role="alert">{error}</p>}
  </form>
}

/** One question before something that is written down as money or can't be undone. */
export function Ask({ question, yes, no = 'Go back', busy, confirm, cancel }: { question: ReactNode; yes: string; no?: string; busy: boolean; confirm: () => void; cancel: () => void }) {
  const line = useRef<HTMLParagraphElement>(null)
  useEffect(() => { line.current?.focus() }, [])
  return <div className="ks-admin-record-actions" role="group" aria-label={yes}>
    <p ref={line} tabIndex={-1}>{question}</p>
    <button type="button" className="ks-admin-primary" disabled={busy} onClick={confirm}>{yes}</button>
    <button type="button" className="ks-admin-edit" disabled={busy} onClick={cancel}>{no}</button>
  </div>
}

export function Payouts({ payouts, busy, takeBack }: { payouts: CodePayout[]; busy: boolean; takeBack: (id: string) => void }) {
  const [asking, setAsking] = useState('')
  if (!payouts.length) return <p>No payments noted yet.</p>
  return <ul className="ks-code-list">{payouts.map(payout => <li key={payout.id}>
    <span>{day.format(new Date(payout.paidAt))}: {rupees(payout.amountPaise)}{payout.voidedAt ? ' (taken back)' : ''}</span>
    {!payout.voidedAt && asking !== payout.id && <button type="button" className="ks-admin-edit" disabled={busy} onClick={() => setAsking(payout.id)}>
      Take back<span className="sr-only"> the payment of {rupees(payout.amountPaise)}</span></button>}
    {asking === payout.id && <Ask question={`Take back the note of ${rupees(payout.amountPaise)}? No money moves.`} yes="Yes, take it back" busy={busy}
      confirm={() => { setAsking(''); takeBack(payout.id) }} cancel={() => setAsking('')} />}
  </li>)}</ul>
}

export function MonthStatement({ statement, toPayPaise }: { statement: CodeStatement; toPayPaise: number }) {
  return <>
    {statement.orders.length ? <ul className="ks-code-list">{statement.orders.map(order => <li key={order.number}>
      <span>Order {order.number} · {day.format(new Date(order.day))} · {order.state === 'sent' ? 'sent' : order.state === 'waiting' ? 'not sent yet' : 'cancelled'}
        {' '}· sweets {rupees(order.sweetsPaise)} · share {rupees(order.sharePaise)}</span>
      {order.flags.length > 0 && <span className="ks-code-check">{flagLine(order.flags)}</span>}
    </li>)}</ul> : <p>No orders in {monthName(statement.month)}.</p>}
    <a className="ks-admin-edit ks-code-link" href={whatsAppText(monthMessage(statement, toPayPaise))} target="_blank" rel="noreferrer">
      Send the month’s numbers on WhatsApp<span className="sr-only"> (opens in a new tab)</span></a>
  </>
}

type PanelProps = { code: string; version: number; owner: CodeOwner; csrfToken: string; changed: (text: string) => void }

/** What a person's code has brought and what is owed, with the buttons for it. */
export function OwnerPanel({ code, version, owner, csrfToken, changed }: PanelProps) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [paying, setPaying] = useState(false)
  const [open, setOpen] = useState(false)
  const [month, setMonth] = useState(indiaMonth)
  const [statement, setStatement] = useState<CodeStatement | null>(null)
  const [read, setRead] = useState(0)
  const [fields, setFields] = useState<OwnerFields | null>(null)
  const [copied, setCopied] = useState('')
  const link = codeLink(code, typeof location === 'undefined' ? '' : location.origin)

  useEffect(() => {
    if (!open || !month) return
    const request = new AbortController()
    setStatement(null)
    fetch(`/api/v1/admin/coupons/${code}/statement?month=${month}`, { cache: 'no-store', signal: request.signal }).then(async response => {
      const body = await response.json().catch(() => null)
      if (!response.ok || !body?.data) throw new Error(body?.error?.message ?? 'The month could not be loaded.')
      if (!request.signal.aborted) { setStatement(body.data); setError('') }
    }).catch(failed => { if (!request.signal.aborted) setError(failed instanceof Error ? failed.message : 'The month could not be loaded.') })
    return () => request.abort()
  }, [code, open, month, read])

  async function write(run: () => Promise<unknown>, done: string) {
    if (busy) return false
    setBusy(true)
    setError('')
    try { await run(); setRead(value => value + 1); changed(done); return true } catch (err) {
      const { code: reason, message } = err as Error & { code?: string }
      setError(message)
      if (reason === 'PAYOUT_CHANGED' || reason === 'VERSION_CONFLICT' || reason === 'NOT_FOUND') { setRead(value => value + 1); changed(message) }
      return false
    } finally { setBusy(false) }
  }
  const pay = () => {
    setPaying(false)
    void write(() => couponRequest('POST', `/${code}/payouts`, { amountPaise: owner.toPayPaise }, csrfToken), `Noted: ${rupees(owner.toPayPaise)} paid for ${code}.`)
  }
  const takeBack = (id: string) => void write(() => couponRequest('DELETE', `/${code}/payouts/${encodeURIComponent(id)}`, undefined, csrfToken), `Payment note for ${code} taken back.`)
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const result = ownerInput(fields!)
    if ('problem' in result) return reportFieldError(event.currentTarget, result.field, result.problem)
    if (await write(() => couponRequest('PATCH', '/' + code, { owner: result.owner, version }, csrfToken), `${code} saved.`)) setFields(null)
  }
  async function copy() {
    try { await navigator.clipboard.writeText(link); setCopied('Link copied.') } catch { setCopied('Copy the link: ' + link) }
  }

  return <div className="ks-code-owner">
    <p><strong>{owner.name}</strong> · {owner.phone} · share {owner.percent}%</p>
    <dl className="ks-code-numbers">
      <div><dt>Orders</dt><dd>{owner.orders}</dd></div>
      <div><dt>Sweets sold</dt><dd>{rupees(owner.sweetsPaise)}</dd></div>
      <div><dt>Earned</dt><dd>{rupees(owner.earnedPaise)}</dd></div>
      <div><dt>Waiting</dt><dd>{rupees(owner.waitingPaise)}</dd></div>
      <div><dt>Paid</dt><dd>{rupees(owner.paidPaise)}</dd></div>
      <div><dt>To pay</dt><dd>{rupees(Math.max(0, owner.toPayPaise))}</dd></div>
    </dl>
    {owner.toPayPaise < 0 && <p>{rupees(-owner.toPayPaise)} comes off the next payment.</p>}
    {owner.paidThisTaxYearPaise > TDS_LIMIT_PAISE && <p className="ks-code-check">Paid {rupees(owner.paidThisTaxYearPaise)} this tax year. Ask your accountant about 2% TDS.</p>}
    {owner.toPayPaise > 0 && paying
      && <Ask question={`Did you already pay ${rupees(owner.toPayPaise)}? This button sends no money.`} yes="Yes, I paid it" busy={busy} confirm={pay} cancel={() => setPaying(false)} />}
    <div className="ks-admin-record-actions">
      {owner.toPayPaise > 0 && !paying && <button type="button" className="ks-admin-primary" disabled={busy} onClick={() => setPaying(true)}>I paid {rupees(owner.toPayPaise)}<span className="sr-only"> for {code}</span></button>}
      <button type="button" className="ks-admin-edit" onClick={() => void copy()}>Copy link<span className="sr-only"> for {code}</span></button>
      <a className="ks-admin-edit ks-code-link" href={whatsAppText(`Your code is ${code}. New customers get a gift on their first order: ${link}`)} target="_blank" rel="noreferrer">
        Share on WhatsApp<span className="sr-only"> (opens in a new tab)</span></a>
      <button type="button" className="ks-admin-edit" aria-expanded={open} onClick={() => setOpen(value => !value)}>Orders and payments<span className="sr-only"> of {code}</span></button>
      <button type="button" className="ks-admin-edit" aria-expanded={fields !== null} disabled={busy} onClick={() => setFields(fields ? null : ownerFields(owner))}>Change the person<span className="sr-only"> of {code}</span></button>
    </div>
    <p className="ks-code-copied" role="status">{copied}</p>
    {fields && <form className="ks-form ks-code-form" onSubmit={event => void save(event)} noValidate aria-label={`Change the person of ${code}`}>
      <OwnerBoxes fields={fields} change={setFields} busy={busy} kept={owner.steps} undo="Keep the gift as it was" />
      <button type="submit" className="ks-admin-primary" disabled={busy}>Save</button>
    </form>}
    {open && <div className="ks-code-open">
      <Field label="Month"><input type="month" name={`month-${code}`} value={month} onChange={e => setMonth(e.target.value)} /></Field>
      {statement ? <>
        <MonthStatement statement={statement} toPayPaise={owner.toPayPaise} />
        <h4>Payments</h4>
        <Payouts payouts={statement.payouts} busy={busy} takeBack={takeBack} />
      </> : !error && <p role="status">Loading…</p>}
    </div>}
    {error && <p role="alert">{error}</p>}
  </div>
}

/** The admin order card: who gets what from this order. */
export function OrderShareLine({ share }: { share: OrderShare | null | undefined }) {
  if (!share) return null
  return <div className="ks-code-owner">
    <p>Shop {rupees(share.sweetsPaise - share.sharePaise)} · {share.name} {rupees(share.sharePaise)}</p>
    {share.flags.length > 0 && <p className="ks-code-check">{flagLine(share.flags)}</p>}
  </div>
}
