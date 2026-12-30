import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { firebaseSignInEnabled } from '../data/firebaseConfig'
import { analyticsAvailable, analyticsNotice, cookieChoice, saveCookieChoice, type CookieChoice } from '../data/cookiePreference'
import { giftsOn, keptCode } from '../data/giftCode'
import { useGiftPercent } from './GiftLine'
import './StoreWelcome.css'

// Scrolling the page never moves a control inside a fixed or sticky box (the header, drawers, this panel).
function pinned(element: Element | null): boolean {
  for (; element; element = element.parentElement) {
    if (/^(fixed|sticky)$/.test(getComputedStyle(element).position)) return true
  }
  return false
}

// How far to scroll so a focused control clears the sticky header and the panel. A control under the
// header comes down first; one under the panel goes up, but never so far its top passes under the header.
export function focusLift(top: number, bottom: number, panelTop: number, headerSpace: number) {
  return top < headerSpace ? top - headerSpace : Math.max(0, Math.min(bottom - panelTop + 8, top - headerSpace))
}

function welcomed() {
  try { return Boolean(sessionStorage.getItem('sks-welcomed')) } catch { return false }
}

function giftWasSeen() {
  try { return Boolean(sessionStorage.getItem('sks-gift-seen')) } catch { return false }
}

// Pages where the box would cover the pay step, or where the checkout already says what the gift is.
const NO_GIFT_PAGES = ['privacy', 'cookies', 'cart', 'checkout', 'payment/status']

