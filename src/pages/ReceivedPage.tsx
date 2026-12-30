import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { EARN_NOTE, type Receipt } from '../../shared/codeGift'
import { formatOfferPrice as rupees } from '../data/specialOfferClient'
import { storePhoneHref, storePhoneText } from '../data/storeContact'
import { firebaseSignInEnabled } from '../data/firebaseConfig'
import StoreLoading from '../components/StoreLoading'
import { authWrite } from './PostgresCheckoutPayment'
import './CustomerCommerce.css'
import './ReceivedPage.css'

const FirebaseAccount = lazy(() => import('./FirebaseAccount'))

const day = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' })

// Null: the link is dead. The server answers only the signed-in Gmail the e-mail went to.
export async function receiptRequest(path: '' | '/confirm', id: string, csrfToken: string): Promise<Receipt | null> {
  const response = await fetch('/api/v1/receipt' + path, {
    method: 'POST', headers: authWrite(csrfToken), body: JSON.stringify({ id }),
  }).catch(() => null)
  if (response?.status === 404) return null
  const answer = await response?.json().catch(() => null)
  if (!response?.ok || !answer?.data) throw Object.assign(new Error(answer?.error?.message ?? 'The shop’s server couldn’t be reached. Try again in a minute.'),
    { code: answer?.error?.code as string | undefined })
  return answer.data
}

type State = { receipt?: Receipt; gone?: boolean; other?: boolean; error?: string } | null

/** What a refusal shows. A session that ended: the sign-in component reads it again on "focus" and shows its panel. */
function refused(failed: Error & { code?: string }): State {
  if (failed.code === 'SIGN_IN_REQUIRED') window.dispatchEvent(new Event('focus'))
  return failed.code === 'OTHER_GMAIL' ? { other: true } : { error: failed.message }
}

export function ReceivedView({ state, busy, confirm, retry, signOut }: { state: State; busy: boolean; confirm: () => void; retry: () => void; signOut: () => void }) {
  const receipt = state?.receipt
  const thanks = useRef<HTMLParagraphElement>(null)
  // After the sign-in the button that had the focus is gone: it moves to the heading of what came.
  const heading = useRef<HTMLHeadingElement>(null)
  const shown = state?.gone ? 'gone' : state?.other ? 'other' : receipt ? 'receipt' : ''
  useEffect(() => { if (shown) heading.current?.focus() }, [shown])
  useEffect(() => { if (receipt?.verifiedAt) thanks.current?.focus() }, [receipt?.verifiedAt])
  const call = <a href={storePhoneHref}>{storePhoneText}</a>
  // The same page checks a new e-mail address (kind "email") and confirms a payment.
  const address = receipt?.kind === 'email'
  return <section className="module-content-wrap ks-received" data-clarity-mask="True">
    {!state ? <p role="status">Loading…</p>
      : state.gone ? <><h1 ref={heading} tabIndex={-1}>This link does not work any more.</h1><p>Please call us: {call}</p></>
        : state.other ? <>
          <h1 ref={heading} tabIndex={-1}>This page is for another Gmail.</h1>
          <p>Please sign in with the Gmail that got our e-mail.</p>
          <button type="button" className="button button-primary" disabled={busy} onClick={signOut}>Use another Gmail</button>
        </> : !receipt ? <>
          <h1>The page could not load.</h1>
          <p role="alert">{state.error}</p>
          <button type="button" className="button button-primary" onClick={retry}>Try again</button>
        </> : <>
          <h1 ref={heading} tabIndex={-1}>{`Hello ${receipt.name}`}</h1>
          <p>{receipt.kind === 'email' ? `You have your own code at Sri Kanagadhara Sweets: ${receipt.code}. Is this your e-mail address?`
            : `We sent you ${rupees(receipt.amountPaise)} for your code ${receipt.code} on ${day.format(new Date(receipt.paidAt))}. Please look in your bank account.`}</p>
          {receipt.verifiedAt
            ? <p ref={thanks} tabIndex={-1}>{receipt.kind === 'email' ? `✓ Thank you, ${receipt.name}. Your e-mail is verified.` : `✓ Thank you, ${receipt.name}. You confirmed ${rupees(receipt.amountPaise)}.`}</p>
            : <>
              <button type="button" className="button button-primary" disabled={busy} onClick={confirm}>{address ? 'Yes, this is my e-mail' : 'Yes, I got the money'}</button>
              {state.error && <p role="alert">{state.error}</p>}
              <p>{address ? 'Not you? Do nothing, or call us: ' : 'Not there yet? Wait one day, or call us: '}{call}</p>
            </>}
          {address && receipt.verifiedAt && <p>{EARN_NOTE}</p>}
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

/** Is this "#…" the key of another e-mail link? "#main" and the like are not. */
export const opensAnotherLink = (hash: string) => /^#[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(hash)

/** Before the sign-in: nothing about the person, the code or an amount. */
export function SignInFirst({ panel }: { panel: ReactNode }) {
  return <section className="module-content-wrap ks-received" data-clarity-mask="True">
    <h1>Please sign in with your Gmail</h1>
    <p>Use the Gmail that got our e-mail. Only you can open this page.</p>
    {panel}
  </section>
}

/** Signed in: opening only reads; the button is what confirms. */
function SignedReceipt({ id, csrfToken, signOut, busy: signingOut }: { id: string; csrfToken: string; signOut: () => void; busy: boolean }) {
  const [state, setState] = useState<State>(null)
  const [busy, setBusy] = useState(false)
  const [tries, setTries] = useState(0)
  useEffect(() => {
    let live = true
    setState(null)
    receiptRequest('', id, csrfToken).then(
      receipt => { if (live) setState(receipt ? { receipt } : { gone: true }) },
      failed => { if (live) setState(refused(failed)) })
    return () => { live = false }
  }, [id, csrfToken, tries])
  async function confirm() {
    setBusy(true)
    try {
      const receipt = await receiptRequest('/confirm', id, csrfToken)
      setState(receipt ? { receipt } : { gone: true })
    } catch (failed) {
      const next = refused(failed as Error)
      setState(current => next?.other ? next : { ...current, ...next })
    } finally { setBusy(false) }
  }
  return <ReceivedView state={state} busy={busy || signingOut} confirm={() => void confirm()} retry={() => setTries(value => value + 1)} signOut={signOut} />
}

/** The page behind the link in the shop's e-mails: only the Gmail the e-mail went to gets past the sign-in. */
export function ReceivedPage() {
  const [id] = useState(() => takeReceiptKey(location, history))
  // A second link opened in this tab changes only the part after "#", so the page would keep showing the first one.
  useEffect(() => {
    const changed = () => { if (opensAnotherLink(location.hash)) location.reload() }
    window.addEventListener('hashchange', changed)
    return () => window.removeEventListener('hashchange', changed)
  }, [])
  const nothing = () => {}
  // No key, no sign-in: the dead-link words at once.
  if (!id || !firebaseSignInEnabled) return <ReceivedView state={id ? { error: 'Sign-in is not available here. Please call us.' } : { gone: true }} busy={false} confirm={nothing} retry={nothing} signOut={nothing} />
  return <Suspense fallback={<StoreLoading inline line="Opening the sign-in" />}>
    <FirebaseAccount wrapSignIn={panel => <SignInFirst panel={panel} />} renderCustomer={controls => <SignedReceipt id={id} {...controls} />} />
  </Suspense>
}
