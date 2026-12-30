import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { EARN_NOTE, type CodeBank, type CodeOwner, type CodePayout, type CodeStatement, type OrderShare, type SavedBank, type ShareFlag } from '../../shared/codeGift'
import { Field } from '../components/Field'
import { reportFieldError, validFormEmail } from '../data/formValidation'
import { digitsOnly } from '../data/numberInput'
import { formatOfferPrice as rupees } from '../data/specialOfferClient'
import { CODE_PROBLEM, couponCode } from './CouponCheckout'
import { authWrite } from './PostgresCheckoutPayment'
import { storeEmail, storePhoneText } from '../data/storeContact'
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

/** An e-mail with a link to /received, written and ready. The shop sends it by hand, from its own Gmail. */
function compose(owner: { name: string; email: string }, subjectText: string, paragraphs: string[], phone: boolean) {
  const subject = encodeURIComponent(subjectText)
  const body = encodeURIComponent([
    `Hello ${owner.name.trim().split(/\s+/)[0]},`,
    ...paragraphs,
    'We never ask for an OTP, a PIN or a bank password.',
    `Thank you!\nSri Kanagadhara Sweets\n${storePhoneText}`,
  ].join('\n\n'))
  // A phone opens its own mail app; a computer opens the shop's Gmail in the browser.
  if (phone) return `mailto:${encodeURIComponent(owner.email).replace('%40', '@')}?subject=${subject}&body=${body}`
  return `https://mail.google.com/mail/?authuser=${encodeURIComponent(storeEmail)}&view=cm&fs=1&tf=cm&to=${encodeURIComponent(owner.email)}&su=${subject}&body=${body}`
}

export const receiptMail = (payout: { id: string; amountPaise: number }, owner: { name: string; email: string }, code: string, origin: string, phone: boolean) =>
  compose(owner, `We sent you ${rupees(payout.amountPaise)}`, [
    `we sent you ${rupees(payout.amountPaise)} for your code ${code}.`,
    'Please look in your bank account. When the money is there, open this link, sign in with Google using this Gmail and press the button "Yes, I got the money":',
    `${origin}/received#${payout.id}`,
  ], phone)

/** The one e-mail that checks a new address. */
export const checkMail = (key: string, owner: { name: string; email: string }, code: string, origin: string, phone: boolean) =>
  compose(owner, `Your code ${code} at Sri Kanagadhara Sweets`, [
    `you have your own code at Sri Kanagadhara Sweets: ${code}.`,
    'Please open this link, sign in with Google using this Gmail and press the button "Yes, this is my e-mail":',
    `${origin}/received#${key}`,
    'After that we can send you your money.',
    EARN_NOTE,
  ], phone)

type Person = { name: string; email: string | null }
type Paid = { id: string; amountPaise: number; verifiedAt: string | null }

const noAddress = (name: string) => `There is no e-mail address for ${name}. Click Change the person to add one.`
/** Why no e-mail can be sent to this person, or ''. */
const addressProblem = (email: string | null, name: string) =>
  !email ? noAddress(name) : isGmail(email) ? '' : `${name} needs a Gmail address. Click Change the person to add it.`

/** The "Send e-mail" link: Gmail in a new tab, or the phone's mail app. */
function MailLink({ href, about, big }: { href: (origin: string, phone: boolean) => string; about: string; big?: boolean }) {
  const phone = typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)')?.matches)
  return <a className={big ? 'ks-admin-primary ks-code-link ks-code-send' : 'ks-admin-edit ks-code-link'} href={href(typeof location === 'undefined' ? '' : location.origin, phone)} {...(phone ? {} : { target: '_blank', rel: 'noreferrer' })}>
    Send e-mail<span className="sr-only"> {about}{phone ? '' : ' (opens in a new tab)'}</span></a>
}

function SendEmail({ payout, code, owner, big }: { payout: Paid; code: string; owner: Person; big?: boolean }) {
  const { name, email } = owner
  const problem = addressProblem(email, name)
  if (!email || problem) return <span>{problem}</span>
  return <MailLink big={big} about={`for the payment of ${rupees(payout.amountPaise)}`} href={(origin, phone) => receiptMail(payout, { name, email }, code, origin, phone)} />
}

// The person confirmed it, signed in with their Gmail: not the bank.
const paidLine = (payout: Paid, name: string) => `✓ Paid ${rupees(payout.amountPaise)}. Confirmed by ${name} on ${longDay.format(new Date(payout.verifiedAt!))}.`
const verifiedLine = (at: string) => `✓ Gmail verified on ${longDay.format(new Date(at))}`
const waitingLine = (name: string) => `Waiting until ${name} signs in with this Gmail and says yes.`

