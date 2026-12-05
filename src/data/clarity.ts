type ClarityFunction = ((...args: unknown[]) => void) & { q?: unknown[][] }
declare global {
  interface Window { clarity?: ClarityFunction }
}

const projectId = (import.meta.env.VITE_CLARITY_PROJECT_ID ?? '').trim()
// Public project IDs are short alphanumeric strings; anything else is ignored.
export const clarityAvailable = /^[a-z0-9]{6,32}$/i.test(projectId)

// Includes the aliases App renders in place (bulk-orders, policies/grievance).
const sensitivePage = /^\/(?:account|checkout|cart|payment|order-status|track-order|orders|contact|grievance|policies\/grievance|bulk-enquiry|bulk-orders|festival-preorders|festival)(?:\/|$)/

/** Pages with personal or payment details are recorded fully masked, from before they render. */
export function applyClarityMasking(pathname: string) {
  if (sensitivePage.test(pathname.toLowerCase())) document.body.setAttribute('data-clarity-mask', 'True')
  else document.body.removeAttribute('data-clarity-mask')
}

let loaded = false
export function clarityLoaded() { return loaded }

/** Load Clarity once, only after the visitor has allowed optional analytics. */
export function startClarity() {
  if (!clarityAvailable || loaded) return
  // Queue stub from the standard snippet, created here so CSP needs no inline script.
  const queue: ClarityFunction = window.clarity ?? Object.assign((...args: unknown[]) => {
    (queue.q = queue.q ?? []).push(args)
  }, { q: [] as unknown[][] })
  window.clarity = queue
  const script = document.createElement('script')
  script.async = true
  script.src = 'https://www.clarity.ms/tag/' + encodeURIComponent(projectId)
  document.head.appendChild(script)
  loaded = true
  queue('consentv2', { ad_Storage: 'denied', analytics_Storage: 'granted' })
}

/** Withdraw consent: Clarity clears its cookies and stops tracking. */
export function stopClarity() {
  if (!loaded || !window.clarity) return
  window.clarity('consentv2', { ad_Storage: 'denied', analytics_Storage: 'denied' })
  window.clarity('consent', false)
  window.clarity('stop')
}
