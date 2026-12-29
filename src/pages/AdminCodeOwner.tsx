import { useEffect, useRef, useState, type FormEvent, type ReactNode, useId } from 'react'
import type { CodeBank, CodeOwner, CodePayout, CodeStatement, OrderShare, PayoutMail, SavedBank, ShareFlag } from '../../shared/codeGift'
import { Field } from '../components/Field'
import { reportFieldError, validFormEmail } from '../data/formValidation'
import { digitsOnly } from '../data/numberInput'
import { formatOfferPrice as rupees } from '../data/specialOfferClient'
import { CODE_PROBLEM, couponCode } from './CouponCheckout'
import { authWrite } from './PostgresCheckoutPayment'
import './AdminCodeOwner.css'

// Codes for people (docs/cancel-and-code-owners-spec.md, part 2). Money is paid by hand; these screens only note it.
// Bank details are asked for only while a box that shows them is open, and go with it when it closes.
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
  OWNER: 'the person’s own number, no commission',
  SAME_ADDRESS: 'this is the person’s own address',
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
    `Orders: ${counted.length}. Sweets: ${sum(counted, 'sweetsPaise')}. Your commission: ${sum(counted, 'sharePaise')}`,
    ...waiting.length ? [`Not sent yet: ${waiting.length}, commission ${sum(waiting, 'sharePaise')}`] : [],
    toPayPaise < 0 ? `${rupees(-toPayPaise)} comes off the next payment.` : `To pay now: ${rupees(toPayPaise)}`,
  ].join('\n')
}

export type OwnerFields = { name: string; phone: string; email: string; percentOff: string; percent: string; holder: string; account: string; ifsc: string; upi: string }
const NO_BANK = { holder: '', account: '', ifsc: '', upi: '' }
export const blankOwner: OwnerFields = { name: '', phone: '', email: '', percentOff: '10', percent: '5', ...NO_BANK }
const bankFields = (bank: CodeBank) => ({ holder: bank.holder ?? '', account: bank.account ?? '', ifsc: bank.ifsc ?? '', upi: bank.upi ?? '' })
export const ownerFields = (owner: CodeOwner, percentOff: number): OwnerFields =>
  ({ ...blankOwner, name: owner.name, phone: owner.phone.replace(/^\+91/, ''), email: owner.email ?? '', percentOff: String(percentOff), percent: String(owner.percent) })

const whole = (text: string, most: number) => /^\d{1,2}$/.test(text) && Number(text) >= 1 && Number(text) <= most

/** What to send, or the box to fix and why. bank is null when all its boxes are empty. */
export function ownerInput({ name, phone, email, percentOff, percent, ...bank }: OwnerFields):
  { owner: { name: string; phone: string; email: string | null; percent: number }; percentOff: number; bank: CodeBank | null } | { field: string; problem: string } {
  if (!name.trim() || name.trim().length > 80) return { field: 'owner-name', problem: 'Enter the person’s name.' }
  if (!/^\d{10}$/.test(phone)) return { field: 'owner-phone', problem: 'Enter the 10-digit phone number.' }
  const mail = email.trim()
  if (mail && !validFormEmail(mail)) return { field: 'owner-email', problem: 'Enter an e-mail address like name@example.com, or leave it empty.' }
  if (!whole(percentOff, 90)) return { field: 'owner-percent-off', problem: 'Enter a whole percent from 1 to 90.' }
  if (!whole(percent, 30)) return { field: 'owner-percent', problem: 'Enter a whole percent from 1 to 30.' }
  const holder = bank.holder.trim(), account = bank.account, ifsc = bank.ifsc.trim().toUpperCase(), upi = bank.upi.trim()
  if (holder || account || ifsc) {
    if (!holder) return { field: 'owner-holder', problem: 'Enter the name in the bank account, or empty all three boxes.' }
    if (!/^\d{9,18}$/.test(account)) return { field: 'owner-account', problem: 'Enter the account number, 9 to 18 digits.' }
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) return { field: 'owner-ifsc', problem: 'Enter the IFSC code, like SBIN0001234.' }
  }
  if (upi && !/^[^\s@]+@[^\s@]+$/.test(upi)) return { field: 'owner-upi', problem: 'Enter the UPI ID, like name@bank.' }
  return {
    owner: { name: name.trim(), phone: '+91' + phone, email: mail || null, percent: Number(percent) }, percentOff: Number(percentOff),
    bank: holder || upi ? { holder: holder || null, account: account || null, ifsc: ifsc || null, upi: upi || null } : null,
  }
}

