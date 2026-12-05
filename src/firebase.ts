import { getApps, initializeApp } from '@firebase/app'
import { firebasePublicConfig } from './data/firebaseConfig'

export const app = getApps().find(candidate => candidate.name === 'sks-web') ??
  initializeApp(firebasePublicConfig, 'sks-web')

export async function getFirebaseAnalytics() {
  if (import.meta.env.VITE_FIREBASE_ANALYTICS !== '1' || !firebasePublicConfig.measurementId) return
  const { initializeAnalytics, isSupported, setConsent } = await import('@firebase/analytics')
  if (!await isSupported()) return
  // Measurement only. Set before initializing, this becomes the default consent state.
  setConsent({ analytics_storage: 'granted', ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' })
  return initializeAnalytics(app, { config: { allow_google_signals: false, allow_ad_personalization_signals: false } })
}