export function StoreWelcome({ page }: { page: string }) {
  const [choice, setChoice] = useState(cookieChoice)
  const [dismissed, setDismissed] = useState(welcomed)
  const [accountGate, setAccountGate] = useState<'checking' | 'required' | 'complete'>(() =>
    firebaseSignInEnabled && !welcomed() ? 'checking' : 'complete',
  )
  const [settings, setSettings] = useState(false)
  const panel = useRef<HTMLElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  // The control that opened Cookie settings, which gets focus back when they close.
  const opener = useRef<HTMLElement | null>(null)
  const accountPage = page.startsWith('account')
  const code = giftsOn ? keptCode() : ''
  const giftPercent = useGiftPercent(code)
  const [giftSeen, setGiftSeen] = useState(giftWasSeen)
  useEffect(() => {
    const open = () => {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      setSettings(true)
    }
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
  function closeGift() {
    setGiftSeen(true)
    try { sessionStorage.setItem('sks-gift-seen', '1') } catch { /* Session storage is optional. */ }
  }
  function choose(value: CookieChoice) {
    saveCookieChoice(value)
    setChoice(value)
    setSettings(false)

  }
  const invite = accountGate === 'required' && !dismissed && !accountPage
  const waitingForAccount = accountGate === 'checking' && !dismissed && !accountPage
  const verificationInProgress = accountPage && firebaseSignInEnabled && accountGate !== 'complete'
  // The gift of a shared link shows in this same box, once, even to someone who already chose their cookies.
  // After the cookie choice: with both in the box, the cookie buttons fell below a small phone's screen.
  const gift = choice && !settings && !giftSeen && !NO_GIFT_PAGES.includes(page) ? giftPercent : null
  // /my-code asks for one thing, its own sign-in and button: no sign-in, cookie or gift box there unless someone asks for the settings.
  const shown = !waitingForAccount && !verificationInProgress
    && (settings || (page !== 'my-code' && (Boolean(gift) || !(page === 'privacy' || page === 'cookies' || page === 'payment/status' || (choice && !invite)))))
  // Settings someone asked for take focus to their heading, so a keyboard or screen reader user lands on them.
  // Not if the shopper moved on while the panel was held back (an account check): only from the opener or nowhere.
  useEffect(() => {
    const active = document.activeElement
    if (settings && shown && (active === opener.current || active === document.body || active === null)) heading.current?.focus()
  }, [settings, shown])
  useEffect(() => {
    if (settings) return
    const target = opener.current
    opener.current = null
    // Only when focus went with the closed settings, never away from something the shopper moved to.
    const lost = document.activeElement === document.body || panel.current?.contains(document.activeElement)
    if (target?.isConnected && lost) target.focus()
  }, [settings])
  useEffect(() => {
    const aside = panel.current
    if (!shown || !aside) return
    // While the panel is open, reserve its height at the bottom of the page so a focused link
    // is never hidden under it (WCAG 2.4.11). The CSS reads --store-welcome-space.
    const root = document.documentElement
    const reserve = () => root.style.setProperty('--store-welcome-space', Math.ceil(window.innerHeight - aside.getBoundingClientRect().top) + 8 + 'px')
    // Browsers apply scroll-padding only when they decide to scroll, and leave a control that is on
    // screen (or partly so) where it is, even under the panel or the sticky header. After their own scroll,
    // bring a control's top out from under the header, or lift it clear of the panel without passing the header.
    let stopWatching = () => {}
    const reveal = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof Element) || pinned(target)) return
      stopWatching()
      // Cleared when the watch ends, so a pending wait for an animation can't lift the page afterwards.
      let active = true
      const settle = () => {
        if (!active || document.activeElement !== target) return
        // A scroll-reveal animation can still be sliding the control into place: measure where it ends.
        const sliding = document.getAnimations().filter(animation => animation.playState === 'running'
          && animation.effect instanceof KeyframeEffect && animation.effect.target?.contains(target)
          && animation.effect.getComputedTiming().iterations !== Infinity)
        if (sliding.length) { void Promise.allSettled(sliding.map(animation => animation.finished)).then(settle); return }
        // The browser's focus scroll is over, so any later scroll is the user's: stop following scrolls.
        window.removeEventListener('scroll', quiet)
        const box = target.getBoundingClientRect()
        const panelTop = aside.getBoundingClientRect().top
        if (box.bottom <= 0 || box.top >= window.innerHeight) return
        // The sticky header's height, which the Navbar keeps in scroll-padding-top.
        const headerSpace = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0
        const lift = focusLift(box.top, box.bottom, panelTop, headerSpace)
        if (lift) window.scrollBy({ top: lift, behavior: 'instant' })
      }
      // Measure only once the page has stopped scrolling: the browser's smooth scroll for this focus can
      // still be running, and a mid-scroll lift lands in the wrong place.
      let timer = 0
      const quiet = () => { window.clearTimeout(timer); timer = window.setTimeout(settle, 150) }
      // A reveal animation can also start after the lift (the lift scrolls its section into view): check again when it ends.
      // shortcut: any reveal ending inside the 4 s watch re-measures, so a page script's scroll then can be undone (a shopper's own wheel, touch, key or pointer ends the watch first); count only reveals that end shown (aos-animate) if script scrolls ever matter.
      const moved = (event: Event) => { if (event.target instanceof Element && event.target.contains(target)) quiet() }
      // The shopper's own wheel, touch, click or key ends the watch, so a lift never moves the page against them.
      // Tab's keydown comes before its focusin, so it can't end its own watch.
      const userInput = () => stopWatching()
      const watch = (on: boolean) => {
        const method = on ? 'addEventListener' : 'removeEventListener'
        window[method]('scroll', quiet, { passive: true })
        document[method]('transitionend', moved)
        document[method]('animationend', moved)
        for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) window[method](type, userInput, { capture: true, passive: true })
      }
      quiet()
      watch(true)
      const stop = window.setTimeout(() => { active = false; watch(false) }, 4000)
      stopWatching = () => { active = false; watch(false); window.clearTimeout(timer); window.clearTimeout(stop) }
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
      stopWatching()
      root.style.removeProperty('--store-welcome-space')
      delete root.dataset.storeWelcome
    }
  }, [shown])
  if (!shown) return null
  return <aside ref={panel} className="store-welcome" aria-label="Shopping and cookie preferences">
    {gift && <section data-nosnippet="" className="welcome-gift" aria-labelledby="welcome-gift">
      <h2 id="welcome-gift">{gift}% off your sweets</h2>
      <p>Your code {code} is filled in at checkout.</p>
      <div className="welcome-actions">
        <button type="button" onClick={closeGift}>Got it</button>
      </div>
    </section>}
    {/* Cookie settings, asked for from the footer or the cookie policy, come before the account invite. */}
    {invite && !settings && <section data-nosnippet="" aria-labelledby="welcome-account">
      <h2 id="welcome-account">Account verification</h2>
      <p>You can look around without signing in. To order, please sign in.</p>
      <div className="welcome-actions">
        <Link className="welcome-primary" to={page === 'checkout' ? '/account?next=checkout' : '/account'}>Sign in</Link>
        <button type="button" onClick={dismiss}>Look around</button>
      </div>
    </section>}
    {(settings || (!invite && !choice)) && <section data-nosnippet="" aria-labelledby="welcome-cookies">
      <h2 id="welcome-cookies" ref={heading} tabIndex={-1}>Cookie preferences</h2>
      <p>
        Essential storage runs sign-in, your bag and checkout.
        {analyticsAvailable ? ` ${analyticsNotice}` : ' Optional analytics are not enabled in this environment.'}
        {' '}<Link to="/cookies" onClick={() => { opener.current = null; setSettings(false) }}>Read the cookie policy</Link>
      </p>
      {/* Neither choice is pushed (the 1 January rules). */}
      <div className="welcome-actions welcome-equal">
        <button type="button" onClick={() => choose('essential')}>Essential only</button>
        {analyticsAvailable && <button type="button" onClick={() => choose('analytics')}>Allow optional analytics</button>}
      </div>
    </section>}
  </aside>
}
