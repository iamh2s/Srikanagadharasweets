import { useEffect, useState } from 'react'
import LoginCaptcha, { CaptchaStatus } from './LoginCaptcha'
import { inquiryInboxEnabled } from '../data/inquiryClient'

export function useInquiryCaptcha() {
  const [siteKey, setSiteKey] = useState<string | null>()
  const [token, setToken] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!inquiryInboxEnabled) return
    const controller = new AbortController()
    fetch('/api/v1/inquiries/captcha', { cache: 'no-store', signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('Security check unavailable')
      const { data } = await response.json()
      if (data?.siteKey !== null && typeof data?.siteKey !== 'string') throw new Error('Invalid security settings')
      if (!controller.signal.aborted) setSiteKey(data.siteKey)
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [])

  const [widgetFailed, setWidgetFailed] = useState(false)
  const ready = !inquiryInboxEnabled || siteKey === null || Boolean(token)
  return {
    ready,
    token,
    reset() { setToken(''); setAttempt(value => value + 1) },
    // The status line under the widget says why the send button waits, and what to do if the check fails.
    widget: <>
      {siteKey && <LoginCaptcha key={attempt} action="inquiry" siteKey={siteKey} onToken={setToken} onFailed={setWidgetFailed} />}
      <CaptchaStatus ready={ready} failed={failed || (Boolean(siteKey) && widgetFailed)} />
    </>,
  }
}
