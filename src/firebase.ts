import { getApps, initializeApp } from '@firebase/app'
import { firebasePublicConfig } from './data/firebaseConfig'

export const app = getApps().find(candidate => candidate.name === 'sks-web') ??
  initializeApp(firebasePublicConfig, 'sks-web')

export async function getFirebaseAnalytics() {
  if (import.meta.env.VITE_FIREBASE_ANALYTICS !== '1' || !firebasePublicConfig.measurementId) return
  const { getAnalytics, isSupported } = await import('@firebase/analytics')
  if (await isSupported()) return getAnalytics(app)
}
