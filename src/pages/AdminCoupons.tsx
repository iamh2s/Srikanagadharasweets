import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Field } from '../components/Field'
import { reportFieldError } from '../data/formValidation'
import { digitsOnly } from '../data/numberInput'
import { CODE_PROBLEM, couponCode } from './CouponCheckout'
import { AddOwnerCode, OwnerPanel, couponRequest } from './AdminCodeOwner'
import type { CodeOwner } from '../../shared/codeGift'

// R17 (docs/coupon-codes-spec.md): admins add, change, turn off or on, and delete coupon codes. The server checks every rule again.

export type Coupon = { code: string; percentOff: number; active: boolean; version: number; updatedAt: string; owner?: CodeOwner | null }
type CouponFields = { code: string; percent: string }
export { couponRequest }

const PERCENT_PROBLEM = 'Enter a whole percent from 1 to 90.'
const percentOff = (text: string) => /^\d{1,2}$/.test(text.trim()) && Number(text) >= 1 && Number(text) <= 90 ? Number(text) : null

/** What to send for a new coupon, or the box to fix and why. */
export function couponInput({ code, percent }: CouponFields): { input: { code: string; percentOff: number } } | { field: 'code' | 'percent'; problem: string } {
  const sentCode = couponCode(code)
  if (!sentCode) return { field: 'code', problem: CODE_PROBLEM }
  const sentPercent = percentOff(percent)
  if (sentPercent === null) return { field: 'percent', problem: PERCENT_PROBLEM }
  return { input: { code: sentCode, percentOff: sentPercent } }
}

