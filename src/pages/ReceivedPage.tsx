import { useEffect, useRef, useState } from 'react'
import type { Receipt } from '../../shared/codeGift'
import { formatOfferPrice as rupees } from '../data/specialOfferClient'
import { storePhoneHref, storePhoneText } from '../data/storeContact'
import './ReceivedPage.css'

const day = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' })

// Null: the link is dead.
async function receiptRequest(path: '' | '/confirm', id: string): Promise<Receipt | null> {
  const response = await fetch('/api/v1/receipt' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
  }).catch(() => null)
  if (response?.status === 404) return null
  const answer = await response?.json().catch(() => null)
  if (!response?.ok || !answer?.data) throw new Error(answer?.error?.message ?? 'The shop’s server couldn’t be reached. Try again in a minute.')
  return answer.data
}

type State = { receipt?: Receipt; gone?: boolean; error?: string } | null

export function ReceivedView({ state, busy, confirm, retry }: { state: State; busy: boolean; confirm: () => void; retry: () => void }) {
  const receipt = state?.receipt
  const thanks = useRef<HTMLParagraphElement>(null)
  useEffect(() => { if (receipt?.verifiedAt) thanks.current?.focus() }, [receipt?.verifiedAt])
  const call = <a href={storePhoneHref}>{storePhoneText}</a>
  // The same page checks a new e-mail address (kind "email") and confirms a payment.
  const address = receipt?.kind === 'email'
  return <section className="module-content-wrap ks-received" data-clarity-mask="True">
    {!state ? <p role="status">Loading…</p>
      : state.gone ? <><h1>This link does not work any more.</h1><p>Please call us: {call}</p></>
        : !receipt ? <>
          <h1>The page could not load.</h1>
          <p role="alert">{state.error}</p>
          <button type="button" className="button button-primary" onClick={retry}>Try again</button>
        </> : <>
          <h1>{`Hello ${receipt.name}`}</h1>
          <p>{receipt.kind === 'email' ? `You have your own code at Sri Kanagadhara Sweets: ${receipt.code}. Is this your e-mail address?`
            : `We sent you ${rupees(receipt.amountPaise)} for your code ${receipt.code} on ${day.format(new Date(receipt.paidAt))}. Please look in your bank account.`}</p>
          {receipt.verifiedAt
            ? <p ref={thanks} tabIndex={-1}>{receipt.kind === 'email' ? `✓ Thank you, ${receipt.name}. Your e-mail is verified.` : `✓ Thank you, ${receipt.name}. You confirmed ${rupees(receipt.amountPaise)}.`}</p>
            : <>
              <button type="button" className="button button-primary" disabled={busy} onClick={confirm}>{address ? 'Yes, this is my e-mail' : 'Yes, I got the money'}</button>
              {state.error && <p role="alert">{state.error}</p>}
              <p>{address ? 'Not you? Do nothing, or call us: ' : 'Not there yet? Wait one day, or call us: '}{call}</p>
            </>}
          <p>We will never ask for a bank or UPI code.</p>
        </>}
  </section>
}

// The part after "#" is the key: out of the address at once, so no tracker switched on later can record it. This history
// entry keeps it, because a phone reloads the tab when the person comes back from their bank app.
export function takeReceiptKey(place: { hash: string; pathname: string }, entry: Pick<History, 'state' | 'replaceState'>): string {
  const key = place.hash.slice(1)
  if (!key) return entry.state?.receipt ?? ''
  entry.replaceState({ ...entry.state, receipt: key }, '', place.pathname)
  return key
}

/** The page behind the link in the shop's e-mails. Opening it only reads; the button is what confirms. */
export function ReceivedPage() {
  const [id] = useState(() => takeReceiptKey(location, history))
  const [state, setState] = useState<State>(null)
  const [busy, setBusy] = useState(false)
  const [tries, setTries] = useState(0)
  useEffect(() => {
    let live = true
    setState(id ? null : { gone: true })
    if (id) receiptRequest('', id).then(
      receipt => { if (live) setState(receipt ? { receipt } : { gone: true }) },
      (failed: Error) => { if (live) setState({ error: failed.message }) })
    return () => { live = false }
  }, [id, tries])
  async function confirm() {
    setBusy(true)
    try {
      const receipt = await receiptRequest('/confirm', id)
      setState(receipt ? { receipt } : { gone: true })
    } catch (failed) {
      setState(current => ({ ...current, error: (failed as Error).message }))
    } finally { setBusy(false) }
  }
  return <ReceivedView state={state} busy={busy} confirm={() => void confirm()} retry={() => setTries(value => value + 1)} />
}