/** A box that asks to send an e-mail, then waits for the person to press the button behind its link. */
function SendStep({ title, children, waiting, done }: { title: string; children: ReactNode; waiting: string; done: string }) {
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus() }, [])
  return <div className="ks-code-pay">
    <h4 ref={heading} tabIndex={-1}>{title}</h4>
    {!done && children}
    {/* Always there, so that the change is read out when the person has confirmed. */}
    <p role="status" className={done ? 'ks-code-check' : undefined}>{done || waiting}</p>
  </div>
}

/** The pay box after "Yes, I paid it". */
export function MailStep({ payout, code, owner }: { payout: Paid; code: string; owner: Person }) {
  return <SendStep title={`${rupees(payout.amountPaise)} to ${owner.name}`} done={payout.verifiedAt ? paidLine(payout, owner.name) : ''}
    waiting={owner.email ? waitingLine(owner.name) : ''}>
    {owner.email && <p>Now send {owner.name} the e-mail. Gmail opens with the finished message. Press Send there.</p>}
    <SendEmail payout={payout} code={code} owner={owner} big />
  </SendStep>
}

/** The e-mail address on a code's card, while the person has not confirmed it. `check`: the code or its address is new.
 *  Only the store owner gets the key, so only they can send. */
function AddressCheck({ code, owner, check }: { code: string; owner: CodeOwner; check: boolean }) {
  const { name, email, emailKey: key, emailVerifiedAt: verified } = owner
  if (!email || !isGmail(email)) return null
  const link = (big: boolean) => key && <MailLink big={big} about={`to check the e-mail address of ${name}`} href={(origin, phone) => checkMail(key, { name, email }, code, origin, phone)} />
  if (check && (key || verified)) return <SendStep title={`Check ${name}’s Gmail`} waiting={waitingLine(name)} done={verified ? verifiedLine(verified) + '.' : ''}>
    <p>Send {name} the e-mail. Gmail opens with the finished message. Press Send there.</p>
    {link(true)}
  </SendStep>
  return verified ? null : <div className="ks-admin-record-actions"><p>{name}’s Gmail is not verified yet.</p>{link(false)}</div>
}

/** The newest payment, on the card itself: confirmed or not, with the e-mail at hand. */
export function LastPayout({ payout, code, owner }: { payout: CodePayout; code: string; owner: Person }) {
  if (payout.verifiedAt) return <p className="ks-code-check">{paidLine(payout, owner.name)}</p>
  return <div className="ks-admin-record-actions">
    <p>{rupees(payout.amountPaise)} sent on {longDay.format(new Date(payout.paidAt))}. {owner.name} has not confirmed it yet.</p>
    <SendEmail payout={payout} code={code} owner={owner} />
  </div>
}

// lastPayout: null for every admin but the store owner, and only the owner's list has the real payment ids for a link.
type PayoutsProps = { payouts: CodePayout[]; code: string; owner: Person & { lastPayout: CodePayout | null }; busy: boolean; takeBack: (id: string) => void }

