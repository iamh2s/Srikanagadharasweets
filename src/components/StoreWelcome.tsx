import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { firebaseSignInEnabled } from '../data/firebaseConfig'
import { analyticsAvailable, analyticsNotice, cookieChoice, saveCookieChoice, type CookieChoice } from '../data/cookiePreference'
import './StoreWelcome.css'

// Matches the sticky header's scroll-padding-top in index.css.
const headerSpace = 100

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
  const panel = useRef<HTMLElement>(null)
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
  const shown = !waitingForAccount && !verificationInProgress
    && (settings || !(page === 'privacy' || page === 'payment/status' || (choice && !invite)))
  useEffect(() => {
    const aside = panel.current
    if (!shown || !aside) return
    // While the panel is open, reserve its height at the bottom of the page so a focused link
    // is never hidden under it (WCAG 2.4.11). The CSS reads --store-welcome-space.
    const root = document.documentElement
    const reserve = () => root.style.setProperty('--store-welcome-space', Math.ceil(window.innerHeight - aside.getBoundingClientRect().top) + 8 + 'px')
    // Browsers apply scroll-padding only when they decide to scroll, and leave a control that is on
    // screen (or partly so) where it is, even under the panel. After their own scroll, lift the page by
    // the overlap, but never so far that the control's top passes under the sticky header.
    const reveal = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof Element) || aside.contains(target)) return
      window.setTimeout(() => {
        const box = target.getBoundingClientRect()
        const panelTop = aside.getBoundingClientRect().top
        if (box.bottom <= panelTop || box.top >= window.innerHeight) return
        const lift = Math.min(box.bottom - panelTop + 8, box.top - headerSpace)
        if (lift > 0) window.scrollBy({ top: lift, behavior: 'instant' })
      }, 0)
    }
    const observer = new ResizeObserver(reserve)
    observer.observe(aside)
    window.addEventListener('resize', reserve)
    document.addEventListener('focusin', reveal)
    root.dataset.storeWelcome = 'open'
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', reserve)
      document.removeEventListener('focusin', reveal)
      root.style.removeProperty('--store-welcome-space')
      delete root.dataset.storeWelcome
    }
  }, [shown])
  if (!shown) return null
  return <aside ref={panel} className="store-welcome" aria-label="Shopping and cookie preferences">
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
          ? ` ${analyticsNotice} Your choice is saved on this browser.`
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