/** "The customer pays ₹900, the person gets ₹45, the shop keeps ₹855.", or '' while a percent is not usable. */
export function exampleLine(percentOff: string, percent: string) {
  if (!whole(percentOff, 90) || !whole(percent, 30)) return ''
  const pays = 1000 * (100 - Number(percentOff)), gets = pays * Number(percent) / 100
  return `Example: sweets for ₹1,000. The customer pays ${rupees(pays)}, the person gets ${rupees(gets)}, the shop keeps ${rupees(pays - gets)}.`
}

/** One box of the person's form. `only` keeps what may be typed. */
type Box = { field: keyof OwnerFields; label: string; hint?: string; max: number; only?: (text: string) => string; mode?: 'numeric' | 'email' }
const WHO: Box[] = [
  { field: 'name', label: 'Person’s name', max: 80 },
  { field: 'phone', label: 'Phone number', hint: '10 digits, without +91', max: 20, only: text => digitsOnly(text, 10), mode: 'numeric' },
  { field: 'email', label: 'E-mail', hint: 'Can stay empty', max: 254, mode: 'email' },
  { field: 'percentOff', label: 'Customer gets % off', max: 20, only: text => digitsOnly(text, 2), mode: 'numeric' },
  { field: 'percent', label: 'Person gets % commission', hint: 'Of the sweets the customer pays for', max: 20, only: text => digitsOnly(text, 2), mode: 'numeric' },
]
const BANK: Box[] = [
  { field: 'holder', label: 'Account holder’s name', hint: 'The person’s name, not the bank’s', max: 80 },
  { field: 'account', label: 'Account number', max: 30, only: text => digitsOnly(text, 18), mode: 'numeric' },
  { field: 'ifsc', label: 'IFSC code', max: 11, only: text => text.toUpperCase() },
  { field: 'upi', label: 'UPI ID', max: 80 },
]
const boxName = (field: string) => 'owner-' + (field === 'percentOff' ? 'percent-off' : field)

/** The person's boxes and the example, shared by "add" and "change". `children` goes first in the row. */
function OwnerBoxes({ fields, change, busy, bankBusy = false, children }: { fields: OwnerFields; change: (next: OwnerFields) => void; busy: boolean; bankBusy?: boolean; children?: ReactNode }) {
  const boxes = (list: Box[], off: boolean) => list.map(({ field, label, hint, max, only, mode }) => <Field key={field} label={label} hint={hint}>
    <input name={boxName(field)} inputMode={mode} maxLength={max} autoComplete="off" spellCheck={false} value={fields[field]} disabled={off}
      onChange={e => change({ ...fields, [field]: only ? only(e.target.value) : e.target.value })} />
  </Field>)
  return <>
    <div className="ks-code-who">{children}{boxes(WHO, busy)}</div>
    <fieldset className="ks-code-bank">
      <legend>Bank details, for paying the person</legend>
      <p className="ks-field-hint">{bankBusy ? 'Loading the bank details…' : 'They can stay empty and come later.'}</p>
      <div className="ks-code-who">{boxes(BANK, busy || bankBusy)}</div>
    </fieldset>
    <p role="status">{exampleLine(fields.percentOff, fields.percent)}</p>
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
      const { owner, percentOff, bank } = result
      await couponRequest('POST', '', { code: sentCode, percentOff, owner: bank ? { ...owner, bank } : owner }, csrfToken)
      setCode('')
      setFields(blankOwner)
      added(`${sentCode} added for ${owner.name}.`)
    } catch (err) {
      const { code: reason, message } = err as Error & { code?: string }
      if (reason === 'COUPON_EXISTS') reportFieldError(form, 'owner-code', message)
      else setError(message)
    } finally { setBusy(false) }
  }
  return <form className="ks-form ks-code-form" onSubmit={event => void submit(event)} noValidate aria-labelledby="owner-add-title">
    <h3 id="owner-add-title">Add a code for a person</h3>
    <p className="ks-field-hint">Ask the person first: we keep the name, phone number, e-mail and bank details for the payments. The person should say that they earn money with the code.</p>
    <OwnerBoxes fields={fields} change={setFields} busy={busy}>
      <Field label="Code">
        <input name="owner-code" maxLength={20} autoComplete="off" autoCapitalize="characters" spellCheck={false} value={code} disabled={busy}
          onChange={e => setCode(e.target.value.toUpperCase())} />
      </Field>
    </OwnerBoxes>
    <button type="submit" className="ks-admin-primary" disabled={busy} aria-busy={busy}>Add the person’s code</button>
    {error && <p role="alert">{error}</p>}
  </form>
}

