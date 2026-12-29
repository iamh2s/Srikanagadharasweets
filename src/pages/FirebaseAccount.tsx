import { adminPath } from '../data/adminRoute'
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom'
import {
  browserPopupRedirectResolver, getAuth, getMultiFactorResolver, GoogleAuthProvider,
  initializeAuth, inMemoryPersistence, signInWithPopup, signOut, TotpMultiFactorGenerator,
  type MultiFactorError, type MultiFactorResolver, type User,
} from '@firebase/auth'
import { app } from '../firebase'
import LoginCaptcha, { CaptchaStatus } from '../components/LoginCaptcha'
import AdminAvatar from '../components/AdminAvatar'
import EmailSignIn from '../components/EmailSignIn'
import { emailSignInMessage, emailSignInOn, shouldFocusHeading, signInAllowed, signInCaptchaAction, signInHeading, type EmailStep } from '../data/signInGate'
import { Field, RequiredNote } from '../components/Field'
import StoreLoading from '../components/StoreLoading'
import { UserRound } from 'lucide-react'
import { ServerMessage, serverMessage, signOutMessage } from '../data/serverMessage'
import { postgresCheckoutEnabled } from './PostgresCheckoutPayment'
import PaymentReview from './PaymentReview'
import { sessionTimerDelay } from '../data/sessionTimer'

let authInstance: ReturnType<typeof initializeAuth> | undefined
function browserAuth() {
  if (authInstance) return authInstance
  try {
    authInstance = initializeAuth(app, {
      persistence: inMemoryPersistence, popupRedirectResolver: browserPopupRedirectResolver,
    })
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== 'auth/already-initialized') throw error
    authInstance = getAuth(app)
  }
  return authInstance
}

type AccountSession = { role: 'customer' | 'superAdmin'; expiresAt: string; idleExpiresAt?: string; csrfToken: string; photoUrl?: string }
async function request<T>(endpoint: string, init?: RequestInit): Promise<T> {
  const response = await fetch('/api/v1/auth' + endpoint, { cache: 'no-store', ...init })
  if (response.status === 204) return undefined as T
  const body = await response.json().catch(() => null)
  if (!response.ok || !body) {
    const message = serverMessage(body)
    throw message ? new ServerMessage(message) : new Error('The sign-in service is unavailable.')
  }
  return body.data
}

