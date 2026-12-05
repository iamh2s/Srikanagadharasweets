import { firebasePublicConfig, firebaseSignInEnabled } from './firebaseConfig'
import { isAdminPath } from './adminRoute'
import { clarityAvailable, clarityLoaded, startClarity, stopClarity } from './clarity'

export type CookieChoice = 'essential' | 'analytics'
const key = 'kanagadhara.cookie-choice.v1'
let temporary: CookieChoice | null = null
const googleAnalyticsAvailable = import.meta.env.VITE_FIREBASE_ANALYTICS === '1' && firebaseSignInEnabled && Boolean(firebasePublicConfig.measurementId)
/** True when any optional analytics service is configured for this build. */
export const analyticsAvailable = googleAnalyticsAvailable || clarityAvailable
/** The configured services, named in the cookie banner. */
export const analyticsServices = [googleAnalyticsAvailable && 'Google Analytics', clarityAvailable && 'Microsoft Clarity session recordings']
  .filter(Boolean).join(' and ')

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
  if (googleLoaded || clarityLoaded()) {
    stopClarity()
    window.location.reload()
  }
}
