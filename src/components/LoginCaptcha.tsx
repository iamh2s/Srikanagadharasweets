import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { storePhone, storePhoneHref } from '../data/storeContact'

type WidgetSize = 'compact' | 'flexible'

type Turnstile = {
  render: (element: HTMLElement, options: {
    sitekey: string
    action: string
    callback: (token: string) => void
    'expired-callback': () => void
    'error-callback': () => void
    size: WidgetSize
  }) => string
  remove: (id: string) => void
}

const api = () => (window as Window & { turnstile?: Turnstile }).turnstile
let scriptLoad: Promise<Turnstile> | undefined

function loadTurnstile() {
  const existing = api()
  if (existing) return Promise.resolve(existing)
  scriptLoad ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
    script.async = true
    script.onload = () => {
      const loaded = api()
      if (loaded) resolve(loaded)
      else {
        script.remove()
        reject(new Error('CAPTCHA did not load'))
      }
    }
    script.onerror = () => {
      script.remove()
      reject(new Error('CAPTCHA did not load'))
    }
    document.head.append(script)
  }).catch(error => {
    scriptLoad = undefined
    throw error
  })
  return scriptLoad
}

// Why the send button waits: a polite line while the check runs, and a way on if it fails or takes over 20 s.
// The region is always there, empty once the check passes, so screen readers hear each change.
export function CaptchaStatus({ ready, failed, help = <>, or call the shop on <a href={storePhoneHref}>{storePhone}</a></> }: {
  ready: boolean
  failed: boolean
  help?: ReactNode
}) {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    setSlow(false)
    if (ready) return
    const timer = window.setTimeout(() => setSlow(true), 20_000)
    return () => window.clearTimeout(timer)
  }, [ready])
  const problem = !ready && (failed || slow)
  return <p role="status" className={'ks-captcha-status ' + (problem ? 'ks-field-error' : 'ks-field-hint')}>
    {ready ? null : problem ? <span>The security check didn’t load. Please refresh the page{help}.</span> : 'Waiting for the security check…'}
  </p>
}

export default function LoginCaptcha({ siteKey, onToken, onFailed, action = 'login' }: {
  siteKey: string
  onToken: (token: string) => void
  onFailed?: (failed: boolean) => void
  action?: 'login' | 'inquiry'
}) {
  const element = useRef<HTMLDivElement>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => { onFailed?.(failed) }, [failed, onFailed])
  const [attempt, setAttempt] = useState(0)
  const [size, setSize] = useState<WidgetSize>('compact')
  useLayoutEffect(() => {
    const container = element.current
    if (!container) return
    const measure = () => setSize(container.clientWidth >= 300 ? 'flexible' : 'compact')
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    onToken('')
    let active = true
    let widget: string | undefined
    let turnstile: Turnstile | undefined
    loadTurnstile().then(loaded => {
      if (!active || !element.current) return
      turnstile = loaded
      widget = loaded.render(element.current, {
        sitekey: siteKey,
        action,
        size,
        callback: token => { if (active) { setFailed(false); onToken(token) } },
        'expired-callback': () => { if (active) onToken('') },
        'error-callback': () => { if (active) { onToken(''); setFailed(true) } },
      })
    }).catch(() => { if (active) setFailed(true) })
    return () => {
      active = false
      if (widget !== undefined) turnstile?.remove(widget)
    }
  }, [action, attempt, onToken, siteKey, size])

  return <>
    <div ref={element} className="store-captcha" aria-label={action === 'login' ? 'Sign-in security check' : 'Enquiry security check'} />
    {/* With onFailed, the caller's status line says what went wrong and what to do. */}
    {failed && !onFailed && <p role="alert">The security check could not load.{' '}
      <button type="button" className="cc-link" onClick={() => {
        setFailed(false)
        setAttempt(value => value + 1)
      }}>Try again</button>
    </p>}
  </>
}
