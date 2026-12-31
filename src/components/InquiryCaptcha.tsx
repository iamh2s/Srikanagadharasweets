import { useEffect, useState } from 'react'
import LoginCaptcha, { CaptchaStatus } from './LoginCaptcha'
import { inquiryInboxEnabled } from '../data/inquiryClient'

// atCheckout: used whatever the forms' own switch says, and out of sight until there is something to do or to say.
export function useInquiryCaptcha(atCheckout = false) {
  const enabled = atCheckout || inquiryInboxEnabled
  const [siteKey, setSiteKey] = useState<string | null>()
  // Whether the server has WhatsApp messages on: the forms show their WhatsApp box only when it says so.
  const [whatsapp, setWhatsapp] = useState(false)
  // Whether the server emails customers: the forms mention the email only when it says so.
  const [email, setEmail] = useState(false)
  const [token, setToken] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [failed, setFailed] = useState(false)
  const [settingsAttempt, setSettingsAttempt] = useState(0)
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    fetch('/api/v1/inquiries/captcha', { cache: 'no-store', signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('Security check unavailable')
      const { data } = await response.json()
      if (data?.siteKey !== null && typeof data?.siteKey !== 'string') throw new Error('Invalid security settings')
      if (!controller.signal.aborted) { setSiteKey(data.siteKey); setWhatsapp(data?.whatsapp === true); setEmail(data?.email === true) }
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [settingsAttempt])

  const [widgetFailed, setWidgetFailed] = useState(false)
  const [tick, setTick] = useState(false)
  const ready = !enabled || siteKey === null || Boolean(token)
  const reset = () => { setToken(''); setAttempt(value => value + 1) }
  // Try again fetches the settings again if they failed, otherwise draws a new widget.
  const retry = () => { if (failed) { setFailed(false); setSettingsAttempt(value => value + 1) } else reset() }
  return {
    ready,
    whatsapp,
    email,
    token,
    reset,
    // The status line under the widget says why the send button waits, and what to do if the check fails.
    widget: <>
      {siteKey && <LoginCaptcha key={attempt} action="inquiry" hidden={atCheckout} siteKey={siteKey} onToken={setToken} onFailed={setWidgetFailed} onTick={setTick} />}
      <CaptchaStatus quiet={atCheckout} ready={ready} failed={failed || (Boolean(siteKey) && widgetFailed)} tick={tick} onRetry={retry} />
    </>,
  }
}
