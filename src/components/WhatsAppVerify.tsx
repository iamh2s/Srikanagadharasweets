import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Field } from './Field'
import './WhatsAppVerify.css'
import { digitsOnly } from '../data/numberInput'
import { checkCode, indianMobileOk, knownNumber, startCode } from '../data/whatsappVerify'

/** Under the checkout WhatsApp tick: send a code to the 10-digit number, check it, and say when it is verified. */
// api: the two calls to use; checkout's own (signed in, with csrfToken) when not given. canStart false holds the Send and Resend buttons
// (a form waiting for its security check) and shows waitText instead.
// known asks, without sending anything, whether the number needs a code at all. ask false: the server has just refused this
// number, so don't ask again. security: the check a code needs first, drawn only once a number is waiting for a code.
type CodeApi = {
  known?: (phone: string) => Promise<boolean>
  start: (phone: string) => Promise<{ resendInSeconds?: number; status?: string }>; check: (phone: string, code: string) => Promise<unknown>
}
export function WhatsAppVerify({ phone, csrfToken = '', verified, onVerified, api, canStart = true, waitText = '', ask = true, security }: {
  phone: string; csrfToken?: string; verified: boolean; onVerified: () => void; api?: CodeApi; canStart?: boolean; waitText?: string; ask?: boolean; security?: ReactNode
}) {
  const calls: CodeApi = api ?? { known: number => knownNumber(number, csrfToken), start: number => startCode(number, csrfToken), check: (number, entered) => checkCode(number, entered, csrfToken) }
  const [asking, setAsking] = useState(false)
  const [sent, setSent] = useState(false)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [wait, setWait] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  // Set by the button that got the number verified: it disappears, so focus moves to the ✓ line.
  const passed = useRef(false)
  const line = useRef<HTMLParagraphElement>(null)
  const full = '+91' + phone

  // A number that stops being verified (the server dropped the proof) starts again at Send code.
  useEffect(() => { if (!verified) { setSent(false); setCode(''); setWait(0) } }, [verified])
  useEffect(() => { if (verified && passed.current) { passed.current = false; line.current?.focus() } }, [verified])
  // A different number needs its own code.
  useEffect(() => { setSent(false); setCode(''); setMessage(''); setWait(0) }, [phone])
  // A number checked before needs no code: ask once it is complete, and again when it changes. Before paint, so the
  // wait line never flashes up while the answer is coming.
  useLayoutEffect(() => {
    if (!ask || verified || !calls.known || !indianMobileOk(phone)) return
    let current = true
    setAsking(true)
    void calls.known(full).then(known => {
      if (!current) return
      setAsking(false)
      if (known) onVerified()
    })
    return () => { current = false; setAsking(false) }
  }, [phone])
  useEffect(() => {
    if (wait <= 0) return
    const timer = window.setTimeout(() => setWait(seconds => seconds - 1), 1000)
    return () => window.clearTimeout(timer)
  }, [wait])

  async function send() {
    if (busy || !canStart || !indianMobileOk(phone)) return
    setBusy(true); setMessage('')
    try {
      const { resendInSeconds, status } = await calls.start(full)
      if (status === 'verified') { passed.current = true; onVerified(); return }
      setSent(true); setCode(''); setWait(Math.max(0, Number(resendInSeconds) || 0))
      setMessage('We sent a 6-digit code to your WhatsApp.')
      requestAnimationFrame(() => box.current?.querySelector('input')?.focus())
    } catch (err) { setMessage(err instanceof Error ? err.message : 'We could not send the code.') }
    finally { setBusy(false) }
  }

  async function check() {
    if (busy || code.length !== 6) return
    setBusy(true); setMessage('')
    try { await calls.check(full, code); passed.current = true; onVerified() }
    catch (err) { setMessage(err instanceof Error ? err.message : 'The code could not be checked.') }
    finally { setBusy(false) }
  }

  // The "tick the security check" line keeps its room once the tick is made, so nothing below moves at that moment.
  const waiting = !asking && indianMobileOk(phone) ? waitText : ''
  return <div className="ks-wa-verify" ref={box}>
    {!verified && !sent && <button type="button" className="button button-primary" disabled={busy || asking || !canStart || !indianMobileOk(phone)} aria-busy={busy || asking} onClick={() => void send()}>Send code on WhatsApp</button>}
    {!verified && sent && <>
      <Field label="WhatsApp code" hint="The 6 digits we sent you on WhatsApp">
        <input name="whatsapp-code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} pattern="[0-9]{6}" value={code}
          onChange={event => setCode(digitsOnly(event.target.value, 6))}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void check() } }} />
      </Field>
      <div className="ks-wa-verify-actions">
        <button type="button" className="button button-primary" disabled={busy || code.length !== 6} onClick={() => void check()}>Verify</button>
        <button type="button" className="button button-outline" disabled={busy || !canStart || wait > 0} onClick={() => void send()}>{wait > 0 ? `Resend code in ${wait}s` : 'Resend code'}</button>
      </div>
    </>}
    {security && !verified && !asking && indianMobileOk(phone) && <div className="ks-wa-security">{security}</div>}
    <p ref={line} tabIndex={verified ? -1 : undefined} aria-live="polite" className={verified ? 'ks-wa-verified' : canStart && !message && waiting ? 'ks-field-hint ks-wa-held' : 'ks-field-hint'}>{verified ? '✓ WhatsApp number verified' : message || waiting}</p>
  </div>
}