/** The person's bank details, read when the box that shows them opens. Null while loading. */
function useBank(code: string, wanted: boolean) {
  const [answer, setAnswer] = useState<{ bank?: SavedBank; error?: string } | null>(null)
  useEffect(() => {
    if (!wanted) return
    const request = new AbortController()
    fetch(`/api/v1/admin/coupons/${code}/bank`, { cache: 'no-store', signal: request.signal }).then(async response => {
      const body = await response.json().catch(() => null)
      if (!response.ok || !body?.data) throw new Error(body?.error?.message ?? 'The bank details could not be loaded.')
      if (!request.signal.aborted) setAnswer({ bank: body.data })
    }).catch(failed => { if (!request.signal.aborted) setAnswer({ error: failed instanceof Error ? failed.message : 'The bank details could not be loaded.' }) })
    return () => request.abort()
  }, [code, wanted])
  return answer
}

/** "Change the person": its own boxes, which go when it closes. An untouched bank part is not sent, so the server keeps it. */
function ChangeOwner({ code, owner, percentOff, busy, save }: { code: string; owner: CodeOwner; percentOff: number; busy: boolean; save: (change: object) => void }) {
  const [fields, setFields] = useState(() => ownerFields(owner, percentOff))
  const answer = useBank(code, owner.hasBank)
  useEffect(() => { if (answer?.bank) setFields(current => ({ ...current, ...bankFields(answer.bank!) })) }, [answer])
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const result = ownerInput(fields)
    if ('problem' in result) return reportFieldError(event.currentTarget, result.field, result.problem)
    const before = answer?.bank ? bankFields(answer.bank) : NO_BANK
    const touched = (['holder', 'account', 'ifsc', 'upi'] as const).some(key => fields[key] !== before[key])
    save({ percentOff: result.percentOff, owner: touched ? { ...result.owner, bank: result.bank } : result.owner })
  }
  return <form className="ks-form ks-code-form" onSubmit={submit} noValidate aria-label={`Change the person of ${code}`}>
    <OwnerBoxes fields={fields} change={setFields} busy={busy} bankBusy={owner.hasBank && !answer} />
    {answer?.error && <p role="alert">{answer.error}</p>}
    <button type="submit" className="ks-admin-primary" disabled={busy}>Save</button>
  </form>
}

const BANK_LINES = [['holder', 'Name'], ['account', 'Account number'], ['ifsc', 'IFSC code'], ['upi', 'UPI ID']] as const

/** The UPI payment text the QR code holds. UPI apps expect the @ of the ID as it is; the note is the code and the month. */
export const upiText = (upi: string, name: string, paise: number, code: string, now = new Date()) =>
  `upi://pay?pa=${encodeURIComponent(upi).replace('%40', '@')}&pn=${encodeURIComponent(name)}&am=${(paise / 100).toFixed(2)}&cu=INR&tn=${encodeURIComponent(code + ' ' + monthName(indiaMonth(now)))}`

/** The dark squares of a QR code as one SVG path. */
export const qrPath = (rows: boolean[][]) => rows.flatMap((row, y) => row.map((dark, x) => dark ? `M${x} ${y}h1v1h-1z` : '')).join('')