const mutation = (body?: unknown, csrfToken?: string): RequestInit => ({
  method: 'POST', headers: { 'X-SKS-Auth': '1', 'Content-Type': 'application/json', ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
})

export default function FirebaseAccount({ admin = false, renderAdmin, renderCustomer, wrapSignIn }: {
  admin?: boolean
  // A page only a signed-in customer may see (/received). Google only: the person's Gmail is what it checks.
  renderCustomer?: (controls: { csrfToken: string; signOut: () => void; busy: boolean }) => ReactNode
  wrapSignIn?: (panel: ReactNode) => ReactNode
  renderAdmin?: (controls: { csrfToken: string; signOut: () => void; busy: boolean; photoUrl?: string }) => ReactNode
}) {
  const [params] = useSearchParams()
  const sessionScope = admin ? '?intent=admin' : ''
  const emailSignIn = emailSignInOn(admin || Boolean(renderCustomer), import.meta.env.VITE_EMAIL_SIGN_IN)
  const keepIdentity = useRef(false)
  const [emailStep, setEmailStep] = useState<EmailStep>('signin')
  const heading = useRef<HTMLHeadingElement>(null)
  const previousStep = useRef<EmailStep>('signin')
  useEffect(() => {
    if (shouldFocusHeading(previousStep.current, emailStep)) heading.current?.focus()
    previousStep.current = emailStep
  }, [emailStep])
  const next = params.get('next')
  const customerCheckout = !admin && params.get('next') === 'checkout'
  const customerOrders = !admin && params.get('next') === 'orders'
  const routerNavigate = useNavigate()
  const [session, setSession] = useState<AccountSession | null>(null)
  const [checking, setChecking] = useState(true)
  const [busy, setBusy] = useState(false)
  const mutationInProgress = useRef(false)
  const sessionCheck = useRef<AbortController>()
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [captcha, setCaptcha] = useState<{ siteKey: string | null } | null>(null)
  const [captchaUnavailable, setCaptchaUnavailable] = useState(false)
  const [captchaAttempt, setCaptchaAttempt] = useState(0)
  const [captchaReady, setCaptchaReady] = useState(false)
  const [captchaFailed, setCaptchaFailed] = useState(false)
  const [captchaTick, setCaptchaTick] = useState(false)
  const captchaToken = useRef('')
  const updateCaptcha = useCallback((token: string) => {
    captchaToken.current = token
    setCaptchaReady(Boolean(token))
  }, [])
  function reportError(message: string) {
    setError(message)
  }
  const [mfa, setMfa] = useState<MultiFactorResolver | null>(null)

  const refresh = useCallback((checkTimeout = false) => {
    if (mutationInProgress.current) return
    sessionCheck.current?.abort()
    const pending = new AbortController()
    sessionCheck.current = pending
    request<AccountSession | null>('/me' + sessionScope, { signal: pending.signal }).then(value => {
      if (pending.signal.aborted) return
      setSession(value)
      if (checkTimeout && !value) {
        setNotice('Your session expired. Please sign in again.')
        window.dispatchEvent(new Event('sks-session-ended'))
      }
    }).catch(() => {
      if (!pending.signal.aborted) { setSession(null); setError('The sign-in service is unavailable.') }
    }).finally(() => { if (!pending.signal.aborted) setChecking(false) })
  }, [sessionScope])

  useEffect(() => {
    const onFocus = () => refresh()
    refresh()
    window.addEventListener('focus', onFocus)
    return () => { sessionCheck.current?.abort(); window.removeEventListener('focus', onFocus) }
  }, [refresh])

  const sessionDeadline = session?.idleExpiresAt ?? session?.expiresAt
  useEffect(() => {
    if (!sessionDeadline || busy) return
    const deadline = Date.parse(sessionDeadline)
    if (!Number.isFinite(deadline)) return
    const timer = window.setTimeout(() => refresh(true), sessionTimerDelay(deadline))
    return () => window.clearTimeout(timer)
  }, [sessionDeadline, busy, refresh])

  useEffect(() => {
    const pending = new AbortController()
    request<{ siteKey: string | null }>('/captcha', { signal: pending.signal }).then(value => {
      if (!pending.signal.aborted) setCaptcha(value)
    }).catch(() => { if (!pending.signal.aborted) setCaptchaUnavailable(true) })
    return () => pending.abort()
  }, [admin])

  async function establish(user: User) {
    const idToken = await user.getIdToken()
    const token = captchaToken.current
    if (captcha?.siteKey && !token) throw new Error('Please complete the security check and try again.')
    try {
      const payload = { idToken, intent: admin ? 'admin' : 'customer', captchaToken: token || undefined }
      setSession(await request<AccountSession>('/session', mutation(payload)))
    } finally {
      if (captcha?.siteKey) {
        updateCaptcha('')
        setCaptchaAttempt(value => value + 1)
      }
    }
    window.dispatchEvent(new Event('sks-account-verified'))
  }

  function beginMutation() {
    if (mutationInProgress.current) return false
    mutationInProgress.current = true
    sessionCheck.current?.abort()
    setBusy(true)
    return true
  }

  function endMutation() {
    mutationInProgress.current = false
    setBusy(false)
  }

  // onError answers true for an error it has shown itself. The email steps keep the Firebase identity in memory between
  // steps (keepIdentity); every other attempt signs it out when it ends.
  async function authenticate(action: () => Promise<void>, onError?: (error: unknown) => boolean) {
    if (!beginMutation()) return
    keepIdentity.current = false
    setNotice('')
    setError('')
    try { await action() }
    catch (err) {
      const code = (err as { code?: string } | null)?.code
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return
      if (!admin && code === 'auth/multi-factor-auth-required') {
        const resolver = getMultiFactorResolver(browserAuth(), err as MultiFactorError)
        if (resolver.hints.some(factor => factor.factorId === TotpMultiFactorGenerator.FACTOR_ID)) {
          setMfa(resolver)
          return
        }
      }
      if (onError?.(err)) return
      const firebaseErrors: Record<string, string> = {
        'auth/unauthorized-domain': 'Google sign-in is not authorized for this site. Add this domain to Firebase Authentication settings.',
        'auth/app-not-authorized': 'Google sign-in is not authorized for this app. Check the Firebase project configuration.',
        'auth/popup-blocked': 'Your browser blocked the Google sign-in popup. Allow popups for this site and try again.',
        'auth/network-request-failed': 'Firebase could not be reached. Check your internet connection and try again.',
        'auth/too-many-requests': 'Too many attempts. Try again later.',
      }
      const message = err instanceof Error && !('code' in err)
        ? err.message
        : emailSignIn && code === 'auth/account-exists-with-different-credential' ? emailSignInMessage(code) ?? ''
        : code ? firebaseErrors[code] ?? 'Google sign-in failed (' + code + '). Check Firebase provider and domain settings.'
          : 'Sign-in could not be completed. Check your details and try again.'
      reportError(admin && code?.startsWith('auth/') ? 'Google sign-in could not be completed. Please try again.' : message)
    } finally {
      try { if (!keepIdentity.current) await signOut(browserAuth()) } catch { /* In-memory identity stays isolated from the application cookie. */ }
      finally { endMutation() }
    }
  }

  function confirmMfa(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!mfa || !canSignIn) return
    const data = new FormData(event.currentTarget)
    const hint = String(data.get('factor') ?? '')
    const code = String(data.get('code') ?? '')
    void authenticate(async () => {
      const credential = await mfa.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(hint, code))
      setMfa(null)
      await establish(credential.user)
    })
  }

  // The Firebase identity is in memory only: leaving the page or the email steps signs it out.
  useEffect(() => () => { if (authInstance) void signOut(authInstance).catch(() => undefined) }, [])

  async function logout(all: boolean) {
    if (!beginMutation()) return
    setError('')
    try {
      await request((all ? '/session/revoke' : '/logout') + sessionScope, mutation(undefined, session?.csrfToken))
      setSession(null)
      window.dispatchEvent(new Event('sks-session-ended'))
      setNotice(all ? 'All sessions were signed out.' : 'You are signed out.')
      if (admin) routerNavigate(adminPath, { replace: true })
    } catch (error) {
      reportError(signOutMessage(error))
    } finally { endMutation() }
  }

  if (!checking && !busy && customerCheckout && session?.role === 'customer') {
    return <Navigate to="/checkout" replace />
  }
  if (!checking && !busy && customerOrders && session?.role === 'customer') {
    return <Navigate to="/account/orders" replace />
  }
  const signedIn = session?.role === (admin ? 'superAdmin' : 'customer')
  const canSignIn = signInAllowed({ admin, config: captcha, unavailable: captchaUnavailable, ticked: captchaReady })
  if (!checking && admin && signedIn && session && renderAdmin) {
    return renderAdmin({ csrfToken: session.csrfToken, signOut: () => void logout(false), busy, photoUrl: session.photoUrl })
  }
  if (!checking && !admin && signedIn && session && renderCustomer) {
    return renderCustomer({ csrfToken: session.csrfToken, signOut: () => void logout(false), busy })
  }
  const googleButton = <button type="button" className="button button-primary" disabled={busy || !canSignIn} onClick={() => void authenticate(async () => {
    const provider = new GoogleAuthProvider()
    provider.setCustomParameters({ prompt: 'select_account' })
    const credential = await signInWithPopup(browserAuth(), provider)
    await establish(credential.user)
  })}>Continue with Google</button>
  const panel = <section className={admin ? 'ks-admin-login' : 'cc-account-card'} aria-label={admin ? 'Administrator sign-in' : 'Customer sign-in'} data-clarity-mask="True">
    <section>
      <h2 ref={heading} tabIndex={-1}>{admin ? 'Super Admin' : checking ? 'Account access' : signedIn ? 'Account settings' : mfa ? 'Verify your identity' : signInHeading(emailSignIn ? emailStep : 'signin')}</h2>
      {/* The box draws during the session check, so it can be ticked while a sleeping server wakes up. */}
      {!signedIn && captcha?.siteKey && <LoginCaptcha key={captchaAttempt} siteKey={captcha.siteKey} action={signInCaptchaAction(admin)} onToken={updateCaptcha} onFailed={setCaptchaFailed} onTick={setCaptchaTick} />}
      {/* Says why sign-in waits; an unconfigured check keeps its own message below. */}
      {!signedIn && !captchaUnavailable && captcha?.siteKey !== null && !(emailSignIn && emailStep === 'forgot') && <CaptchaStatus ready={captchaReady} failed={captchaFailed} tick={captchaTick} help={null}
        onRetry={() => { updateCaptcha(''); setCaptchaAttempt(value => value + 1) }} />}
      {!signedIn && (captchaUnavailable || (admin && captcha !== null && !captcha.siteKey)) && <p role="alert">The sign-in security check is unavailable. Reload the page to try again.</p>}
      {checking ? <StoreLoading inline line="Checking your session" /> : signedIn ? <div className="cc-stack">
        <AdminAvatar photoUrl={session?.photoUrl} size={40}><UserRound size={32} aria-hidden="true" /></AdminAvatar>
        <p>{admin ? 'Signed in as the authorized Super Admin.' : 'You are signed in.'}</p>
        <button type="button" className="button button-primary" disabled={busy} onClick={() => void logout(false)}>Sign out</button>
        <button type="button" className="cc-link" disabled={busy} onClick={() => void logout(true)}>Sign out all sessions</button>
        {admin && postgresCheckoutEnabled && session && <PaymentReview csrfToken={session.csrfToken} />}
        {!admin && <Link className="cc-link" to="/account/orders">View order history</Link>}
      </div> : mfa ? <form className="ks-form" onSubmit={confirmMfa}>
        <RequiredNote />
        <Field label="Authenticator"><select name="factor">{mfa.hints.filter(hint => hint.factorId === TotpMultiFactorGenerator.FACTOR_ID).map(hint =>
          <option key={hint.uid} value={hint.uid}>{hint.displayName ?? 'Authenticator app'}</option>)}</select></Field>
        <Field label="Authenticator code">
          <input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required
            data-error="Enter the 6-digit code from your authenticator app" />
        </Field>
        <button className="button button-primary" type="submit" disabled={busy || !canSignIn} aria-busy={busy}>{busy ? 'Verifying…' : 'Verify code'}</button>
        <button className="cc-link" type="button" disabled={busy} onClick={() => setMfa(null)}>Cancel</button>
      </form> : emailSignIn ? <EmailSignIn above={googleButton} onStep={setEmailStep} busy={busy} allowed={canSignIn} next={next} auth={browserAuth} establish={establish}
        authenticate={authenticate} holdIdentity={hold => { keepIdentity.current = hold }}
        signOutNow={() => signOut(browserAuth()).catch(() => undefined)} /> : <div className="cc-stack">{googleButton}</div>}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  </section>
  return wrapSignIn ? wrapSignIn(panel) : panel
}
