import { firebasePublicConfig, firebaseSignInEnabled } from './firebaseConfig'

export type CookieChoice = 'essential' | 'analytics'
const key = 'kanagadhara.cookie-choice.v1'
let temporary: CookieChoice | null = null
export const analyticsAvailable = import.meta.env.VITE_FIREBASE_ANALYTICS === '1' && firebaseSignInEnabled && Boolean(firebasePublicConfig.measurementId)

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

export function configureAnalytics() {
  if (!analyticsAvailable) return
  const allowed = cookieChoice() === 'analytics'
  Object.assign(window, { ['ga-disable-' + firebasePublicConfig.measurementId]: !allowed })
  if (allowed) void import('../firebase').then(({ getFirebaseAnalytics }) => {
    if (cookieChoice() === 'analytics') return getFirebaseAnalytics()
  }).catch(() => console.error('Firebase Analytics initialization failed.'))
}