/** "Bank details changed on 29 December. Call the person before you pay.", or '' when the change is a week old or more. */
export function changedLine(changedAt: string | null, now = Date.now()) {
  const at = Date.parse(changedAt ?? '')
  return now - at < 7 * 24 * 60 * 60 * 1000
    ? `Bank details changed on ${new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'long', timeZone: 'Asia/Kolkata' }).format(at)}. Call the person before you pay.` : ''
}

/** The QR code for one payment. The drawing package loads only now, so no other page carries it. */
function UpiQr({ text, label }: { text: string; label: string }) {
  const [qr, setQr] = useState<{ size: number; path: string } | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    import('uqr').then(({ encode }) => {
      const { size, data } = encode(text, { ecc: 'M', border: 4 })
      if (live) setQr({ size, path: qrPath(data) })
    }).catch(() => { if (live) setFailed(true) })
    return () => { live = false }
  }, [text])
  if (failed) return <p role="alert">The QR code could not be drawn. Copy the UPI ID instead.</p>
  if (!qr) return <p role="status">Drawing the QR code…</p>
  return <svg className="ks-code-qr" viewBox={`0 0 ${qr.size} ${qr.size}`} width="240" height="240" shapeRendering="crispEdges" role="img" aria-label={label}>
    <rect width={qr.size} height={qr.size} fill="#fff" />
    <path d={qr.path} fill="#000" />
  </svg>
}

