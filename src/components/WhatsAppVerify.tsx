import { useEffect, useRef, useState } from 'react'
import { Field } from './Field'
import './WhatsAppVerify.css'
import { digitsOnly } from '../data/numberInput'
import { checkCode, indianMobileOk, startCode } from '../data/whatsappVerify'

/** Under the checkout WhatsApp tick: send a code to the 10-digit number, check it, and say when it is verified. */
// api: the two calls to use; checkout's own (signed in, with csrfToken) when not given. canStart false holds the Send and Resend buttons
// (a form waiting for its security check) and shows waitText instead.
type CodeApi = { start: (phone: string) => Promise<{ resendInSeconds: number }>; check: (phone: string, code: string) => Promise<unknown> }
export function WhatsAppVerify({ phone, csrfToken = '', verified, onVerified, api, canStart = true, waitText = '' }: {
  phone: string; csrfToken?: string; verified: boolean; onVerified: () => void; api?: CodeApi; canStart?: boolean; waitText?: string
}) {
  const calls: CodeApi = api ?? { start: number => startCode(number, csrfToken), check: (number, entered) => checkCode(number, entered, csrfToken) }
  const [sent, setSent] = useState(false)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [wait, setWait] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const full = '+91' + phone

  // A number that stops being verified (the server dropped the proof) starts again at Send code.
  useEffect(() => { if (!verified) { setSent(false); setCode(''); setWait(0) } }, [verified])
  // A different number needs its own code.
  useEffect(() => { setSent(false); setCode(''); setMessage(''); setWait(0) }, [phone])
  useEffect(() => {
    if (wait <= 0) return
    const timer = window.setTimeout(() => setWait(seconds => seconds - 1), 1000)
    return () => window.clearTimeout(timer)
  }, [wait])

  async function send() {
    if (busy || !canStart || !indianMobileOk(phone)) return
    setBusy(true); setMessage('')
    try {
      const { resendInSeconds } = await calls.start(full)
      setSent(true); setCode(''); setWait(Math.max(0, Number(resendInSeconds) || 0))
      setMessage('We sent a 6-digit code to your WhatsApp.')
      requestAnimationFrame(() => box.current?.querySelector('input')?.focus())
    } catch (err) { setMessage(err instanceof Error ? err.message : 'We could not send the code.') }
    finally { setBusy(false) }
  }

  async function check() {
    if (busy || code.length !== 6) return
    setBusy(true); setMessage('')
    try { await calls.check(full, code); onVerified() }
    catch (err) { setMessage(err instanceof Error ? err.message : 'The code could not be checked.') }
    finally { setBusy(false) }
  }

  return <div className="ks-wa-verify" ref={box}>
    {!verified && !sent && <button type="button" className="button" disabled={busy || !canStart || !indianMobileOk(phone)} aria-busy={busy} onClick={() => void send()}>Send code on WhatsApp</button>}
    {!verified && sent && <>
      <Field label="WhatsApp code" hint="The 6 digits we sent you on WhatsApp">
        <input name="whatsapp-code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} pattern="[0-9]{6}" value={code}
          onChange={event => setCode(digitsOnly(event.target.value, 6))}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void check() } }} />
      </Field>
      <div className="ks-wa-verify-actions">
        <button type="button" className="button button-primary" disabled={busy || code.length !== 6} onClick={() => void check()}>Verify</button>
        <button type="button" className="button" disabled={busy || !canStart || wait > 0} onClick={() => void send()}>{wait > 0 ? `Resend code in ${wait}s` : 'Resend code'}</button>
      </div>
    </>}
    <p aria-live="polite" className={verified ? 'ks-wa-verified' : 'ks-field-hint'}>{verified ? '✓ WhatsApp number verified' : message || (!canStart && indianMobileOk(phone) ? waitText : '')}</p>
  </div>
}
