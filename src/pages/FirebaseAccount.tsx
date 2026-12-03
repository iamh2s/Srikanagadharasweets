import { adminPath } from '../data/adminRoute'
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom'
import {
  browserPopupRedirectResolver, getAuth, getMultiFactorResolver, GoogleAuthProvider,
  initializeAuth, inMemoryPersistence, signInWithPopup, signOut, TotpMultiFactorGenerator,
  type MultiFactorError, type MultiFactorResolver, type User,
} from '@firebase/auth'
import { app } from '../firebase'
import LoginCaptcha from '../components/LoginCaptcha'
import AdminAvatar from '../components/AdminAvatar'
import { UserRound } from 'lucide-react'
import { postgresCheckoutEnabled } from './PostgresCheckoutPayment'
import PaymentReview from './PaymentReview'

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
  if (!response.ok || !body) throw new Error(body?.error?.message ?? 'The sign-in service is unavailable.')
  return body.data
}

const mutation = (body?: unknown, csrfToken?: string): RequestInit => ({
  method: 'POST', headers: { 'X-SKS-Auth': '1', 'Content-Type': 'application/json', ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
})

export default function FirebaseAccount({ admin = false, renderAdmin }: {
  admin?: boolean
  renderAdmin?: (controls: { csrfToken: string; signOut: () => void; busy: boolean; photoUrl?: string }) => ReactNode
}) {
  const [params] = useSearchParams()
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
  const [captcha, setCaptcha] = useState<{ siteKey: string | null; emailOtp?: boolean } | null>(null)
  const [captchaUnavailable, setCaptchaUnavailable] = useState(false)
  const [captchaAttempt, setCaptchaAttempt] = useState(0)
  const [captchaReady, setCaptchaReady] = useState(false)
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
    request<AccountSession | null>('/me', { signal: pending.signal }).then(value => {
      if (pending.signal.aborted) return
      setSession(value)
      if (checkTimeout && !value) {
        setNotice('Your session expired. Please sign in again.')
        window.dispatchEvent(new Event('sks-session-ended'))
      }
    }).catch(() => {
      if (!pending.signal.aborted) { setSession(null); setError('The sign-in service is unavailable.') }
    }).finally(() => { if (!pending.signal.aborted) setChecking(false) })
  }, [])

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
    const timer = window.setTimeout(() => refresh(true), Math.max(500, deadline - Date.now() + 100))
    return () => window.clearTimeout(timer)
  }, [sessionDeadline, busy, refresh])

  useEffect(() => {
    if (!admin) return
    const pending = new AbortController()
    request<{ siteKey: string | null; emailOtp?: boolean }>('/captcha', { signal: pending.signal }).then(value => {
      if (!pending.signal.aborted) setCaptcha(value)
    }).catch(() => { if (!pending.signal.aborted) setCaptchaUnavailable(true) })
    return () => pending.abort()
  }, [admin])

  type PendingOtp = { maskedEmail: string; expiresAt: number; resendAt: number }
  const [pendingOtp, setPendingOtp] = useState<PendingOtp | null>(null)
  const [now, setNow] = useState(Date.now)
  const otpIdentity = useRef('')
  useEffect(() => {
    if (!pendingOtp) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [pendingOtp])

  async function establish(user: User) {
    const idToken = await user.getIdToken()
    const token = admin ? captchaToken.current : ''
    if (admin && captcha?.siteKey && !token) throw new Error('Please complete the security check and try again.')
    try {
      const payload = { idToken, intent: admin ? 'admin' : 'customer', captchaToken: token || undefined }
      if (admin) {
        if (!captcha?.emailOtp) throw new Error('Administrator verification is temporarily unavailable.')
        setPendingOtp(await request<PendingOtp>('/session', mutation(payload)))
        otpIdentity.current = idToken
        return
      }
      setSession(await request<AccountSession>('/session', mutation(payload)))
    } finally {
      if (admin && captcha?.siteKey) {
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

  async function authenticate(action: () => Promise<void>) {
    if (!beginMutation()) return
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
      const firebaseErrors: Record<string, string> = {
        'auth/unauthorized-domain': 'Google sign-in is not authorized for this site. Add this domain to Firebase Authentication settings.',
        'auth/app-not-authorized': 'Google sign-in is not authorized for this app. Check the Firebase project configuration.',
        'auth/popup-blocked': 'Your browser blocked the Google sign-in popup. Allow popups for this site and try again.',
        'auth/network-request-failed': 'Firebase could not be reached. Check your internet connection and try again.',
        'auth/too-many-requests': 'Too many attempts. Try again later.',
      }
      const message = err instanceof Error && !('code' in err)
        ? err.message
        : code ? firebaseErrors[code] ?? 'Google sign-in failed (' + code + '). Check Firebase provider and domain settings.'
          : 'Sign-in could not be completed. Check your details and try again.'
      reportError(admin && code?.startsWith('auth/') ? 'Google sign-in could not be completed. Please try again.' : message)
    } finally {
      try { await signOut(browserAuth()) } catch { /* In-memory identity stays isolated from the application cookie. */ }
      finally { endMutation() }
    }
  }

  function resetOtp() {
    otpIdentity.current = ''
    setPendingOtp(null)
    setError('')
  }

  async function submitOtp(otp: string) {
    if (!otpIdentity.current || !beginMutation()) return
    setError('')
    const payload = mutation({ idToken: otpIdentity.current, intent: 'admin', otp })
    try {
      if (otp === 'resend') {
        setPendingOtp(await request<PendingOtp>('/session', payload))
      } else {
        setSession(await request<AccountSession>('/session', payload))
        resetOtp()
        window.dispatchEvent(new Event('sks-account-verified'))
      }
    } catch (err) {
      reportError(err instanceof Error ? err.message : 'Administrator verification failed. Try again.')
    } finally { endMutation() }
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

  async function logout(all: boolean) {
    if (!beginMutation()) return
    setError('')
    try {
      await request(all ? '/session/revoke' : '/logout', mutation(undefined, session?.csrfToken))
      setSession(null)
      window.dispatchEvent(new Event('sks-session-ended'))
      setNotice(all ? 'All sessions were signed out.' : 'You are signed out.')
      if (admin) routerNavigate('/', { replace: true })
    } catch {
      reportError('Sign-out could not be confirmed. Please try again.')
    } finally { endMutation() }
  }

  if (!checking && !busy && !admin && !customerCheckout && !customerOrders && session?.role === 'superAdmin') return <Navigate to={adminPath} replace />

  if (!checking && !busy && !admin && session?.role === 'customer' && params.get('next') === 'checkout') {
    return <Navigate to="/checkout" replace />
  }
  if (!checking && !busy && customerOrders && session?.role === 'customer') {
    return <Navigate to="/account/orders" replace />
  }
  const signedIn = session?.role === (admin ? 'superAdmin' : 'customer')
  const canSignIn = !admin || (captcha !== null && captcha.emailOtp === true && Boolean(captcha.siteKey && captchaReady))
  if (!checking && admin && signedIn && session && renderAdmin) {
    return renderAdmin({ csrfToken: session.csrfToken, signOut: () => void logout(false), busy, photoUrl: session.photoUrl })
  }
  return <section className={admin ? 'ks-admin-login' : 'cc-account-card'} aria-label={admin ? 'Administrator sign-in' : 'Customer sign-in'}>
    <section>
      <h2>{admin ? 'Super Admin' : checking ? 'Account access' : signedIn ? 'Account settings' : mfa ? 'Verify your identity' : 'Sign in'}</h2>
      {customerCheckout && !checking && session?.role === 'superAdmin' && <p>Sign in as a customer to check out. This will replace your admin session in this browser.</p>}
      {customerOrders && !checking && session?.role === 'superAdmin' && <p>Sign in as a customer to view orders. This will replace your admin session in this browser.</p>}
      {admin && !checking && !signedIn && !pendingOtp && captcha?.siteKey && <LoginCaptcha key={captchaAttempt} siteKey={captcha.siteKey} onToken={updateCaptcha} />}
      {admin && !checking && !signedIn && (captchaUnavailable || captcha?.emailOtp === false) && <p role="alert">The sign-in security check is unavailable. Reload the page to try again.</p>}
      {checking ? <p role="status">Checking your session…</p> : signedIn ? <div className="cc-stack">
        <AdminAvatar photoUrl={session?.photoUrl} size={40}><UserRound size={32} aria-hidden="true" /></AdminAvatar>
        <p>{admin ? 'Signed in as the authorized Super Admin.' : 'You are signed in.'}</p>
        <button type="button" className="button button-primary" disabled={busy} onClick={() => void logout(false)}>Sign out</button>
        <button type="button" className="cc-link" disabled={busy} onClick={() => void logout(true)}>Sign out all sessions</button>
        {admin && postgresCheckoutEnabled && session && <PaymentReview csrfToken={session.csrfToken} />}
        {!admin && <Link className="cc-link" to="/account/orders">View order history</Link>}
      </div> : pendingOtp ? <form className="cc-stack" onSubmit={event => {
        event.preventDefault()
        void submitOtp(String(new FormData(event.currentTarget).get('otp') ?? ''))
      }}>
        <p>Enter the six-digit code sent to {pendingOtp.maskedEmail}.</p>
        <p>{now < pendingOtp.expiresAt ? 'Code expires in ' + Math.ceil((pendingOtp.expiresAt - now) / 1000) + ' seconds.' : 'The code has expired.'}</p>
        <label>Verification code<input name="otp" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required /></label>
        <button className="button button-primary" disabled={busy || now >= pendingOtp.expiresAt}>{busy ? 'Please wait?' : 'Verify code'}</button>
        <button type="button" className="cc-link" disabled={busy || now < pendingOtp.resendAt} onClick={() => void submitOtp('resend')}>Resend code</button>
        <button type="button" className="cc-link" disabled={busy} onClick={resetOtp}>Start over</button>
      </form> : mfa ? <form onSubmit={confirmMfa}>
        <label>Authenticator<select name="factor">{mfa.hints.filter(hint => hint.factorId === TotpMultiFactorGenerator.FACTOR_ID).map(hint =>
          <option key={hint.uid} value={hint.uid}>{hint.displayName ?? 'Authenticator app'}</option>)}</select></label>
        <label>Authenticator code<input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required /></label>
        <button className="button button-primary" disabled={busy || !canSignIn}>Verify code</button>
        <button className="cc-link" type="button" disabled={busy} onClick={() => setMfa(null)}>Cancel</button>
      </form> : <div className="cc-stack">
        <button type="button" className="button button-primary" disabled={busy || !canSignIn} onClick={() => void authenticate(async () => {
          const provider = new GoogleAuthProvider()
          provider.setCustomParameters({ prompt: 'select_account' })
          const credential = await signInWithPopup(browserAuth(), provider)
          await establish(credential.user)
        })}>Continue with Google</button>
      </div>}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  </section>
}
