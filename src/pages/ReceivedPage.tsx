import { useEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router-dom'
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
  return <section className="module-content-wrap ks-received">
    {!state ? <p role="status">Loading…</p>
      : state.gone ? <><h1>This link does not work any more.</h1><p>Please call us: {call}</p></>
        : !receipt ? <>
          <h1>Your payment</h1>
          <p role="alert">{state.error}</p>
          <button type="button" className="button button-primary" onClick={retry}>Try again</button>
        </> : <>
          <h1>{`Hello ${receipt.name}`}</h1>
          <p>{`We sent you ${rupees(receipt.amountPaise)} for your code ${receipt.code} on ${day.format(new Date(receipt.paidAt))}. Please look in your bank account.`}</p>
          {receipt.verifiedAt
            ? <p ref={thanks} tabIndex={-1}>{`✓ Thank you, ${receipt.name}. You confirmed ${rupees(receipt.amountPaise)}.`}</p>
            : <>
              <button type="button" className="button button-primary" disabled={busy} onClick={confirm}>Yes, I got the money</button>
              {state.error && <p role="alert">{state.error}</p>}
              <p>Not there yet? Wait one day, or call us: {call}</p>
            </>}
          <p>We will never ask for a bank or UPI code.</p>
        </>}
  </section>
}

/** The page behind the link in a payment e-mail. Opening it only reads; the button is what confirms. */
export function ReceivedPage() {
  // Read once: a later "#" on this page (a skip link) is not another payment.
  const [id] = useState(useLocation().hash.slice(1))
  const [state, setState] = useState<State>(null)
  const [busy, setBusy] = useState(false)
  const [tries, setTries] = useState(0)
  // The part after "#" is the key: out of the address at once, so no tracker switched on later can record it.
  // Back or a reload then shows the dead-link words; the e-mail still opens the page.
  useEffect(() => { if (location.hash) history.replaceState(history.state, '', '/received') }, [])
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
