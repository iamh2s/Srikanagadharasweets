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
    'before-interactive-callback': () => void
    'after-interactive-callback': () => void
    size: WidgetSize
    appearance?: 'interaction-only'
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

// Why the send button waits: a polite line while the check runs, and a way on if it fails or never loads.
// The region is always there, empty once the check passes, so screen readers hear each change.
export function CaptchaStatus({ ready, failed, tick = false, quiet = false, onRetry, help = <>, or call the shop on <a href={storePhoneHref}>{storePhone}</a></> }: {
  ready: boolean
  failed: boolean
  tick?: boolean // Cloudflare is waiting for its box to be ticked
  quiet?: boolean // say nothing while the check runs by itself
  onRetry: () => void
  help?: ReactNode
}) {
  const line = useRef<HTMLParagraphElement>(null)
  // When Try again goes while it has focus (Cloudflare's own retry drew the box), focus moves to this line, as a click does.
  const retry = useRef<HTMLButtonElement | null>(null)
  const retryLostFocus = useRef(false)
  const retryRef = (button: HTMLButtonElement | null) => {
    if (!button && retry.current && document.activeElement === retry.current) retryLostFocus.current = true
    retry.current = button
  }
  useLayoutEffect(() => {
    if (!retryLostFocus.current) return
    retryLostFocus.current = false
    line.current?.focus()
  })
  return <p ref={line} tabIndex={-1} role="status" className={'ks-captcha-status ' + (!ready && failed ? 'ks-field-error' : 'ks-field-hint')}>
    {ready ? null : failed ? <span>The security check didn’t load.{' '}
      {/* Retries in place, so nothing typed is lost; focus stays on this line as the button goes. */}
      <button ref={retryRef} type="button" onClick={() => { line.current?.focus(); onRetry() }}>Try again</button>{help}.
    </span> : tick ? 'Tick the box above to continue.' : quiet ? null : 'Waiting for the security check…'}
  </p>
}

// The caller shows CaptchaStatus for onFailed and onTick, and remounts this widget (a new key) to try again.
export default function LoginCaptcha({ siteKey, onToken, onFailed, onTick, action = 'login', hidden = false }: {
  hidden?: boolean // nothing is drawn unless Cloudflare wants the box ticked
  siteKey: string
  onToken: (token: string) => void
  onFailed: (failed: boolean) => void
  onTick: (tick: boolean) => void
  action?: 'login' | 'inquiry' | 'customer_login' // the server refuses a token minted for another action
}) {
  const element = useRef<HTMLDivElement>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => { onFailed(failed) }, [failed, onFailed])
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
    onTick(false)
    let active = true
    let widget: string | undefined
    let turnstile: Turnstile | undefined
    // Only loading counts: once the widget is drawn, a box the customer must tick may take as long as it takes.
    const slow = window.setTimeout(() => { if (active) setFailed(true) }, 20_000)
    loadTurnstile().then(loaded => {
      if (!active || !element.current) return
      turnstile = loaded
      widget = loaded.render(element.current, {
        sitekey: siteKey,
        action,
        size,
        ...(hidden && { appearance: 'interaction-only' as const }),
        callback: token => { if (active) { setFailed(false); onTick(false); onToken(token) } },
        'expired-callback': () => { if (active) onToken('') },
        'error-callback': () => { if (active) { onToken(''); setFailed(true) } },
        // The box is drawn and waits for a tick, so an earlier error (Cloudflare retries on its own) no longer stands.
        'before-interactive-callback': () => { if (active) { setFailed(false); onTick(true) } },
        'after-interactive-callback': () => { if (active) onTick(false) },
      })
      window.clearTimeout(slow)
      setFailed(false) // a script that arrived after the 20 s is fine after all
    }).catch(() => { window.clearTimeout(slow); if (active) setFailed(true) })
    return () => {
      active = false
      window.clearTimeout(slow)
      if (widget !== undefined) turnstile?.remove(widget)
    }
  }, [action, hidden, onTick, onToken, siteKey, size])

  return <div ref={element} className="store-captcha" aria-label={action === 'inquiry' ? 'Enquiry security check' : 'Sign-in security check'} />
}
