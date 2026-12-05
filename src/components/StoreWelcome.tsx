import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { firebaseSignInEnabled } from '../data/firebaseConfig'
import { analyticsAvailable, analyticsServices, cookieChoice, saveCookieChoice, type CookieChoice } from '../data/cookiePreference'
import './StoreWelcome.css'

function welcomed() {
  try { return Boolean(sessionStorage.getItem('sks-welcomed')) } catch { return false }
}

export function StoreWelcome({ page }: { page: string }) {
  const [choice, setChoice] = useState(cookieChoice)
  const [dismissed, setDismissed] = useState(welcomed)
  const [accountGate, setAccountGate] = useState<'checking' | 'required' | 'complete'>(() =>
    firebaseSignInEnabled && !welcomed() ? 'checking' : 'complete',
  )
  const [settings, setSettings] = useState(false)
  const accountPage = page.startsWith('account')
  useEffect(() => {
    const open = () => setSettings(true)
    const sync = () => setChoice(cookieChoice())
    const verified = () => setAccountGate('complete')
    window.addEventListener('sks-cookie-settings', open)
    window.addEventListener('storage', sync)
    window.addEventListener('sks-account-verified', verified)
    return () => {
      window.removeEventListener('sks-cookie-settings', open)
      window.removeEventListener('storage', sync)
      window.removeEventListener('sks-account-verified', verified)
    }
  }, [])
  useEffect(() => {
    if (dismissed || !firebaseSignInEnabled) { setAccountGate('complete'); return }
    const controller = new AbortController()
    setAccountGate('checking')
    fetch('/api/v1/auth/me', { cache: 'no-store', signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error('Account status could not be checked.')
        const body = await response.json()
        if (!controller.signal.aborted) setAccountGate(body.data === null ? 'required' : 'complete')
      })
      .catch(() => { if (!controller.signal.aborted) setAccountGate('required') })
    return () => controller.abort()
  }, [accountPage, dismissed])
  function dismiss() {
    setDismissed(true)
    setAccountGate('complete')
    try { sessionStorage.setItem('sks-welcomed', '1') } catch { /* Session storage is optional. */ }
  }
  function choose(value: CookieChoice) {
    saveCookieChoice(value)
    setChoice(value)
    setSettings(false)

  }
  const invite = accountGate === 'required' && !dismissed && !accountPage
  const waitingForAccount = accountGate === 'checking' && !dismissed && !accountPage
  const verificationInProgress = accountPage && firebaseSignInEnabled && accountGate !== 'complete'
  if (waitingForAccount || verificationInProgress) return null
  if (!settings && (page === 'privacy' || page === 'payment/status' || (choice && !invite))) return null
  return <aside className="store-welcome" aria-label="Shopping and cookie preferences">
    {invite && <section aria-labelledby="welcome-account">
      <h2 id="welcome-account">Account verification</h2>
      <p>Sign in or create an account to verify your details and use saved checkout information. You can also continue as a guest.</p>
      <div className="welcome-actions">
        <Link className="welcome-primary" to={page === 'checkout' ? '/account?next=checkout' : '/account'}>Sign in</Link>
        <button type="button" onClick={dismiss}>Continue as guest</button>
      </div>
    </section>}
    {!invite && (!choice || settings) && <section aria-labelledby="welcome-cookies">
      <h2 id="welcome-cookies">Cookie preferences</h2>
      <p>
        Essential storage supports secure sign-in, your basket and checkout.
        {analyticsAvailable
          ? ` Optional analytics (${analyticsServices}) stay off unless you allow them. Your choice is saved on this browser.`
          : ' Optional analytics are not enabled in this environment.'}
        {' '}<Link to="/privacy" onClick={() => setSettings(false)}>Read the privacy policy</Link>
      </p>
      <div className="welcome-actions">
        <button type="button" onClick={() => choose('essential')}>Essential only</button>
        {analyticsAvailable && <button type="button" className="welcome-primary" onClick={() => choose('analytics')}>Allow optional analytics</button>}
      </div>
    </section>}
  </aside>
}
