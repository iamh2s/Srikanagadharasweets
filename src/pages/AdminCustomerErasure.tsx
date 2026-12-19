import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Field } from '../components/Field'
import { reportFieldError } from '../data/formValidation'
import { authWrite } from './PostgresCheckoutPayment'

// Super Admin "Delete a customer's data" (docs/customer-data-deletion-spec.md §8). The server matches, checks and erases;
// this page only shows its preview, the admin's ticks and its answers. The identifier stays in memory: never in the URL or storage.

type Blocked = { code: string; orders?: string[] } | null | undefined
export type PreviewCustomer = {
  ref: string; maskedEmail: string | null; maskedPhone: string | null; createdAt: string; orders: number; openOrders: number
  addresses: number; signIn: string; largeOrders?: number; blocked?: Blocked
}
export type PreviewEnquiry = { id: string; createdAt: string; maskedEmail: string | null; maskedPhone: string | null; source: string; blocked?: Blocked }
export type PreviewGiftOrder = {
  id: string; orderNumber: string; createdAt: string; maskedPhone: string | null; open: boolean; large?: boolean; adminNote?: boolean; blocked?: Blocked
}
export type ErasurePreviewData = {
  customers: PreviewCustomer[]; enquiries: PreviewEnquiry[]; giftOrders: PreviewGiftOrder[]
  erasuresLeftToday?: number; previewHash?: string
}
export type Ticks = { customers: string[]; enquiries: string[]; giftOrders: string[] }
export type ErasureRecord = { id: string; createdAt: string; admin?: string; customers: number; enquiries: number; orders: number; followUpState: 'PENDING' | 'DONE' | 'FAILED' }

