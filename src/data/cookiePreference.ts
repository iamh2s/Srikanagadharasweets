import { firebasePublicConfig, firebaseSignInEnabled } from './firebaseConfig'
import { isAdminPath } from './adminRoute'
import { clarityAvailable, clarityLoaded, startClarity, stopClarity } from './clarity'
import { gtmAvailable, gtmLoaded, startGtm, stopGtm } from './googleTagManager'

export type CookieChoice = 'essential' | 'analytics'
const key = 'kanagadhara.cookie-choice.v1'
let temporary: CookieChoice | null = null
// GA4 runs through Tag Manager when it is configured, so the Firebase path stays off and can't count visits twice.
const googleAnalyticsAvailable = import.meta.env.VITE_FIREBASE_ANALYTICS === '1' && firebaseSignInEnabled && Boolean(firebasePublicConfig.measurementId) && !gtmAvailable
/** True when any optional analytics service is configured for this build. */
export const analyticsAvailable = googleAnalyticsAvailable || gtmAvailable || clarityAvailable
const services = [
  // One Google line: Tag Manager, when it is configured, is how Google Analytics runs.
  gtmAvailable && ['Google Analytics (through Google Tag Manager)', 'counts visits'],
  googleAnalyticsAvailable && ['Google Analytics', 'counts visits'],
  clarityAvailable && ['Microsoft Clarity', 'records your visit (clicks and scrolling)'],
].filter(service => service !== false)
/** Consent banner text, short so both buttons show on a small phone: each configured service and what it does. How long it
 * keeps data is on the cookie policy page. */
export const analyticsNotice = `Only if you allow it, ${services.map(([name, does]) => `${name} ${does}`).join(' and ')}, to improve the shop. You can change this any time in Cookie settings.`

export function cookieChoice(): CookieChoice | null {
  try {
    const value = localStorage.getItem(key)
    return value === 'essential' || value === 'analytics' ? value : temporary
  } catch { return temporary }
}

export function saveCookieChoice(choice: CookieChoice) {
  temporary = choice
  try { localStorage.setItem(key, choice) } catch { /* Keep the choice for this visit. */ }
  window.dispatchEvent(new Event('sks-cookie-choice'))
}

/**
 * Expire Google Analytics' _ga and _ga_<id> cookies. The Firebase path sets them on this host only; the Tag Manager tag
 * sets them on the registrable domain, so each parent domain is expired too (never the bare top-level name, which no cookie can use).
 */
export function clearGoogleCookies() {
  const host = window.location.hostname
  const labels = /^[\d.]+$/.test(host) || host.includes(':') ? [] : host.split('.')
  const domains = labels.slice(0, -1).map((_, index) => labels.slice(index).join('.'))
  for (const pair of document.cookie.split(';')) {
    const name = pair.split('=')[0].trim()
    if (name !== '_ga' && !name.startsWith('_ga_')) continue
    document.cookie = `${name}=; Max-Age=0; path=/`
    for (const domain of domains) document.cookie = `${name}=; Max-Age=0; path=/; domain=${domain}`
  }
}

let googleLoaded = false
/** True once a tracker has started on this page; only a reload removes it. */
export function trackersLoaded() { return googleLoaded || clarityLoaded() || gtmLoaded() }

// The dashboard, and the page from a payment e-mail: its address ends in the payment's id.
const untracked = (pathname: string) => isAdminPath(pathname) || /^\/received\/?$/.test(pathname)

/**
 * Apply the visitor's choice for the current page. Analytics never runs on
 * admin pages or /received. Neither tracker can be fully unloaded once started, so a
 * withdrawal or a move into admin reloads the page without them.
 */
export function configureAnalytics(pathname = window.location.pathname) {
  if (!analyticsAvailable) return
  const allowed = cookieChoice() === 'analytics' && !untracked(pathname)
  if (googleAnalyticsAvailable) {
    Object.assign(window, { ['ga-disable-' + firebasePublicConfig.measurementId]: !allowed })
    if (allowed && !googleLoaded) {
      googleLoaded = true
      void import('../firebase').then(({ getFirebaseAnalytics }) => {
        if (cookieChoice() === 'analytics' && !untracked(window.location.pathname)) return getFirebaseAnalytics()
      }).catch(() => console.error('Firebase Analytics initialization failed.'))
    }
  }
  if (allowed) { startGtm(); startClarity(); return }
  if (cookieChoice() !== 'analytics') clearGoogleCookies()
  if (trackersLoaded()) {
    stopGtm()
    stopClarity()
    window.location.reload()
  }
}
