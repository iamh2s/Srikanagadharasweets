import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { loaderLine } from '../../shared/loaderLine'
import { logoImage } from '../data/logo'
import './StoreLoading.css'

const animationKey = (animation: Animation) => {
  const effect = animation.effect as KeyframeEffect | null
  return animation instanceof CSSAnimation ? [animation.animationName, effect?.pseudoElement, (effect?.target as Element | null)?.className].join('|') : ''
}

// The React loader carries on the startup loader's animations from where they are, so the ring does not jump and the
// logo does not fade in twice. An entrance the startup loader already finished is no longer listed, so it is finished here.
export function carryOnAnimations(startup: Animation[], own: Animation[]) {
  if (typeof CSSAnimation !== 'function') return // some in-app browsers (Instagram, WhatsApp) lack it: no carry-over
  const running = new Map(startup.map(animation => [animationKey(animation), animation.currentTime]))
  for (const animation of own) {
    if (!(animation instanceof CSSAnimation)) continue
    const time = running.get(animationKey(animation))
    if (time != null) animation.currentTime = time
    else if (animation.effect?.getComputedTiming().endTime !== Infinity) animation.finish()
  }
}

// The one page loader: the logo and a line about the page. If the page is still loading after 2 s, it adds "Please wait…".
export default function StoreLoading({ line = 'Please wait', inline = false, leaving = false }: {
  line?: string
  inline?: boolean
  leaving?: boolean
}) {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 2000)
    return () => window.clearTimeout(timer)
  }, [])
  // On first load this takes over from index.html's startup loader (main.tsx removes it after this runs).
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const startup = document.getElementById('store-startup')
    if (startup?.getAnimations && root.current) carryOnAnimations(startup.getAnimations({ subtree: true }), root.current.getAnimations({ subtree: true }))
  }, [])
  return <div ref={root} className={`tl${inline ? ' tl--inline' : ''}${leaving ? ' tl--leaving' : ''}`} role="status" aria-live="polite">
    <div className="tl__logo"><img {...logoImage} alt="" width={120} height={120} /></div>
    <p className="tl__message">{line}</p>
    {slow && line !== 'Please wait' && <p className="tl__slow">Please wait…</p>}
  </div>
}

// The loader keeps its own state, so showing and hiding it never re-renders the page under it.
let readyKey: string | null = null
let firstLoad = true
let show: (line: string) => void = () => {}

// Called once the page for this history entry has rendered (its lazy code has loaded).
export function markPageReady(key: string) {
  readyKey = key
  window.dispatchEvent(new Event('sks-page-ready'))
}

// A Navbar link: show the line for the page it opens.
export function openPageLoader(path: string) {
  show(loaderLine(path))
}

// First load (the startup loader in index.html is the same one, so it counts from navigation start),
// browser reload ("Please wait") and Navbar links. Hides 500 ms after it appeared, or once the page is ready after that.
export function PageLoader() {
  const location = useLocation()
  const [loader, setLoader] = useState<{ line: string; since: number; leaving?: boolean } | null>(() => {
    if (!firstLoad) return null
    const reload = (performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'reload'
    return { line: loaderLine(location.pathname, reload), since: 0 }
  })
  const [ready, setReady] = useState(readyKey)
  // Layout effects: a page that is ready at its first render drops the loader before that render is painted.
  useLayoutEffect(() => {
    firstLoad = false
    show = line => setLoader({ line, since: performance.now() })
    const sync = () => setReady(readyKey)
    sync()
    window.addEventListener('sks-page-ready', sync)
    return () => { show = () => {}; window.removeEventListener('sks-page-ready', sync) }
  }, [])
  const pageReady = ready === location.key
  useLayoutEffect(() => {
    if (!loader || !pageReady) return
    if (loader.leaving) {
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      const timer = window.setTimeout(() => setLoader(null), reduced ? 0 : 200)
      return () => window.clearTimeout(timer)
    }
    const wait = loader.since + 500 - performance.now()
    if (wait <= 0) { setLoader({ ...loader, leaving: true }); return }
    const timer = window.setTimeout(() => setLoader({ ...loader, leaving: true }), wait)
    return () => window.clearTimeout(timer)
  }, [loader, pageReady])

  // Tests and analytics read these; the product page starts its reveal once the loader is leaving.
  const loading = Boolean(loader && !loader.leaving)
  useEffect(() => {
    document.documentElement.dataset.pageReady = String(!loading)
    window.dispatchEvent(new Event(loading ? 'site:loader-start' : 'site:loader-complete'))
  }, [loading])

  return loader && <StoreLoading key={loader.since} line={loader.line} leaving={loader.leaving} />
}
