import { useSyncExternalStore } from 'react'

// Whether a customer is signed in, as the nav's account lookup found it; undefined until it answers.
let signedIn: boolean | undefined
const listeners = new Set<() => void>()

export function setSignedIn(value: boolean | undefined) {
  signedIn = value
  listeners.forEach(listener => listener())
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export const useSignedIn = () => useSyncExternalStore(subscribe, () => signedIn, () => undefined)
