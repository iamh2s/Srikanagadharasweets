import { useEffect, useLayoutEffect, useRef, useState } from 'react'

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

export default function LoginCaptcha({ siteKey, onToken, action = 'login' }: {
  siteKey: string
  onToken: (token: string) => void
  action?: 'login' | 'inquiry'
}) {
  const element = useRef<HTMLDivElement>(null)
  const [failed, setFailed] = useState(false)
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
    {failed && <p role="alert">The security check could not load.{' '}
      <button type="button" className="cc-link" onClick={() => {
        setFailed(false)
        setAttempt(value => value + 1)
      }}>Try again</button>
    </p>}
  </>
}
