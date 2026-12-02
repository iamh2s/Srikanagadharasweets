import { useEffect, useState } from 'react'
import LoginCaptcha from './LoginCaptcha'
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

  return {
    ready: !inquiryInboxEnabled || siteKey === null || Boolean(token),
    token,
    reset() { setToken(''); setAttempt(value => value + 1) },
    widget: siteKey ? <LoginCaptcha key={attempt} action="inquiry" siteKey={siteKey} onToken={setToken} />
      : failed ? <p role="alert">The security check is unavailable. Reload the page to try again.</p> : null,
  }
}