/** The add form: Coupon code and Discount %, as the owner asked. */
export function AddCoupon({ csrfToken, added }: { csrfToken: string; added: (coupon: Coupon) => void }) {
  const [fields, setFields] = useState<CouponFields>({ code: '', percent: '' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const form = event.currentTarget
    const result = couponInput(fields)
    if ('problem' in result) return reportFieldError(form, 'coupon-' + result.field, result.problem)
    setBusy(true)
    setError('')
    try {
      const coupon = await couponRequest<Coupon>('POST', '', result.input, csrfToken)
      setFields({ code: '', percent: '' })
      added(coupon)
    } catch (err) {
      const { code, message } = err as Error & { code?: string }
      // A taken code is the code box's problem; anything else shows under the form.
      if (code === 'COUPON_EXISTS') reportFieldError(form, 'coupon-code', message)
      else setError(message)
    } finally { setBusy(false) }
  }
  return <form className="ks-form ks-admin-zone-fields" onSubmit={event => void submit(event)} noValidate aria-labelledby="coupon-add-title">
    <h3 id="coupon-add-title">Add a coupon</h3>
    <Field label="Coupon code">
      <input name="coupon-code" maxLength={20} autoComplete="off" autoCapitalize="characters" spellCheck={false} value={fields.code} disabled={busy}
        onChange={event => setFields(current => ({ ...current, code: event.target.value.toUpperCase() }))} />
    </Field>
    <Field label="Discount %">
      <input name="coupon-percent" inputMode="numeric" maxLength={20} autoComplete="off" value={fields.percent} disabled={busy}
        onChange={event => setFields(current => ({ ...current, percent: digitsOnly(event.target.value, 2) }))} />
    </Field>
    <button type="submit" className="ks-admin-primary" disabled={busy} aria-busy={busy}>Add coupon</button>
    <p className="ks-field-hint">Codes can be guessed. Turn a code off when its offer ends. For a code meant for a few customers, add random letters, like DIWALI7KQ2.</p>
    {error && <p role="alert">{error}</p>}
  </form>
}

/** Waits for a person to do their part on /my-code: a payment to confirm, or a Gmail not signed in with yet. */
export const waitsForPerson = (owner: CodeOwner | null | undefined) =>
  Boolean(owner && ((owner.lastPayout && !owner.lastPayout.verifiedAt) || (owner.email && !owner.emailVerifiedAt)))

/** One code: change its percent, turn it off or on, or delete it after one question. */
export function CouponRow({ coupon, csrfToken, check, storeOwner = false, changed }: { coupon: Coupon; csrfToken: string; check?: boolean; storeOwner?: boolean; changed: (text: string, quiet?: boolean, check?: string) => void }) {
  const { code, owner } = coupon
  const [percent, setPercent] = useState(String(coupon.percentOff))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [asking, setAsking] = useState(false)
  const question = useRef<HTMLParagraphElement>(null)
  const alert = useRef<HTMLParagraphElement>(null)
  useEffect(() => { if (asking) question.current?.focus() }, [asking])
  useEffect(() => { if (error) alert.current?.focus() }, [error])

  async function write(run: () => Promise<unknown>, done: string) {
    if (busy) return
    setBusy(true)
    setError('')
    try { await run(); changed(done) } catch (err) {
      const { code: reason, message } = err as Error & { code?: string }
      setError(message)
      // Someone else changed or deleted it: the list reloads with the newest values; the message stays on the panel.
      if (reason === 'VERSION_CONFLICT' || reason === 'NOT_FOUND') changed(message)
      // A person's code with an order or a payment stays, so what is owed stays: offer to turn it off.
      if (reason === 'COUPON_IN_USE') setAsking(false)
    } finally { setBusy(false) }
  }
  function savePercent(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const value = percentOff(percent)
    if (value === null) return reportFieldError(event.currentTarget, `coupon-${code}-percent`, PERCENT_PROBLEM)
    void write(() => couponRequest('PATCH', '/' + code, { percentOff: value, version: coupon.version }, csrfToken), `${code} is now ${value}% off.`)
  }
  const toggle = () => write(() => couponRequest('PATCH', '/' + code, { active: !coupon.active, version: coupon.version }, csrfToken),
    `${code} is ${coupon.active ? 'off' : 'on'}.`)
  const remove = () => write(() => couponRequest('DELETE', '/' + code, undefined, csrfToken), `${code} deleted.`)

  return <article className="ks-admin-quote" aria-labelledby={`coupon-${code}-title`}>
    <div className="ks-admin-zone-head">
      <h3 id={`coupon-${code}-title`}>{code}</h3>
      <span className="ks-admin-pill">{coupon.percentOff}% off{owner && ' · Person’s code'} · {coupon.active ? 'On' : 'Off'}</span>
    </div>
    {/* A person's code changes its percent with the person, under "Change the person". */}
    {owner ? <OwnerPanel code={code} version={coupon.version} percentOff={coupon.percentOff} owner={owner} storeOwner={storeOwner} check={check} csrfToken={csrfToken} changed={changed} /> : <form className="ks-form ks-admin-zone-fields" onSubmit={savePercent} noValidate>
      <Field label={<>Change %<span className="sr-only"> for {code}</span></>}>
        <input name={`coupon-${code}-percent`} inputMode="numeric" maxLength={20} autoComplete="off" value={percent} disabled={busy}
          onChange={event => setPercent(digitsOnly(event.target.value, 2))} />
      </Field>
      <button type="submit" className="ks-admin-edit" disabled={busy}>Save<span className="sr-only"> the percent for {code}</span></button>
    </form>}
    <div className="ks-admin-record-actions">
      <button type="button" className="ks-admin-edit" disabled={busy} onClick={() => void toggle()}>{coupon.active ? 'Turn off' : 'Turn on'}<span className="sr-only"> {code}</span></button>
      {!asking && <button type="button" className="ks-admin-edit" disabled={busy} onClick={() => setAsking(true)}>Delete<span className="sr-only"> {code}</span></button>}
    </div>
    {asking && <div className="ks-admin-record-actions" role="group" aria-labelledby={`coupon-${code}-ask`}>
      <p id={`coupon-${code}-ask`} ref={question} tabIndex={-1}>Delete coupon {code}? Orders that used it keep their discount.</p>
      <button type="button" className="ks-admin-primary" disabled={busy} onClick={() => void remove()}>Delete coupon {code}</button>
      <button type="button" className="ks-admin-edit" disabled={busy} onClick={() => setAsking(false)}>Keep it</button>
    </div>}
    {error && <p role="alert" ref={alert} tabIndex={-1}>{error}</p>}
  </article>
}

/** The Coupons section: the add form, then every code in order. */
export function CouponsAdmin({ csrfToken }: { csrfToken: string }) {
  const [coupons, setCoupons] = useState<Coupon[] | null>(null)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [status, setStatus] = useState('')
  const [announce, setAnnounce] = useState(0)
  const statusLine = useRef<HTMLParagraphElement>(null)
  // The code whose Gmail was just typed: the focus goes to its box.
  const [toCheck, setToCheck] = useState('')
  // Only the store owner may write to a code's person.
  const [storeOwner, setStoreOwner] = useState(false)
  useEffect(() => {
    fetch('/api/v1/admin/administrators', { cache: 'no-store' }).then(async response => setStoreOwner((await response.json())?.data?.canManage === true)).catch(() => {})
  }, [])
  useEffect(() => { if (announce) statusLine.current?.focus() }, [announce])
  useEffect(() => {
    const request = new AbortController()
    fetch('/api/v1/admin/coupons', { cache: 'no-store', signal: request.signal }).then(async response => {
      const body = await response.json().catch(() => null)
      if (!response.ok || !Array.isArray(body?.data)) throw new Error(body?.error?.message ?? 'The coupons could not be loaded.')
      if (!request.signal.aborted) { setCoupons(body.data); setError('') }
    }).catch(failed => { if (!request.signal.aborted) setError(failed instanceof Error ? failed.message : 'The coupons could not be loaded.') })
    return () => request.abort()
  }, [reload])
  // While a person has to press a button on their own phone, the list is read again when this tab comes back to the
  // front, and every 15 seconds while it shows.
  const waiting = Boolean(coupons?.some(coupon => waitsForPerson(coupon.owner)))
  useEffect(() => {
    if (!waiting) return
    const read = () => { if (document.visibilityState === 'visible') setReload(value => value + 1) }
    const timer = setInterval(read, 15000)
    document.addEventListener('visibilitychange', read)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', read) }
  }, [waiting])
  // After any change the list reloads and the row that was used is replaced, so focus moves to the panel's status line.
  // quiet: a step inside one row that goes on where it is, so the focus stays there.
  const changed = (text: string, quiet = false, check = '') => {
    setToCheck(check)
    setStatus(text)
    if (!quiet) setAnnounce(value => value + 1)
    setReload(value => value + 1)
  }

  return <section className="ks-admin-panel" aria-labelledby="coupons-title">
    <div className="ks-admin-panel-title"><h2 id="coupons-title">Coupons</h2></div>
    <div className="ks-admin-zones">
      <AddCoupon csrfToken={csrfToken} added={coupon => changed(`${coupon.code} added: ${coupon.percentOff}% off sweets.`)} />
      <AddOwnerCode csrfToken={csrfToken} added={(text, code) => changed(text, false, code)} />
      <p className="ks-admin-status" role="status" ref={statusLine} tabIndex={-1}>{status}</p>
      {error && <p role="alert">{error}{' '}<button type="button" className="ks-admin-edit" onClick={() => setReload(value => value + 1)}>Try again</button></p>}
      {!coupons && !error && <p role="status">Loading the coupons…</p>}
      {coupons && !coupons.length && <p>No coupons yet.</p>}
      {/* Keyed by version: a row reloads with the newest values after any change. */}
      {coupons && <ol>{coupons.map(coupon => <li key={coupon.code + ':' + coupon.version}>
        <CouponRow coupon={coupon} csrfToken={csrfToken} check={toCheck === coupon.code} storeOwner={storeOwner} changed={changed} />
      </li>)}</ol>}
    </div>
  </section>
}
