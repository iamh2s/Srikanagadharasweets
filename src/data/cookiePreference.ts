import { firebasePublicConfig, firebaseSignInEnabled } from './firebaseConfig'
import { isAdminPath } from './adminRoute'
import { clarityAvailable, clarityLoaded, startClarity, stopClarity } from './clarity'

export type CookieChoice = 'essential' | 'analytics'
const key = 'kanagadhara.cookie-choice.v1'
let temporary: CookieChoice | null = null
const googleAnalyticsAvailable = import.meta.env.VITE_FIREBASE_ANALYTICS === '1' && firebaseSignInEnabled && Boolean(firebasePublicConfig.measurementId)
/** True when any optional analytics service is configured for this build. */
export const analyticsAvailable = googleAnalyticsAvailable || clarityAvailable
const services = [
  googleAnalyticsAvailable && ['Google Analytics', 'Google Analytics keeps data linked to your browser for 2 months.'],
  clarityAvailable && ['Microsoft Clarity (session recordings and heatmaps)', 'Clarity keeps recordings for 30 days, or 9 months if we save one, and heatmaps for 9 months.'],
].filter(service => service !== false)
/** Consent banner text: each configured service, its purpose, how long it keeps data and how to withdraw. */
export const analyticsNotice = `With your permission, we also use ${services.map(([name]) => name).join(' and ')} to see how visitors use the shop and improve it. ${services.map(([, kept]) => kept).join(' ')} Nothing starts unless you allow it, and you can withdraw at any time from Cookie settings in the footer.`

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

let googleLoaded = false
/** True once a tracker has started on this page; only a reload removes it. */
export function trackersLoaded() { return googleLoaded || clarityLoaded() }

/**
 * Apply the visitor's choice for the current page. Analytics never runs on
 * admin pages. Neither tracker can be fully unloaded once started, so a
 * withdrawal or a move into admin reloads the page without them.
 */
export function configureAnalytics(pathname = window.location.pathname) {
  if (!analyticsAvailable) return
  const allowed = cookieChoice() === 'analytics' && !isAdminPath(pathname)
  if (googleAnalyticsAvailable) {
    Object.assign(window, { ['ga-disable-' + firebasePublicConfig.measurementId]: !allowed })
    if (allowed && !googleLoaded) {
      googleLoaded = true
      void import('../firebase').then(({ getFirebaseAnalytics }) => {
        if (cookieChoice() === 'analytics' && !isAdminPath(window.location.pathname)) return getFirebaseAnalytics()
      }).catch(() => console.error('Firebase Analytics initialization failed.'))
    }
  }
  if (allowed) { startClarity(); return }
  if (trackersLoaded()) {
    stopClarity()
    window.location.reload()
  }
}