export function Payouts({ payouts, code, owner, busy, takeBack }: PayoutsProps) {
  const [asking, setAsking] = useState('')
  if (!payouts.length) return <p>No payments noted yet.</p>
  return <ul className="ks-code-list">{payouts.map(payout => {
    const open = !payout.voidedAt && !payout.verifiedAt
    return <li key={payout.id}>
      <span>{day.format(new Date(payout.paidAt))}: {rupees(payout.amountPaise)}{payout.voidedAt ? ' (taken back)' : ''}</span>
      {/* Then it can't be taken back. */}
      {payout.verifiedAt && !payout.voidedAt && <span className="ks-code-check">{paidLine(payout, owner.name)}</span>}
      {open && <span className="ks-code-check">Not confirmed yet</span>}
      {open && <span className="ks-admin-record-actions">
        {owner.lastPayout && <SendEmail payout={payout} code={code} owner={owner} />}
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
      <span>Order {order.number} · {day.format(new Date(order.day))} · {order.state === 'sent' ? 'sent' : order.state === 'waiting' ? 'not sent yet' : 'cancelled'}
        {' '}· sweets {rupees(order.sweetsPaise)} · commission {rupees(order.sharePaise)}</span>
      {order.flags.length > 0 && <span className="ks-code-check">{flagLine(order.flags, name)}</span>}
    </li>)}</ul> : <p>No orders in {monthName(statement.month)}.</p>}
    <a className="ks-admin-edit ks-code-link" href={whatsAppText(monthMessage(statement, toPayPaise))} target="_blank" rel="noreferrer">
      Send the month’s numbers on WhatsApp<span className="sr-only"> (opens in a new tab)</span></a>
  </>
}

// quiet: read the list again without moving the focus to its status line. check: the code whose address is new now.
type PanelProps = { code: string; version: number; percentOff: number; owner: CodeOwner; check?: boolean; csrfToken: string; changed: (text: string, quiet?: boolean, check?: string) => void }

// The server's answers that mean what is on screen is old.
const STALE = ['EMAIL_NOT_VERIFIED', 'PAYOUT_CHANGED', 'PAYOUT_VERIFIED', 'PAYOUT_TAKEN_BACK', 'VERSION_CONFLICT', 'NOT_FOUND']

/** What a person's code has brought and what is owed, with the buttons for it. */
export function OwnerPanel({ code, version, percentOff, owner, check = false, csrfToken, changed }: PanelProps) {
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
    {owner.toPayPaise < 0 && <p>{rupees(-owner.toPayPaise)} comes off the next payment.</p>}
    {owner.paidThisTaxYearPaise > TDS_LIMIT_PAISE && <p className="ks-code-check">Paid {rupees(owner.paidThisTaxYearPaise)} this tax year. Ask your accountant about 2% TDS.</p>}
    <AddressCheck code={code} owner={owner} check={check} />
    {/* An unconfirmed payment's line says it too. */}
    {addressProblem(owner.email, owner.name) && !(owner.lastPayout && !owner.lastPayout.verifiedAt) && <p>{addressProblem(owner.email, owner.name)}</p>}
    {owner.lastPayout && owner.lastPayout.id !== sent?.id && <LastPayout payout={owner.lastPayout} code={code} owner={owner} />}
    {/* No money before the person has said the address is theirs. */}
    {owner.toPayPaise > 0 && owner.email && !owner.emailVerifiedAt && <p>{rupees(owner.toPayPaise)} to pay. First {owner.name} must say yes in the e-mail.</p>}
    <div className="ks-admin-record-actions">
      {owner.toPayPaise > 0 && owner.emailVerifiedAt && <button type="button" className="ks-admin-primary" aria-expanded={paying} disabled={busy} onClick={() => { setSent(null); setPaying(value => !value) }}>Send {rupees(owner.toPayPaise)}<span className="sr-only"> for {code}: show how to pay</span></button>}
      <button type="button" className="ks-admin-edit" onClick={() => void copy()}>Copy link<span className="sr-only"> for {code}</span></button>
      <a className="ks-admin-edit ks-code-link" href={whatsAppText(`Your code is ${code}. Your customers get ${percentOff}% off: ${link}`)} target="_blank" rel="noreferrer">
        Share on WhatsApp<span className="sr-only"> (opens in a new tab)</span></a>
      <button type="button" className="ks-admin-edit" aria-expanded={open} onClick={() => setOpen(value => !value)}>Orders and payments<span className="sr-only"> of {code}</span></button>
      <button type="button" className="ks-admin-edit" aria-expanded={changing} disabled={busy} onClick={() => setChanging(value => !value)}>Change the person<span className="sr-only"> of {code}</span></button>
    </div>
    {paying && owner.toPayPaise > 0 && owner.emailVerifiedAt && <PayBox code={code} owner={owner} busy={busy} paid={() => void pay()} />}
    {sent && !paying && <MailStep key={sent.id} payout={owner.lastPayout?.id === sent.id ? owner.lastPayout : sent} code={code} owner={owner} />}
    <p className="ks-code-copied" role="status">{copied}</p>
    {changing && <ChangeOwner code={code} owner={owner} percentOff={percentOff} busy={busy} save={change => void save(change)} />}
    {open && <div className="ks-code-open">
      <Field label="Month"><input type="month" name={`month-${code}`} value={month} onChange={e => setMonth(e.target.value)} /></Field>
      {statement ? <>
        <MonthStatement statement={statement} name={owner.name} toPayPaise={owner.toPayPaise} />
        <h4>Payments</h4>
        <Payouts payouts={statement.payouts} code={code} owner={owner} busy={busy} takeBack={id => void takeBack(id)} />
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