/** What the owner needs to pay by hand, and the button that notes it was paid. Nothing here sends money. */
function PayBox({ code, owner, busy, paid }: { code: string; owner: CodeOwner; busy: boolean; paid: () => void }) {
  const [asking, setAsking] = useState(false)
  const [copied, setCopied] = useState('')
  // Asked each time the box opens (the shop writes down every look) and gone when it closes.
  const answer = useBank(code, owner.hasBank)
  const title = useRef<HTMLHeadingElement>(null)
  useEffect(() => { title.current?.focus() }, [])
  async function copy(label: string, value: string) {
    try { await navigator.clipboard.writeText(value); setCopied(label + ' copied.') } catch { setCopied('Could not copy. Select the text instead.') }
  }
  const amount = rupees(owner.toPayPaise)
  const bank = answer?.bank
  const name = bank?.holder ?? owner.name
  const changed = bank ? changedLine(bank.changedAt) : ''
  return <div className="ks-code-pay">
    <h4 ref={title} tabIndex={-1}>{amount} to {owner.name}</h4>
    {!owner.hasBank ? <p>No bank details yet. Add them with “Change the person”.</p>
      : !answer ? <p role="status">Loading the bank details…</p>
        : !bank ? <p role="alert">{answer.error}</p>
          : <>
            {changed && <p className="ks-code-check">{changed}</p>}
            {bank.upi ? <>
              {/* A phone can't scan its own screen, and UPI apps refuse a payment link between persons. */}
              <div className="ks-code-scan">
                <p>Scan this with GPay or PhonePe.</p>
                <UpiQr text={upiText(bank.upi, name, owner.toPayPaise, code)} label={`QR code to pay ${amount} to ${name}`} />
                <p>Check that your UPI app shows the name {name}. If not, don’t pay.</p>
                <p>Then type your PIN.</p>
              </div>
              <p className="ks-code-on-phone">On this phone: copy the UPI ID and pay {amount} in your UPI app. Check that it shows the name {name}. If not, don’t pay.</p>
            </> : <p>Pay by bank transfer.</p>}
            <dl className="ks-code-bank-lines">{BANK_LINES.filter(([key]) => bank[key]).map(([key, label]) => <div key={key}>
              {/* A long UPI ID breaks after "@", or after a dot when the part before "@" is too long for the line. */}
              <dt>{label}</dt><dd>{bank[key]!.split(/([.@])/).flatMap((part, i) => i % 2 ? [part, <wbr key={i} />] : part)}</dd>
              <dd><button type="button" className="ks-admin-edit" onClick={() => void copy(label, bank[key]!)}>Copy<span className="sr-only"> the {label}</span></button></dd>
            </div>)}</dl>
          </>}
    <p className="ks-code-copied" role="status">{copied}</p>
    {asking
      ? <Ask question={`Did you already pay ${amount}? This button sends no money.`} yes="Yes, I paid it" busy={busy} confirm={() => { setAsking(false); paid() }} cancel={() => setAsking(false)} />
      : <button type="button" className="ks-admin-primary" disabled={busy} onClick={() => setAsking(true)}>I paid {amount}</button>}
  </div>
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

// The server's words say "code"; the owner calls the e-mailed number an OTP.
const OTP_ERRORS: Record<string, string> = {
  WRONG_CODE: 'This OTP is wrong or too old.',
  TOO_MANY_ATTEMPTS: 'Too many wrong OTPs for this payment. It stays noted without a confirmation.',
  MAIL_OFF: 'E-mail OTPs are switched off.',
}

/** What happened to the e-mail with the OTP, after "Yes, I paid it" or "Send the OTP again". */
export function mailLine(mail: PayoutMail, name: string, email: string | null) {
  if (mail === 'SENT') return `We sent an OTP to ${email ? email[0] + '…\u2060' + email.slice(email.indexOf('@')) : 'their e-mail'}. Ask ${name} for it when the money has arrived.`
  if (mail === 'FAILED') return 'The payment is noted. The e-mail did not go out.'
  if (mail === 'OFF') return 'No OTP was sent: the shop’s e-mail is not set up yet.'
  return `No OTP was sent: there is no e-mail address for ${name}.`
}

const longDay = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' })

/** A payment the person confirmed. It takes the focus when the OTP has just been typed. */
function Confirmed({ focus, children }: { focus: boolean; children: ReactNode }) {
  const line = useRef<HTMLParagraphElement>(null)
  useEffect(() => { if (focus) line.current?.focus() }, [focus])
  return <p ref={line} tabIndex={-1} className="ks-code-check">{children}</p>
}

/** The box for the OTP the person was e-mailed. They tell it to the shop when the money has arrived. */
function OtpForm({ id, busy, verify, children }: { id: string; busy: boolean; verify: (code: string) => Promise<string | null>; children?: ReactNode }) {
  const [typed, setTyped] = useState('')
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const error = typed.length !== 6 ? 'Enter the 6 digits of the OTP.' : await verify(typed)
    if (error) reportFieldError(form, 'payout-' + id, error)
  }
  return <form className="ks-form ks-code-verify" onSubmit={event => void submit(event)} noValidate>
    <Field label="OTP from the e-mail" hint="6 digits, after SKS-">
      <input name={'payout-' + id} inputMode="numeric" maxLength={20} autoComplete="off" autoFocus value={typed} onChange={e => setTyped(digitsOnly(e.target.value, 6))} />
    </Field>
    <button type="submit" className="ks-admin-primary" disabled={busy}>Verify</button>
    {children}
  </form>
}

export type SentPayment = { id: string; amountPaise: number; mail: PayoutMail; verifiedAt?: string | null }
type OtpStepProps = { sent: SentPayment; name: string; email: string | null; busy: boolean; verify: (code: string) => Promise<string | null>; resend: () => Promise<string> }

/** The pay box after "Yes, I paid it": the payment is noted by then, and the person's OTP confirms it. */
export function OtpStep({ sent, name, email, busy, verify, resend }: OtpStepProps) {
  const [note, setNote] = useState('')
  const line = useId()
  const title = useRef<HTMLHeadingElement>(null)
  const waits = sent.mail === 'SENT' || sent.mail === 'FAILED'
  // With no box to type in, the focus goes to the heading.
  useEffect(() => { if (!waits) title.current?.focus() }, [])
  const amount = rupees(sent.amountPaise)
  if (sent.verifiedAt) return <div className="ks-code-pay"><Confirmed focus>✓ Paid {amount}. Verified by {name} on {longDay.format(new Date(sent.verifiedAt))}.</Confirmed></div>
  return <div className="ks-code-pay" role="group" aria-labelledby={line}>
    <h4 ref={title} tabIndex={-1}>{amount} to {name}</h4>
    {!waits && <p>The payment is noted.</p>}
    <p id={line} role="status">{note || mailLine(sent.mail, name, email)}</p>
    {waits && <OtpForm id={sent.id} busy={busy} verify={verify}>
      <button type="button" className="ks-admin-edit" disabled={busy} onClick={() => void resend().then(setNote)}>Send the OTP again</button>
    </OtpForm>}
  </div>
}