const noTicks: Ticks = { customers: [], enquiries: [], giftOrders: [] }
const IDENTIFIER_PROBLEM = 'Enter an email address or a 10-digit mobile number.'
const istDay = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' })
const day = (iso: string) => istDay.format(new Date(iso))
const count = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`

/** '' when the text can be looked up: an email, or a mobile number with an optional +91 or 0. The server normalizes it again. */
export function identifierProblem(text: string) {
  const value = text.trim()
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return ''
  const digits = value.replace(/[\s-]/g, '').replace(/^(\+91|0)/, '')
  return /^[6-9]\d{9}$/.test(digits) ? '' : IDENTIFIER_PROBLEM
}

/** What the current ticks would erase and keep, in plain words, from the preview's per-item counts (§5). */
export function eraseSummary(preview: ErasurePreviewData, ticks: Ticks) {
  const customers = preview.customers.filter(item => ticks.customers.includes(item.ref))
  const gifts = preview.giftOrders.filter(item => ticks.giftOrders.includes(item.id))
  const enquiries = ticks.enquiries.length
  const addresses = customers.reduce((sum, item) => sum + item.addresses, 0)
  const orders = customers.reduce((sum, item) => sum + item.orders, 0) + gifts.length
  // Rev 2.1: a buyer's erasure keeps the buyer's name and address on an order of ₹50,000 or more; a gift receiver's keeps only the delivery address.
  const large = customers.reduce((sum, item) => sum + (item.largeOrders ?? 0), 0)
  const largeGifts = gifts.filter(item => item.large).length
  const erase = [
    customers.length && `name, email and phone on ${count(customers.length, 'account')}`,
    addresses && count(addresses, 'saved address', 'saved addresses'),
    enquiries && count(enquiries, 'enquiry', 'enquiries'),
    orders && `contact details on ${count(orders, 'order')}`,
    customers.length && (customers.length === 1 ? 'sign-in account' : `${customers.length} sign-in accounts`),
  ].filter((line): line is string => Boolean(line))
  const keep = [
    orders && `${count(orders, 'order')}: items, amounts, dates, state and PIN, for tax records`,
    orders && 'payments and refunds',
    large && `on ${count(large, 'order')} of ₹50,000 or more: the buyer’s name and address, until the tax retention ends`,
    largeGifts && `on ${count(largeGifts, 'gift order')} of ₹50,000 or more: the delivery address, until the tax retention ends`,
  ].filter((line): line is string => Boolean(line))
  return { erase, keep }
}

/** The server takes at most 20 ids in each list (§5 step 1). */
export const tooManyTicked = (ticks: Ticks) => Object.values(ticks).some(ids => ids.length > 20)
const ticked = (ticks: Ticks) => ticks.customers.length + ticks.enquiries.length + ticks.giftOrders.length
/** The Erase button works only with at least one tick and DELETE typed exactly. */
export const canErase = (ticks: Ticks, typed: string) => ticked(ticks) > 0 && !tooManyTicked(ticks) && typed === 'DELETE'

export const erasureBody = (identifier: string, preview: ErasurePreviewData, ticks: Ticks) => ({
  identifier, previewHash: preview.previewHash, customerRefs: ticks.customers, enquiryIds: ticks.enquiries, orderIds: ticks.giftOrders, confirm: 'DELETE',
})

/** A Super Admin erasure call (POST only, so the identifier travels in the body). A refusal carries the server's code and text. */
export async function erasureRequest<T = Record<string, unknown>>(path: string, body: unknown, csrfToken: string, idempotencyKey?: string): Promise<T> {
  const response = await fetch('/api/v1/admin/customer-erasures' + path, {
    method: 'POST', cache: 'no-store', headers: authWrite(csrfToken, idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined), body: JSON.stringify(body),
  }).catch(() => null)
  const answer = await response?.json().catch(() => null)
  if (!response?.ok) throw Object.assign(new Error(answer?.error?.message ?? 'The shop’s server couldn’t be reached. Try again in a minute.'),
    { code: answer?.error?.code as string | undefined, status: response?.status ?? 0 })
  return answer?.data as T
}

/** The erasure list. A refusal carries the server's code, since the list needs the same recent sign-in as the other three routes. */
export async function fetchErasures(signal?: AbortSignal): Promise<ErasureRecord[]> {
  const response = await fetch('/api/v1/admin/customer-erasures', { cache: 'no-store', signal })
  const body = await response.json().catch(() => null)
  if (!response.ok || !Array.isArray(body?.data)) throw Object.assign(new Error(body?.error?.message ?? 'The erasure list could not be loaded.'), { code: body?.error?.code as string | undefined })
  return body.data
}

/** What a refusal does to the page: its text shows, REAUTH_REQUIRED offers a fresh sign-in, and a preview it made out of date is dropped. */
export const refusal = (code: string | undefined, message: string) => ({
  text: message,
  reauth: code === 'REAUTH_REQUIRED',
  stale: ['PREVIEW_CHANGED', 'SELECTION_INVALID', 'OPEN_ORDER', 'PAYMENT_IN_REVIEW', 'ADMIN_ACCOUNT'].includes(code ?? ''),
})

const reason = (blocked: NonNullable<Blocked>) => blocked.code === 'OPEN_ORDER'
  ? (blocked.orders?.length ? `Open order ${blocked.orders.join(', ')}` : 'An open order') + ': finish or cancel it first.'
  : blocked.code === 'PAYMENT_IN_REVIEW'
    ? `Payment or refund still being checked${blocked.orders?.length ? ' on order ' + blocked.orders.join(', ') : ''}: wait until it is settled.`
    : blocked.code === 'ADMIN_ACCOUNT' ? 'This is an admin account: remove it in Super Admin management first.'
      : 'This item can’t be erased now.'

function Item({ name, label, detail, blocked, checked, toggle, flag }: {
  name: string; label: string; detail: string; blocked?: Blocked; checked: boolean; toggle: () => void; flag?: string
}) {
  const why = blocked ? reason(blocked) : ''
  return <li className="ks-admin-erasure-item">
    <label>
      <input type="checkbox" name={name} checked={checked} disabled={Boolean(blocked)} onChange={toggle}
        aria-describedby={why || flag ? name + '-note' : undefined} />
      <span><b>{label}</b> · {detail}</span>
    </label>
    {(why || flag) && <p id={name + '-note'}>{[why, flag].filter(Boolean).join(' ')}</p>}
  </li>
}

/** The three groups the identifier matched, masked and unticked, with each blocked item's reason. */
export function ErasurePreview({ preview, ticks, toggle }: { preview: ErasurePreviewData; ticks: Ticks; toggle: (group: keyof Ticks, id: string) => void }) {
  const found = preview.customers.length + preview.enquiries.length + preview.giftOrders.length
  const masked = (email: string | null, phone: string | null) => [email, phone].filter(Boolean).join(' · ') || 'No contact on file'
  return <div className="ks-admin-erasure-preview">
    {preview.erasuresLeftToday !== undefined && <p>Erasures left today: {preview.erasuresLeftToday}</p>}
    {!found ? <p>Nothing matches. Tell the person we hold no data we could confirm as theirs.</p> : <>
      <p>Tick only what the confirmed requester owns. One phone can belong to several people.</p>
      {preview.customers.length > 0 && <fieldset><legend>Accounts</legend><ul>{preview.customers.map(item =>
        <Item key={item.ref} name={'erase-customer-' + item.ref} checked={ticks.customers.includes(item.ref)} toggle={() => toggle('customers', item.ref)}
          blocked={item.blocked} label={masked(item.maskedEmail, item.maskedPhone)}
          detail={`${item.signIn === 'google' ? 'Google or email' : item.signIn === 'phone' ? 'Phone' : item.signIn} sign-in since ${day(item.createdAt)}, ${count(item.orders, 'order')}, ${count(item.addresses, 'saved address', 'saved addresses')}`} />)}
      </ul></fieldset>}
      {preview.enquiries.length > 0 && <fieldset><legend>Enquiries</legend><ul>{preview.enquiries.map(item =>
        <Item key={item.id} name={'erase-enquiry-' + item.id} checked={ticks.enquiries.includes(item.id)} toggle={() => toggle('enquiries', item.id)}
          blocked={item.blocked} label={masked(item.maskedEmail, item.maskedPhone)} detail={`sent ${day(item.createdAt)}`} />)}
      </ul></fieldset>}
      {preview.giftOrders.length > 0 && <fieldset><legend>Gift orders</legend><ul>{preview.giftOrders.map(item =>
        <Item key={item.id} name={'erase-gift-' + item.id} checked={ticks.giftOrders.includes(item.id)} toggle={() => toggle('giftOrders', item.id)}
          blocked={item.blocked} label={'Order ' + item.orderNumber} detail={`delivered to ${item.maskedPhone ?? 'this person'}, placed ${day(item.createdAt)}`}
          flag={item.adminNote ? 'Has an admin note: check it by hand.' : undefined} />)}
      </ul></fieldset>}
    </>}
  </div>
}

/** The lookup: one field, never in the URL or the browser's memory. */
export function ErasureFind({ value, change, find, busy }: { value: string; change: (value: string) => void; find: (form: HTMLFormElement) => void; busy: boolean }) {
  return <form className="ks-form ks-admin-zone-fields" noValidate onSubmit={event => { event.preventDefault(); find(event.currentTarget) }}>
    <p className="ks-field-hint">Act only on a request from, or confirmed through, the email or phone on file. Confirm a phone request by a reply from that number or by calling it back, never by the caller ID of an incoming call.</p>
    <Field label="Email or phone">
      <input name="erasure-identifier" autoComplete="off" spellCheck={false} value={value} disabled={busy} onChange={event => change(event.target.value)} />
    </Field>
    <button type="submit" className="ks-admin-primary" disabled={busy} aria-busy={busy}>Find</button>
  </form>
}

const followUp = { DONE: 'Follow-up done', PENDING: 'Follow-up pending, retrying', FAILED: 'Follow-up still to finish' }
/** Every erasure, newest first, with no personal data. */
export function ErasureList({ erasures, busy, retry }: { erasures: ErasureRecord[]; busy: boolean; retry: (id: string) => void }) {
  if (!erasures.length) return <p>No erasures yet.</p>
  return <ol className="ks-admin-erasure-list">{erasures.map(item => {
    const what = `${count(item.customers, 'account')}, ${count(item.enquiries, 'enquiry', 'enquiries')}, ${count(item.orders, 'order')}`
    return <li key={item.id}>
      <p>{day(item.createdAt)}{item.admin && <> · {item.admin}</>} · {what} · {followUp[item.followUpState]}</p>
      {item.followUpState === 'FAILED' && <button type="button" className="ks-admin-edit" disabled={busy} onClick={() => retry(item.id)}>
        Retry<span className="sr-only"> the follow-up of the erasure on {day(item.createdAt)}, {what}</span></button>}
    </li>
  })}</ol>
}

/** The section: Find, the preview with its ticks, the typed DELETE, the result and every past erasure. */
export function CustomerErasureAdmin({ csrfToken, signOut }: { csrfToken: string; signOut: () => void }) {
  const [identifier, setIdentifier] = useState('')
  // The identifier the preview was found with: erasing sends the same one.
  const looked = useRef('')
  const [preview, setPreview] = useState<ErasurePreviewData | null>(null)
  const [ticks, setTicks] = useState<Ticks>(noTicks)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ text: string; reauth: boolean } | null>(null)
  const [status, setStatus] = useState('')
  const [announce, setAnnounce] = useState(0)
  const [erasures, setErasures] = useState<ErasureRecord[] | null>(null)
  const [reload, setReload] = useState(0)
  const statusLine = useRef<HTMLParagraphElement>(null)
  const alertLine = useRef<HTMLParagraphElement>(null)
  const previewTitle = useRef<HTMLHeadingElement>(null)
  // One Idempotency-Key per erase intent: reused when the answer is lost, new when the ticks change.
  const intent = useRef<{ text: string; key: string } | null>(null)
  useEffect(() => { if (announce) statusLine.current?.focus() }, [announce])
  useEffect(() => { if (preview) previewTitle.current?.focus() }, [preview])
  // A refusal takes focus, so the server's text is read.
  useEffect(() => { if (error) alertLine.current?.focus() }, [error])
  useEffect(() => {
    const request = new AbortController()
    fetchErasures(request.signal).then(list => { if (!request.signal.aborted) setErasures(list) })
      .catch((failed: Error & { code?: string }) => { if (!request.signal.aborted) setError(refusal(failed.code, failed.message || 'The erasure list could not be loaded.')) })
    return () => request.abort()
  }, [reload])

  const report = (text: string) => { setStatus(text); setAnnounce(value => value + 1) }
  function refused(err: unknown) {
    const { code, message } = err as Error & { code?: string }
    const { text, reauth, stale } = refusal(code, message)
    setError({ text, reauth })
    // Something changed since the preview: it is dropped, and the admin finds again (a blocked item then shows greyed with its reason).
    if (stale) { setPreview(null); setTicks(noTicks); setTyped('') }
  }
  function forget() { setPreview(null); setTicks(noTicks); setTyped(''); intent.current = null; looked.current = '' }

  async function find(form: HTMLFormElement) {
    if (busy) return
    const problem = identifierProblem(identifier)
    if (problem) return reportFieldError(form, 'erasure-identifier', problem)
    setBusy(true)
    setError(null)
    setStatus('')
    forget()
    try {
      const found = await erasureRequest<ErasurePreviewData>('/preview', { identifier: identifier.trim() }, csrfToken)
      looked.current = identifier.trim()
      setPreview(found)
    } catch (err) { refused(err) } finally { setBusy(false) }
  }

  async function erase(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !preview || !canErase(ticks, typed)) return
    const body = erasureBody(looked.current, preview, ticks)
    const text = JSON.stringify(body)
    if (intent.current?.text !== text) intent.current = { text, key: crypto.randomUUID() }
    setBusy(true)
    setError(null)
    try {
      const done = await erasureRequest<{ followUp: 'done' | 'pending' }>('', body, csrfToken, intent.current.key)
      // The result shows; the identifier leaves the page.
      setIdentifier('')
      forget()
      report(done.followUp === 'done' ? 'Erased. Follow-up: done.' : 'Erased. Follow-up: pending, retrying.')
      setReload(value => value + 1)
    } catch (err) {
      // A refusal is final for this intent; a lost answer keeps the key for the retry.
      if ((err as { status?: number }).status) intent.current = null
      refused(err)
    } finally { setBusy(false) }
  }

  async function retry(id: string) {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const done = await erasureRequest<{ followUp?: string }>(`/${encodeURIComponent(id)}/retry`, undefined, csrfToken)
      report(done?.followUp === 'done' ? 'Follow-up finished.' : 'Follow-up started again.')
      setReload(value => value + 1)
    } catch (err) { refused(err) } finally { setBusy(false) }
  }

  const toggle = (group: keyof Ticks, id: string) => setTicks(current => ({
    ...current, [group]: current[group].includes(id) ? current[group].filter(value => value !== id) : [...current[group], id],
  }))
  const summary = preview && eraseSummary(preview, ticks)

  return <section className="ks-admin-panel" aria-labelledby="erasure-title">
    <div className="ks-admin-panel-title"><h2 id="erasure-title">Delete a customer’s data</h2></div>
    <div className="ks-admin-zones">
      <ErasureFind value={identifier} busy={busy} find={form => void find(form)}
        change={value => { setIdentifier(value); if (preview) forget() }} />
      <p className="ks-admin-status" role="status" ref={statusLine} tabIndex={-1}>{status}</p>
      {error && <div className="ks-admin-tools"><p role="alert" ref={alertLine} tabIndex={-1}>{error.text}</p>
        {error.reauth && <button className="ks-admin-edit" type="button" onClick={signOut}>Sign in again</button>}</div>}
      {preview && summary && <form className="ks-form" noValidate onSubmit={event => void erase(event)} aria-labelledby="erasure-preview-title">
        <h3 id="erasure-preview-title" ref={previewTitle} tabIndex={-1}>What we found</h3>
        <ErasurePreview preview={preview} ticks={ticks} toggle={(group, id) => { toggle(group, id); intent.current = null }} />
        {summary.erase.length > 0 && <div aria-live="polite">
          <h4>Erase</h4><ul>{summary.erase.map(line => <li key={line}>{line}</li>)}</ul>
          {summary.keep.length > 0 && <><h4>Keep</h4><ul>{summary.keep.map(line => <li key={line}>{line}</li>)}</ul></>}
        </div>}
        {tooManyTicked(ticks) && <p role="alert">Tick at most 20 in each group, and erase the rest in a second round.</p>}
        {ticked(ticks) > 0 && <>
          <Field label="Type DELETE to erase the ticked items. This can’t be undone.">
            <input name="erasure-confirm" autoComplete="off" spellCheck={false} autoCapitalize="characters" value={typed} disabled={busy}
              onChange={event => setTyped(event.target.value)} />
          </Field>
          <button type="submit" className="ks-admin-primary" disabled={busy || !canErase(ticks, typed)} aria-busy={busy}>Erase the ticked items</button>
        </>}
      </form>}
      <h3>All erasures</h3>
      {erasures ? <ErasureList erasures={erasures} busy={busy} retry={id => void retry(id)} /> : !error && <p role="status">Loading the erasures…</p>}
    </div>
  </section>
}
