import { createContext, useContext, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { type CodeBank, type CodeOwner, type CodePayout, type CodeStatement, type OrderShare, type SavedBank, type ShareFlag } from '../../shared/codeGift'
import { Field } from '../components/Field'
import { reportFieldError, validFormEmail } from '../data/formValidation'
import { digitsOnly } from '../data/numberInput'
import { formatOfferPrice as rupees } from '../data/specialOfferClient'
import { CODE_PROBLEM, couponCode } from './CouponCheckout'
import { authWrite } from './PostgresCheckoutPayment'
import { codeMail, moneyMail, myCodeLink, type Mail } from '../../shared/codeMail'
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
/** Who an order's flag is about, and whether its commission counts. */
export function flagLine(flags: ShareFlag[], name: string) {
  if (flags.includes('OWNER')) return `No commission: this is ${name}’s own order (same phone number).`
  return flags.length ? `Please check: it goes to ${name}’s own address. The commission counts.` : ''
}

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
    ...waiting.length ? [`Not delivered yet: ${waiting.length}, commission ${sum(waiting, 'sharePaise')}`] : [],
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

// The person opens our links by signing in with Google, so only a Gmail address works (the server's rule, its words).
const isGmail = (email: string) => /^[^+@\s][^@\s]*@gmail\.com$/i.test(email)

/** What to send, or the box to fix and why. bank is null when all its boxes are empty.
 *  A new code needs an e-mail address; "Change the person" may empty it, which clears it on the server. */
export function ownerInput({ name, phone, email, percentOff, percent, ...bank }: OwnerFields, needEmail = true):
  { owner: { name: string; phone: string; email: string | null; percent: number }; percentOff: number; bank: CodeBank | null } | { field: string; problem: string } {
  if (!name.trim() || name.trim().length > 80) return { field: 'owner-name', problem: 'Enter the person’s name.' }
  if (!/^\d{10}$/.test(phone)) return { field: 'owner-phone', problem: 'Enter the 10-digit phone number.' }
  const mail = email.trim()
  if ((needEmail || mail) && !(validFormEmail(mail) && isGmail(mail))) return { field: 'owner-email', problem: "Use the person's Gmail address (name@gmail.com)." }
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
  { field: 'email', label: 'Gmail address', hint: 'The person signs in with Google using exactly this address.', max: 254, mode: 'email' },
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
function OwnerBoxes({ fields, change, busy, bankBusy = false, emailHint, children }: { fields: OwnerFields; change: (next: OwnerFields) => void; busy: boolean; bankBusy?: boolean; emailHint?: string; children?: ReactNode }) {
  const boxes = (list: Box[], off: boolean) => list.map(({ field, label, hint, max, only, mode }) => <Field key={field} label={label} hint={field === 'email' && emailHint ? emailHint : hint}>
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

export function AddOwnerCode({ csrfToken, added }: { csrfToken: string; added: (text: string, code: string) => void }) {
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
      added(`${sentCode} added for ${owner.name}.`, sentCode)
    } catch (err) {
      const { code: reason, message } = err as Error & { code?: string }
      if (reason === 'COUPON_EXISTS') reportFieldError(form, 'owner-code', message)
      else setError(message)
    } finally { setBusy(false) }
  }
  return <form className="ks-form ks-code-form" onSubmit={event => void submit(event)} noValidate aria-labelledby="owner-add-title">
    <h3 id="owner-add-title">Add a code for a person</h3>
    <p className="ks-field-hint">Ask the person first: we keep the name, phone number, Gmail address and bank details for the payments. The person should say that they earn money with the code.</p>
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

type OwnerChange = { percentOff: number; owner: { email: string | null; bank?: CodeBank | null } }

/** "Change the person": its own boxes, which go when it closes. An untouched bank part is not sent, so the server keeps it. */
export function ChangeOwner({ code, owner, percentOff, busy, save }: { code: string; owner: CodeOwner; percentOff: number; busy: boolean; save: (change: OwnerChange) => void }) {
  const [fields, setFields] = useState(() => ownerFields(owner, percentOff))
  const answer = useBank(code, owner.hasBank)
  useEffect(() => { if (answer?.bank) setFields(current => ({ ...current, ...bankFields(answer.bank!) })) }, [answer])
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const result = ownerInput(fields, false)
    if ('problem' in result) return reportFieldError(event.currentTarget, result.field, result.problem)
    const before = answer?.bank ? bankFields(answer.bank) : NO_BANK
    const touched = (['holder', 'account', 'ifsc', 'upi'] as const).some(key => fields[key] !== before[key])
    save({ percentOff: result.percentOff, owner: touched ? { ...result.owner, bank: result.bank } : result.owner })
  }
  return <form className="ks-form ks-code-form" onSubmit={submit} noValidate aria-label={`Change the person of ${code}`}>
    <OwnerBoxes fields={fields} change={setFields} busy={busy} bankBusy={owner.hasBank && !answer} emailHint="The person signs in with Google using exactly this address. Without one you can’t send money." />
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

const longDay = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' })

const here = () => typeof location === 'undefined' ? '' : location.origin

type Person = { name: string; email: string | null }
type Paid = { id: string; amountPaise: number; paidAt: string; verifiedAt: string | null; messageSentAt?: string | null }
// When the shop last sent a message (null: never). The server gives it to the store owner only.
type Messaged = CodeOwner & { codeMessageSentAt?: string | null }

const noAddress = (name: string) => `There is no Gmail for ${name}. Click Change the person to add one.`
/** Why no message can be sent to this person, or ''. */
const addressProblem = (email: string | null, name: string) =>
  !email ? noAddress(name) : isGmail(email) ? '' : `${name} needs a Gmail address. Click Change the person to add it.`

/** On the test shop the server writes to the shop's own Gmail only. */
export const TestShop = createContext(false)

const sentDay = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'long', timeZone: 'Asia/Kolkata' })
const sentClock = new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' })

type SendProps = { code: string; body: { message: 'code' } | { message: 'money'; payoutId: string }; name: string; sentAt?: string | null; csrfToken: string }

/** "Send to <name>'s Gmail": the shop sends the message itself. The browser says which one, never to whom or what.
 *  `email` is only shown: the saved address, so that a typing mistake is seen before anything goes out. */
function SendToGmail({ code, body, name, email, sentAt, csrfToken, about = '', small = false, children }: SendProps & { email: string; about?: string; small?: boolean; children?: ReactNode }) {
  const to = useId()
  const testShop = useContext(TestShop)
  const [sending, setSending] = useState(false)
  const [justSent, setJustSent] = useState('')
  const [error, setError] = useState('')
  const result = useRef<HTMLParagraphElement>(null)
  useEffect(() => { if (justSent) result.current?.focus() }, [justSent])
  const last = justSent || sentAt
  async function send() {
    if (sending) return
    setSending(true)
    setError('')
    try { setJustSent((await couponRequest<{ sentAt: string }>('POST', `/${code}/messages`, body, csrfToken)).sentAt) } catch (err) { setError((err as Error).message) }
    setSending(false)
  }
  const hidden = [last && 'to ' + name, about].filter(Boolean).join(' ')
  return <>
    {/* Focus comes here when it went: the button's words have changed. */}
    <p ref={result} tabIndex={-1} role="status" className="ks-code-sent">{last ? `✓ Sent, ${sentDay.format(new Date(last))}, ${sentClock.format(new Date(last))}` : ''}</p>
    <div className="ks-admin-record-actions">
      {/* Not "disabled": the button keeps the focus while it sends and after a failure. */}
      <button type="button" className={last || small ? 'ks-admin-edit' : 'ks-admin-primary ks-code-send'} aria-disabled={sending} aria-busy={sending} aria-describedby={to} onClick={() => void send()}>
        {sending ? 'Sending…' : last ? 'Send again' : `Send to ${name}’s Gmail`}{hidden && <span className="sr-only"> {hidden}</span>}
      </button>
      {children}
    </div>
    <p id={to} className="ks-code-to">Saved Gmail: <strong>{email}</strong></p>
    {error && <p role="alert" className="ks-code-error">{error}</p>}
    {testShop && <p className="ks-field-hint">Test shop: the message goes to the shop Gmail.</p>}
  </>
}

/** The message in small, its Send button and the page's link. For the store owner only. */
function SendMessage({ mail, ...send }: SendProps & { mail: Mail }) {
  const [copied, setCopied] = useState('')
  async function copy() {
    const link = myCodeLink(here())
    try { await navigator.clipboard.writeText(link); setCopied('Link copied.') } catch { setCopied('Copy the link: ' + link) }
  }
  return <>
    <p>Subject: <strong>{mail.subject}</strong></p>
    <div className="ks-code-preview" role="region" aria-label={`The message to ${send.name}`} tabIndex={0}>
      {/* A picture of the message: no scripts, no clicks. */}
      <iframe title={`Preview of the message to ${send.name}`} sandbox="" tabIndex={-1} loading="lazy" srcDoc={'<body style="margin:0;zoom:.5;overflow-x:hidden">' + mail.html} />
    </div>
    {/* A new address starts again: what went to the old one says nothing about it. */}
    <SendToGmail key={mail.to} email={mail.to} {...send}>
      <button type="button" className="ks-admin-edit" onClick={() => void copy()}>Copy link<span className="sr-only"> to the page, for {send.name}</span></button>
    </SendToGmail>
    <p className="ks-code-copied" role="status">{copied}</p>
  </>
}

/** One box from "send it" to "done": the message to send, what it waits for, and then that it is done. */
function MessageBox({ title, waiting, done, focus, children }: { title: string; waiting: string; done: ReactNode; focus: boolean; children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { if (focus) heading.current?.focus() }, [focus])
  return <div className={done ? undefined : 'ks-code-pay'}>
    {!done && <><h4 ref={heading} tabIndex={-1}>{title}</h4>{children}</>}
    {/* Always there, so that the change is read out when the person has done their part. */}
    <p role="status" className={done ? 'ks-code-done' : undefined}>{done || waiting}</p>
  </div>
}

// The person confirmed it, signed in with their Gmail: not the bank.
const paidLine = (payout: Pick<Paid, 'amountPaise' | 'verifiedAt'>, name: string) => <><strong>✓ Paid {rupees(payout.amountPaise)}</strong> Confirmed by {name}, {longDay.format(new Date(payout.verifiedAt!))}</>
const verifiedLine = (at: string) => <><strong>✓ Gmail verified</strong> {longDay.format(new Date(at))}</>

type AddressProps = { code: string; percentOff: number; owner: Messaged; storeOwner: boolean; check?: boolean; csrfToken: string }

/** The Gmail on a code's card, until the person has signed in with it once. `check`: the code or its address is new. */
export function AddressCheck({ code, percentOff, owner, storeOwner, check = false, csrfToken }: AddressProps) {
  const { name, email, percent, emailVerifiedAt: verified } = owner
  if (!email || !isGmail(email) || (verified && !check)) return null
  if (!storeOwner) return verified ? <p className="ks-code-done">{verifiedLine(verified)}</p> : <p>{name}’s Gmail is not verified yet.</p>
  return <MessageBox title={`Check ${name}’s Gmail`} waiting={`Waiting until ${name} opens the page and signs in.`} done={verified ? verifiedLine(verified) : ''} focus={check}>
    <SendMessage code={code} body={{ message: 'code' }} name={name} sentAt={owner.codeMessageSentAt} csrfToken={csrfToken} mail={codeMail({ name, email, code, percentOff, percent, origin: here() })} />
  </MessageBox>
}

/** The newest payment, on the card itself: confirmed, or waiting with its message to send. */
export function LastPayout({ payout, code, owner, storeOwner, focus = false, csrfToken }: { payout: Paid; code: string; owner: Person; storeOwner: boolean; focus?: boolean; csrfToken: string }) {
  const { name, email } = owner
  const problem = addressProblem(email, name)
  const title = `${rupees(payout.amountPaise)} sent on ${longDay.format(new Date(payout.paidAt))}`
  const done = payout.verifiedAt ? paidLine(payout, name) : ''
  if (!storeOwner) return done ? <p className="ks-code-done">{done}</p> : <p>{title}. {name} has not confirmed it yet.</p>
  return <MessageBox title={title} waiting={problem || `Waiting until ${name} opens the page and says yes.`} done={done} focus={focus}>
    {!problem && <SendMessage code={code} body={{ message: 'money', payoutId: payout.id }} name={name} sentAt={payout.messageSentAt} csrfToken={csrfToken}
      mail={moneyMail({ name, email: email!, code, amountPaise: payout.amountPaise, paidAt: payout.paidAt, origin: here() })} />}
  </MessageBox>
}

// lastPayout: null for every admin but the store owner, and only the owner's list has the real payment ids for a link.
type PayoutsProps = { payouts: (CodePayout & Paid)[]; code: string; owner: Person & { lastPayout: CodePayout | null }; busy: boolean; takeBack: (id: string) => void; csrfToken: string }

export function Payouts({ payouts, code, owner, busy, takeBack, csrfToken }: PayoutsProps) {
  const [asking, setAsking] = useState('')
  if (!payouts.length) return <p>No payments noted yet.</p>
  return <ul className="ks-code-list">{payouts.map(payout => {
    const open = !payout.voidedAt && !payout.verifiedAt
    return <li key={payout.id}>
      <span>{day.format(new Date(payout.paidAt))}: {rupees(payout.amountPaise)}{payout.voidedAt ? ' (taken back)' : ''}</span>
      {/* Then it can't be taken back. */}
      {payout.verifiedAt && !payout.voidedAt && <span className="ks-code-check">{paidLine(payout, owner.name)}</span>}
      {open && <span className="ks-code-check">Not confirmed yet</span>}
      {open && owner.lastPayout && (addressProblem(owner.email, owner.name) ? <span>{addressProblem(owner.email, owner.name)}</span>
        : <div className="ks-code-send-list"><SendToGmail key={owner.email} code={code} body={{ message: 'money', payoutId: payout.id }} name={owner.name} email={owner.email!} sentAt={payout.messageSentAt}
          csrfToken={csrfToken} about={`for the payment of ${rupees(payout.amountPaise)}`} small /></div>)}
      {open && <span className="ks-admin-record-actions">
        {owner.lastPayout && asking !== payout.id && <button type="button" className="ks-admin-edit" disabled={busy} onClick={() => setAsking(payout.id)}>Take back<span className="sr-only"> the payment of {rupees(payout.amountPaise)}</span></button>}
      </span>}
      {asking === payout.id && <Ask question={`Take back the note of ${rupees(payout.amountPaise)}? No money moves.`} yes="Yes, take it back" busy={busy}
        confirm={() => { setAsking(''); takeBack(payout.id) }} cancel={() => setAsking('')} />}
    </li>
  })}</ul>
}

export function MonthStatement({ statement, name, toPayPaise }: { statement: CodeStatement; name: string; toPayPaise: number }) {
  return <>
    {statement.orders.length ? <ul className="ks-code-list">{statement.orders.map(order => <li key={order.number}>
      <span>Order {order.number} · {day.format(new Date(order.day))} · {order.state === 'delivered' ? 'delivered' : order.state === 'waiting' ? 'not delivered yet' : 'cancelled'}
        {' '}· sweets {rupees(order.sweetsPaise)} · commission {rupees(order.sharePaise)}</span>
      {order.flags.length > 0 && <span className="ks-code-check">{flagLine(order.flags, name)}</span>}
    </li>)}</ul> : <p>No orders in {monthName(statement.month)}.</p>}
    <a className="ks-admin-edit ks-code-link" href={whatsAppText(monthMessage(statement, toPayPaise))} target="_blank" rel="noreferrer">
      Send the month’s numbers on WhatsApp<span className="sr-only"> (opens in a new tab)</span></a>
  </>
}

// quiet: read the list again without moving the focus to its status line. check: the code whose address is new now.
type PanelProps = { code: string; version: number; percentOff: number; owner: Messaged; storeOwner: boolean; check?: boolean; csrfToken: string; changed: (text: string, quiet?: boolean, check?: string) => void }

// The server's answers that mean what is on screen is old.
const STALE = ['EMAIL_NOT_VERIFIED', 'PAYOUT_CHANGED', 'PAYOUT_VERIFIED', 'PAYOUT_TAKEN_BACK', 'VERSION_CONFLICT', 'NOT_FOUND']

/** What a person's code has brought and what is owed, with the buttons for it. */
export function OwnerPanel({ code, version, percentOff, owner, storeOwner, check = false, csrfToken, changed }: PanelProps) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [paying, setPaying] = useState(false)
  const [sent, setSent] = useState<CodePayout | null>(null)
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
  }, [code, open, month, read, owner.lastPayout?.verifiedAt])

  async function write(run: () => Promise<unknown>, done: string, quiet = false, check = '') {
    if (busy) return false
    setBusy(true)
    setError('')
    try { await run(); setRead(value => value + 1); changed(done, quiet, check); return true } catch (err) {
      const { code: reason, message } = err as Error & { code?: string }
      setError(message)
      if (STALE.includes(reason ?? '')) { setRead(value => value + 1); changed(message) }
      return false
    } finally { setBusy(false) }
  }
  const payoutPath = (id: string) => `/${code}/payouts/${encodeURIComponent(id)}`
  const pay = async () => {
    const amountPaise = owner.toPayPaise
    let made: CodePayout | undefined
    setSent(null)
    // Quiet: the pay box goes on to its next step and keeps the focus.
    if (await write(async () => { made = await couponRequest<CodePayout>('POST', `/${code}/payouts`, { amountPaise }, csrfToken) },
      `Noted: ${rupees(amountPaise)} paid for ${code}.`, true) && made) { setPaying(false); setSent(made) }
  }
  const takeBack = async (id: string) => {
    if (await write(() => couponRequest('DELETE', payoutPath(id), undefined, csrfToken), `Payment note for ${code} taken back.`)) setSent(current => current?.id === id ? null : current)
  }
  const save = async (change: OwnerChange) => {
    const { email } = change.owner
    if (await write(() => couponRequest('PATCH', '/' + code, { ...change, version }, csrfToken), `${code} saved.`, false, email && email.toLowerCase() !== owner.email?.toLowerCase() ? code : '')) setChanging(false)
  }
  async function copy() {
    try { await navigator.clipboard.writeText(link); setCopied('Link copied.') } catch { setCopied('Copy the link: ' + link) }
  }
  // The payment just noted, until the list has it; then the list's newest, with the person's yes when it comes.
  const latest = sent && owner.lastPayout?.id !== sent.id ? sent : owner.lastPayout

  return <div className="ks-code-owner">
    <p><strong>{owner.name}</strong> · {owner.phone}{owner.email && ` · ${owner.email}`}{owner.email && owner.emailVerifiedAt && <span className="ks-code-check"> {verifiedLine(owner.emailVerifiedAt)}</span>} · commission {owner.percent}%</p>
    <p>{owner.accountEnd ? 'Bank account ending ' + owner.accountEnd : owner.hasBank ? 'UPI ID added' : 'No bank details yet'}</p>
    <dl className="ks-code-numbers">
      <div><dt>Orders</dt><dd>{owner.orders}</dd></div>
      <div><dt>Sweets sold</dt><dd>{rupees(owner.sweetsPaise)}</dd></div>
      <div><dt>Commission</dt><dd>{rupees(owner.earnedPaise)}</dd></div>
      <div><dt>Waiting</dt><dd>{rupees(owner.waitingPaise)}</dd></div>
      <div><dt>Paid</dt><dd>{rupees(owner.paidPaise)}</dd></div>
      <div><dt>To pay</dt><dd>{rupees(Math.max(0, owner.toPayPaise))}</dd></div>
    </dl>
    {owner.waitingPaise > 0 && <p>{rupees(owner.waitingPaise)} waits: you can pay it after the delivery is confirmed with the customer’s code.</p>}
    {owner.toPayPaise < 0 && <p>{rupees(-owner.toPayPaise)} comes off the next payment.</p>}
    {owner.paidThisTaxYearPaise > TDS_LIMIT_PAISE && <p className="ks-code-check">Paid {rupees(owner.paidThisTaxYearPaise)} this tax year. Ask your accountant about 2% TDS.</p>}
    <AddressCheck code={code} percentOff={percentOff} owner={owner} storeOwner={storeOwner} check={check} csrfToken={csrfToken} />
    {/* An unconfirmed payment's line says it too. */}
    {addressProblem(owner.email, owner.name) && !(storeOwner && latest && !latest.verifiedAt) && <p>{addressProblem(owner.email, owner.name)}</p>}
    {latest && <LastPayout key={latest.id} payout={latest} code={code} owner={owner} storeOwner={storeOwner} focus={latest.id === sent?.id} csrfToken={csrfToken} />}
    {/* No money before the person has said the address is theirs. */}
    {owner.toPayPaise > 0 && owner.email && !owner.emailVerifiedAt && <p>{rupees(owner.toPayPaise)} to pay. First {owner.name} must sign in on the page.</p>}
    <div className="ks-admin-record-actions">
      {owner.toPayPaise > 0 && owner.emailVerifiedAt && <button type="button" className="ks-admin-primary" aria-expanded={paying} disabled={busy} onClick={() => { setSent(null); setPaying(value => !value) }}>Send {rupees(owner.toPayPaise)}<span className="sr-only"> for {code}: show how to pay</span></button>}
      <button type="button" className="ks-admin-edit" onClick={() => void copy()}>Copy shop link<span className="sr-only"> for {code}</span></button>
      <a className="ks-admin-edit ks-code-link" href={whatsAppText(`Your code is ${code}. Your customers get ${percentOff}% off: ${link}`)} target="_blank" rel="noreferrer">
        Share on WhatsApp<span className="sr-only"> (opens in a new tab)</span></a>
      <button type="button" className="ks-admin-edit" aria-expanded={open} onClick={() => setOpen(value => !value)}>Orders and payments<span className="sr-only"> of {code}</span></button>
      <button type="button" className="ks-admin-edit" aria-expanded={changing} disabled={busy} onClick={() => setChanging(value => !value)}>Change the person<span className="sr-only"> of {code}</span></button>
    </div>
    {paying && owner.toPayPaise > 0 && owner.emailVerifiedAt && <PayBox code={code} owner={owner} busy={busy} paid={() => void pay()} />}
    <p className="ks-code-copied" role="status">{copied}</p>
    {changing && <ChangeOwner code={code} owner={owner} percentOff={percentOff} busy={busy} save={change => void save(change)} />}
    {open && <div className="ks-code-open">
      <Field label="Month"><input type="month" name={`month-${code}`} value={month} onChange={e => setMonth(e.target.value)} /></Field>
      {statement ? <>
        <MonthStatement statement={statement} name={owner.name} toPayPaise={owner.toPayPaise} />
        <h4>Payments</h4>
        <Payouts payouts={statement.payouts} code={code} owner={owner} busy={busy} takeBack={id => void takeBack(id)} csrfToken={csrfToken} />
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
    {share.flags.length > 0 && <p className="ks-code-check">{flagLine(share.flags, share.name)}</p>}
  </div>
}