// codes: the person has an e-mail address, so a payment can be confirmed with an OTP.
type PayoutsProps = { payouts: CodePayout[]; name: string; codes: boolean; busy: boolean; takeBack: (id: string) => void
  verify: (id: string, code: string) => Promise<string | null>; resend: (id: string) => Promise<string> }

export function Payouts({ payouts, name, codes, busy, takeBack, verify, resend }: PayoutsProps) {
  const [asking, setAsking] = useState('')
  const [entering, setEntering] = useState('')
  const [confirmed, setConfirmed] = useState('')
  const [note, setNote] = useState({ id: '', text: '' })
  if (!payouts.length) return <p>No payments noted yet.</p>
  return <ul className="ks-code-list">{payouts.map(payout => {
    const of = <span className="sr-only"> for the payment of {rupees(payout.amountPaise)}</span>
    const open = !payout.voidedAt && !payout.verifiedAt
    return <li key={payout.id}>
      <span>{day.format(new Date(payout.paidAt))}: {rupees(payout.amountPaise)}{payout.voidedAt ? ' (taken back)' : ''}</span>
      {/* The person confirmed it, not the bank. Then it can't be taken back. */}
      {payout.verifiedAt && !payout.voidedAt && <Confirmed focus={confirmed === payout.id}>✓ Paid. Verified by {name} on {longDay.format(new Date(payout.verifiedAt))}</Confirmed>}
      {open && codes && <span className="ks-code-check">Waiting for the OTP</span>}
      {open && <span className="ks-admin-record-actions">
        {codes && <>
          <button type="button" className="ks-admin-edit" aria-expanded={entering === payout.id} disabled={busy} onClick={() => setEntering(entering === payout.id ? '' : payout.id)}>Enter the OTP{of}</button>
          <button type="button" className="ks-admin-edit" disabled={busy} onClick={() => void resend(payout.id).then(text => setNote({ id: payout.id, text }))}>Send the OTP again{of}</button>
        </>}
        {asking !== payout.id && <button type="button" className="ks-admin-edit" disabled={busy} onClick={() => setAsking(payout.id)}>Take back<span className="sr-only"> the payment of {rupees(payout.amountPaise)}</span></button>}
      </span>}
      {open && note.id === payout.id && <p className="ks-code-verify" role="status">{note.text}</p>}
      {open && codes && entering === payout.id && <OtpForm id={payout.id} busy={busy} verify={async code => {
        const error = await verify(payout.id, code)
        if (!error) setConfirmed(payout.id)
        return error
      }} />}
      {asking === payout.id && <Ask question={`Take back the note of ${rupees(payout.amountPaise)}? No money moves.`} yes="Yes, take it back" busy={busy}
        confirm={() => { setAsking(''); takeBack(payout.id) }} cancel={() => setAsking('')} />}
    </li>
  })}</ul>
}

export function MonthStatement({ statement, toPayPaise }: { statement: CodeStatement; toPayPaise: number }) {
  return <>
    {statement.orders.length ? <ul className="ks-code-list">{statement.orders.map(order => <li key={order.number}>
      <span>Order {order.number} · {day.format(new Date(order.day))} · {order.state === 'sent' ? 'sent' : order.state === 'waiting' ? 'not sent yet' : 'cancelled'}
        {' '}· sweets {rupees(order.sweetsPaise)} · commission {rupees(order.sharePaise)}</span>
      {order.flags.length > 0 && <span className="ks-code-check">{flagLine(order.flags)}</span>}
    </li>)}</ul> : <p>No orders in {monthName(statement.month)}.</p>}
    <a className="ks-admin-edit ks-code-link" href={whatsAppText(monthMessage(statement, toPayPaise))} target="_blank" rel="noreferrer">
      Send the month’s numbers on WhatsApp<span className="sr-only"> (opens in a new tab)</span></a>
  </>
}

