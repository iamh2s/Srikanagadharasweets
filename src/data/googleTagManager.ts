declare global {
  interface Window { dataLayer?: unknown[]; gtag?: (...args: unknown[]) => void }
}

/** A public container ID such as GTM-5MGSWRJH; anything else is ignored. */
export const validGtmId = (raw: unknown) => {
  const id = typeof raw === 'string' ? raw.trim() : ''
  return /^GTM-[A-Z0-9]{4,12}$/.test(id) ? id : ''
}

const containerId = validGtmId(import.meta.env.VITE_GTM_ID)
export const gtmAvailable = containerId !== ''

let loaded = false
export function gtmLoaded() { return loaded }

/** gtag.js reads Arguments objects from the data layer, so this must be a plain function and push \`arguments\`. */
function gtag(..._command: unknown[]) {
  const layer = (window.dataLayer ??= [])
  layer.push(arguments)
}

/** Load Tag Manager once, only after the visitor has allowed optional analytics. Never call it on admin pages. */
export function startGtm() {
  if (!gtmAvailable || loaded) return
  window.dataLayer ??= []
  window.gtag = gtag
  // Everything starts denied; only analytics storage is then granted. The queued commands run before the container does.
  gtag('consent', 'default', { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied', analytics_storage: 'denied' })
  gtag('consent', 'update', { analytics_storage: 'granted' })
  // Before the container starts: no custom, third-party or sandboxed tag may run in it, whatever the container holds.
  window.dataLayer.push({ 'gtm.blocklist': ['customScripts', 'customPixels', 'nonGooglePixels', 'nonGoogleScripts', 'nonGoogleIframes', 'sandboxedScripts', 'd', 'j', 'jsm'] })
  window.dataLayer.push({ 'gtm.start': Date.now(), event: 'gtm.js' })
  const script = document.createElement('script')
  script.async = true
  script.src = 'https://www.googletagmanager.com/gtm.js?id=' + encodeURIComponent(containerId)
  document.head.appendChild(script)
  loaded = true
}

/** Withdraw consent: analytics storage is denied. The caller clears the _ga cookies and reloads. */
export function stopGtm() {
  if (loaded) gtag('consent', 'update', { analytics_storage: 'denied' })
}
