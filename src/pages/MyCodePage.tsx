import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { EARN_NOTE, type MyCodes } from '../../shared/codeGift'
import { formatOfferPrice as rupees } from '../data/specialOfferClient'
import { storePhoneHref, storePhoneText } from '../data/storeContact'
import { firebaseSignInEnabled } from '../data/firebaseConfig'
import StoreLoading from '../components/StoreLoading'
import { authWrite } from './PostgresCheckoutPayment'
import './CustomerCommerce.css'
import './MyCodePage.css'

const FirebaseAccount = lazy(() => import('./FirebaseAccount'))

const day = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' })

/** null: read my codes. 'verify': confirm this Gmail, once, right after the sign-in. { id }: yes to a payment. All three
 *  answer the fresh list. */
export async function myCodesRequest(step: null | 'verify' | { id: string }, csrfToken: string): Promise<MyCodes> {
  const response = await fetch('/api/v1/receipt' + (step === null ? '' : step === 'verify' ? '/verify' : '/confirm'), step === null
    ? { method: 'GET', cache: 'no-store' }
    : { method: 'POST', headers: authWrite(csrfToken), body: JSON.stringify(step === 'verify' ? {} : step) }).catch(() => null)
  const answer = await response?.json().catch(() => null)
  if (!response?.ok || !answer?.data) throw Object.assign(new Error(answer?.error?.message ?? 'The shop’s server couldn’t be reached. Try again in a minute.'),
    { code: answer?.error?.code as string | undefined })
  return answer.data
}

/** Opening the page: the sign-in has proved the Gmail, so a new code's address is confirmed with no button. */
export async function openMyCodes(csrfToken: string): Promise<MyCodes> {
  const data = await myCodesRequest(null, csrfToken)
  return data.codes.some(code => !code.verifiedAt) ? myCodesRequest('verify', csrfToken) : data
}

type ViewProps = { data?: MyCodes; error: string; busy: boolean; confirm: (id: string) => void; retry: () => void; signOut: () => void }

export function MyCodesView({ data, error, busy, confirm, retry, signOut }: ViewProps) {
  // After the sign-in the button that had the focus is gone: it moves to the heading of what came.
  const heading = useRef<HTMLHeadingElement>(null)
  // After "Yes" its button is gone: the focus moves to the line that took its place.
  const thanks = useRef<HTMLParagraphElement>(null)
  const [pressed, setPressed] = useState('')
  const payments = data?.codes.flatMap(code => code.payouts) ?? []
  const open = payments.some(payout => !payout.verifiedAt)
  const confirmed = payments.some(payout => payout.id === pressed && payout.verifiedAt)
  useEffect(() => { if (data) heading.current?.focus() }, [Boolean(data)])
  useEffect(() => { if (confirmed) thanks.current?.focus() }, [confirmed, pressed])
  const call = <a href={storePhoneHref}>{storePhoneText}</a>
  return <section className="module-content-wrap ks-received" data-clarity-mask="True">
    {!data ? error ? <>
      <h1>The page could not load.</h1>
      <p role="alert">{error}</p>
      <button type="button" className="button button-primary" onClick={retry}>Try again</button>
    </> : <p role="status">Loading…</p>
      : !data.codes.length ? <>
        <h1 ref={heading} tabIndex={-1}>This Gmail has no code.</h1>
        <p>Please use the Gmail that you gave to the shop.</p>
        <button type="button" className="button button-primary" disabled={busy} onClick={signOut}>Use another Gmail</button>
        <p>Or call us: {call}</p>
      </> : <>
        <h1 ref={heading} tabIndex={-1}>{`Hello ${data.name}`}</h1>
        {data.codes.every(code => code.verifiedAt) && <p className="ks-my-verified">✓ Your Gmail is verified.</p>}
        {data.codes.map(code => <section key={code.code} aria-label={`Code ${code.code}`} className="ks-my-code">
          <h2>Your code: <strong>{code.code}</strong></h2>
          <p>{`${code.percentOff}% off for your friends, ${code.percent}% for you`}</p>
          {!code.active && <p>This code is off now.</p>}
          {code.payouts.map(payout => payout.verifiedAt
            ? <p key={payout.id} ref={payout.id === pressed ? thanks : undefined} tabIndex={-1}>{`✓ ${rupees(payout.amountPaise)} received, ${day.format(new Date(payout.paidAt))}`}</p>
            : <div key={payout.id} className="ks-my-money">
              <p className="ks-my-sum">We sent you <strong>{rupees(payout.amountPaise)}</strong></p>
              <p>{`on ${day.format(new Date(payout.paidAt))}. Please look in your bank account.`}</p>
              <button type="button" className="button button-primary" disabled={busy} onClick={() => { setPressed(payout.id); confirm(payout.id) }}>Yes, I got the money</button>
            </div>)}
        </section>)}
        {error && <p role="alert">{error}</p>}
        {open ? <p>Not there yet? Wait one day, or call us: {call}</p> : <p>Nothing to do now.</p>}
        <p>{EARN_NOTE}</p>
        <p>We will never ask for a bank or UPI code.</p>
      </>}
  </section>
}

/** Before the sign-in: nothing about the person, a code or an amount. */
export function SignInFirst({ panel }: { panel: ReactNode }) {
  return <section className="module-content-wrap ks-received" data-clarity-mask="True">
    <h1>Please sign in with your Gmail</h1>
    <p>Use the Gmail that you gave to the shop. Only you can open this page.</p>
    {panel}
  </section>
}

function SignedCodes({ csrfToken, signOut, busy: signingOut }: { csrfToken: string; signOut: () => void; busy: boolean }) {
  const [state, setState] = useState<{ data?: MyCodes; error: string }>({ error: '' })
  const [busy, setBusy] = useState(false)
  const [tries, setTries] = useState(0)
  // A session that ended: the sign-in component reads it again on "focus" and shows its panel.
  function refused(failed: Error & { code?: string }) {
    if (failed.code === 'SIGN_IN_REQUIRED') window.dispatchEvent(new Event('focus'))
    setState(current => ({ ...current, error: failed.message }))
  }
  useEffect(() => {
    let live = true
    setState({ error: '' })
    // Once for each sign-in: a failure waits for "Try again".
    openMyCodes(csrfToken).then(data => { if (live) setState({ data, error: '' }) }, failed => { if (live) refused(failed) })
    return () => { live = false }
  }, [csrfToken, tries])
  async function confirm(id: string) {
    setBusy(true)
    try {
      setState({ data: await myCodesRequest({ id }, csrfToken), error: '' })
    } catch (failed) { refused(failed as Error) } finally { setBusy(false) }
  }
  return <MyCodesView {...state} busy={busy || signingOut} confirm={id => void confirm(id)} retry={() => setTries(value => value + 1)} signOut={signOut} />
}

/** One page for a code's person, the same address for everyone: only the Google sign-in decides what it shows. */
export function MyCodePage() {
  const nothing = () => {}
  if (!firebaseSignInEnabled) return <MyCodesView error="Sign-in is not available here. Please call us." busy={false} confirm={nothing} retry={nothing} signOut={nothing} />
  return <Suspense fallback={<StoreLoading inline line="Opening the sign-in" />}>
    <FirebaseAccount wrapSignIn={panel => <SignInFirst panel={panel} />} renderCustomer={controls => <SignedCodes {...controls} />} />
  </Suspense>
}