// quiet: read the list again without moving the focus to its status line.
type PanelProps = { code: string; version: number; percentOff: number; owner: CodeOwner; csrfToken: string; changed: (text: string, quiet?: boolean) => void }

// The server's answers that mean what is on screen is old.
const STALE = ['PAYOUT_CHANGED', 'PAYOUT_VERIFIED', 'PAYOUT_TAKEN_BACK', 'VERSION_CONFLICT', 'NOT_FOUND']

/** What a person's code has brought and what is owed, with the buttons for it. */
export function OwnerPanel({ code, version, percentOff, owner, csrfToken, changed }: PanelProps) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [paying, setPaying] = useState(false)
  const [sent, setSent] = useState<SentPayment | null>(null)
  const [open, setOpen] = useState(false)
  const [month, setMonth] = useState(indiaMonth)
  const [statement, setStatement] = useState<CodeStatement | null>(null)
  const [read, setRead] = useState(0)
  const [changing, setChanging] = useState(false)
  const [copied, setCopied] = useState('')
  const link = codeLink(code, typeof location === 'undefined' ? '' : location.origin)

  useEffect(() => {
    if (!open || !month) return
    const request = new AbortController()
    // Read again after a change, the list stays where it is.
    setStatement(current => current?.month === month ? current : null)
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
      if (STALE.includes(reason ?? '')) { setRead(value => value + 1); changed(message) }
      return false
    } finally { setBusy(false) }
  }
  // The pay and OTP steps: the numbers are read again, and the focus stays where the owner is working.
  async function quietly<T>(run: () => Promise<T>): Promise<{ answer?: T; error?: string }> {
    if (busy) return {}
    setBusy(true)
    setError('')
    try {
      const answer = await run()
      setRead(value => value + 1)
      changed('', true)
      return { answer }
    } catch (err) {
      const { code: reason = '', message } = err as Error & { code?: string }
      if (STALE.includes(reason)) { setRead(value => value + 1); changed('', true) }
      return { error: OTP_ERRORS[reason] ?? message }
    } finally { setBusy(false) }
  }
  const payoutPath = (id: string) => `/${code}/payouts/${encodeURIComponent(id)}`
  const pay = async () => {
    const amountPaise = owner.toPayPaise
    setSent(null)
    const { answer, error } = await quietly(() => couponRequest<{ id: string; mail: PayoutMail }>('POST', `/${code}/payouts`, { amountPaise }, csrfToken))
    if (answer) { setPaying(false); setSent({ id: answer.id, mail: answer.mail, amountPaise }) } else if (error) setError(error)
  }
  // The line to show where "Send the OTP again" was pressed.
  const resend = async (id: string) => {
    const { answer, error } = await quietly(() => couponRequest<{ mail: PayoutMail }>('POST', payoutPath(id) + '/code', undefined, csrfToken))
    if (!answer) return error ?? ''
    return mailLine(answer.mail, owner.name, owner.email) + (answer.mail === 'SENT' ? ' The old OTP no longer works.' : '')
  }
  // Null once verified, or the words to show under the box.
  const verify = async (id: string, typed: string) => {
    const { answer, error } = await quietly(() => couponRequest<CodePayout>('POST', payoutPath(id) + '/verify', { code: typed }, csrfToken))
    if (answer) setSent(current => current?.id === id ? { ...current, verifiedAt: answer.verifiedAt } : current)
    return error ?? null
  }
  const takeBack = async (id: string) => {
    if (await write(() => couponRequest('DELETE', payoutPath(id), undefined, csrfToken), `Payment note for ${code} taken back.`)) setSent(current => current?.id === id ? null : current)
  }
  const save = async (change: object) => {
    if (await write(() => couponRequest('PATCH', '/' + code, { ...change, version }, csrfToken), `${code} saved.`)) setChanging(false)
  }
  async function copy() {
    try { await navigator.clipboard.writeText(link); setCopied('Link copied.') } catch { setCopied('Copy the link: ' + link) }
  }

  return <div className="ks-code-owner">
    <p><strong>{owner.name}</strong> · {owner.phone}{owner.email && ` · ${owner.email}`} · commission {owner.percent}%</p>
    <p>{owner.accountEnd ? 'Bank account ending ' + owner.accountEnd : owner.hasBank ? 'UPI ID added' : 'No bank details yet'}</p>
    <dl className="ks-code-numbers">
      <div><dt>Orders</dt><dd>{owner.orders}</dd></div>
      <div><dt>Sweets sold</dt><dd>{rupees(owner.sweetsPaise)}</dd></div>
      <div><dt>Commission</dt><dd>{rupees(owner.earnedPaise)}</dd></div>
      <div><dt>Waiting</dt><dd>{rupees(owner.waitingPaise)}</dd></div>
      <div><dt>Paid</dt><dd>{rupees(owner.paidPaise)}</dd></div>
      <div><dt>To pay</dt><dd>{rupees(Math.max(0, owner.toPayPaise))}</dd></div>
    </dl>
    {owner.toPayPaise < 0 && <p>{rupees(-owner.toPayPaise)} comes off the next payment.</p>}
    {owner.paidThisTaxYearPaise > TDS_LIMIT_PAISE && <p className="ks-code-check">Paid {rupees(owner.paidThisTaxYearPaise)} this tax year. Ask your accountant about 2% TDS.</p>}
    <div className="ks-admin-record-actions">
      {owner.toPayPaise > 0 && <button type="button" className="ks-admin-primary" aria-expanded={paying} disabled={busy} onClick={() => { setSent(null); setPaying(value => !value) }}>Send {rupees(owner.toPayPaise)}<span className="sr-only"> for {code}: show how to pay</span></button>}
      <button type="button" className="ks-admin-edit" onClick={() => void copy()}>Copy link<span className="sr-only"> for {code}</span></button>
      <a className="ks-admin-edit ks-code-link" href={whatsAppText(`Your code is ${code}. Your customers get ${percentOff}% off: ${link}`)} target="_blank" rel="noreferrer">
        Share on WhatsApp<span className="sr-only"> (opens in a new tab)</span></a>
      <button type="button" className="ks-admin-edit" aria-expanded={open} onClick={() => setOpen(value => !value)}>Orders and payments<span className="sr-only"> of {code}</span></button>
      <button type="button" className="ks-admin-edit" aria-expanded={changing} disabled={busy} onClick={() => setChanging(value => !value)}>Change the person<span className="sr-only"> of {code}</span></button>
    </div>
    {paying && owner.toPayPaise > 0 && <PayBox code={code} owner={owner} busy={busy} paid={() => void pay()} />}
    {sent && !paying && <OtpStep key={sent.id} sent={sent} name={owner.name} email={owner.email} busy={busy} verify={typed => verify(sent.id, typed)} resend={() => resend(sent.id)} />}
    <p className="ks-code-copied" role="status">{copied}</p>
    {changing && <ChangeOwner code={code} owner={owner} percentOff={percentOff} busy={busy} save={change => void save(change)} />}
    {open && <div className="ks-code-open">
      <Field label="Month"><input type="month" name={`month-${code}`} value={month} onChange={e => setMonth(e.target.value)} /></Field>
      {statement ? <>
        <MonthStatement statement={statement} toPayPaise={owner.toPayPaise} />
        <h4>Payments</h4>
        <Payouts payouts={statement.payouts} name={owner.name} codes={Boolean(owner.email) && sent?.mail !== 'OFF'} busy={busy} takeBack={id => void takeBack(id)} verify={verify} resend={resend} />
      </> : !error && <p role="status">Loading…</p>}
    </div>}
    {error && <p role="alert">{error}</p>}
  </div>
}

/** The admin order card: who gets what from this order. */
export function OrderShareLine({ share }: { share: OrderShare | null | undefined }) {
  if (!share) return null
  return <div className="ks-code-owner">
    <p>Shop {rupees(share.sweetsPaise - share.sharePaise)} · {share.name} commission {rupees(share.sharePaise)}</p>
    {share.flags.length > 0 && <p className="ks-code-check">{flagLine(share.flags)}</p>}
  </div>
}
