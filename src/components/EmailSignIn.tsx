import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  createUserWithEmailAndPassword, sendEmailVerification, sendPasswordResetEmail, signInWithEmailAndPassword,
  type Auth, type User,
} from '@firebase/auth'
import { Field, RequiredNote } from './Field'
import { emailSignInMessage, resendWaitSeconds, verifyReturnUrl, type EmailStep } from '../data/signInGate'
import './EmailSignIn.css'

type Step = EmailStep
type Problem = { message: string; field: 'email' | 'password' | null }

const SAME_ANSWER = 'If an account uses this email, we’ve sent a link to reset the password.'
const fallback = 'Email sign-in could not be completed. Please try again.'

// The customer's email and password sign-in, under "Continue with Google". FirebaseAccount owns the session, the busy state and
// the security check: every Firebase call runs through its authenticate(), and the session is only asked for once the email
// is verified (the server answers 401 for an unverified password user and the call would use up the security-check token).
// The email and password live in the form's own fields and in this page's memory only; nothing is stored or logged.
export default function EmailSignIn({ above, startAt = 'signin', onStep, busy, allowed, next, auth, establish, authenticate, holdIdentity, signOutNow }: {
  above?: ReactNode // "Continue with Google": shown on the sign-in and create steps only
  startAt?: Step
  onStep?: (step: Step) => void // the page names its heading after the step and moves focus to it
  busy: boolean
  allowed: boolean // the security check has passed (or this build has none)
  next: string | null
  auth: () => Auth
  establish: (user: User) => Promise<void>
  authenticate: (action: () => Promise<void>, onError?: (error: unknown) => boolean) => Promise<void>
  holdIdentity: (hold: boolean) => void // keep the Firebase identity in memory between steps instead of signing it out
  signOutNow: () => Promise<void>
}) {
  const [step, setStep] = useState<Step>(startAt)
  const [show, setShow] = useState(false)
  const [email, setEmail] = useState('')
  const [problem, setProblem] = useState<Problem | null>(null)
  const [note, setNote] = useState('')
  const [sentAt, setSentAt] = useState<number | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const form = useRef<HTMLFormElement>(null)
  const lead = useRef<HTMLParagraphElement>(null)
  const ids = { password: useId(), problem: useId() }
  const wait = sentAt === null ? 0 : resendWaitSeconds(sentAt, now)

  // Count the courtesy wait down once a second, only while it runs.
  useEffect(() => {
    if (!wait) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [wait > 0]) // eslint-disable-line react-hooks/exhaustive-deps

  // A message takes focus to its field (or, on the check step, to itself) so it is heard and the next key is in the right place.
  useEffect(() => {
    if (!problem) return
    const field = problem.field && form.current?.elements.namedItem(problem.field)
    if (field instanceof HTMLElement) field.focus()
    else lead.current?.focus()
  }, [problem])
  useEffect(() => { if (step === 'check') lead.current?.focus() }, [step])
  useEffect(() => { onStep?.(step) }, [step]) // eslint-disable-line react-hooks/exhaustive-deps

  const go = (to: Step) => { setStep(to); setProblem(null); setNote(''); setShow(false) }
  const read = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    return { email: String(data.get('email') ?? '').trim(), password: String(data.get('password') ?? '') }
  }
  // A Firebase code becomes the agreed text beside the field it is about; anything without a code (the server's own
  // answer, the security check) is left to the page's message.
  const fail = (error: unknown) => {
    const code = (error as { code?: string } | null)?.code
    if (!code) return false
    const field = ['auth/invalid-email', 'auth/email-already-in-use'].includes(code) || step === 'forgot' ? 'email' : step === 'check' ? null : 'password'
    setProblem({ message: emailSignInMessage(code) ?? fallback, field })
    return true
  }
  const link = () => ({ url: verifyReturnUrl(window.location.origin, next) })

  // Sends the verification email and shows the check step. A failed send still shows it: "Send the email again" retries.
  async function check(user: User, address: string) {
    holdIdentity(true)
    setEmail(address)
    setNow(Date.now())
    setSentAt(Date.now())
    setStep('check')
    try { await sendEmailVerification(user, link()) }
    catch (error) {
      const code = (error as { code?: string } | null)?.code
      setProblem({ message: emailSignInMessage(code) ?? 'We couldn’t send the email. Choose Send the email again.', field: null })
    }
  }

  function signIn(event: FormEvent<HTMLFormElement>) {
    const value = read(event)
    if (!allowed) return
    setProblem(null)
    void authenticate(async () => {
      const { user } = await signInWithEmailAndPassword(auth(), value.email, value.password)
      if (!user.emailVerified) return check(user, value.email)
      await establish(user)
    }, fail)
  }

  function create(event: FormEvent<HTMLFormElement>) {
    const value = read(event)
    if (!allowed) return
    setProblem(null)
    void authenticate(async () => {
      const { user } = await createUserWithEmailAndPassword(auth(), value.email, value.password)
      await check(user, value.email)
    }, fail)
  }

  function reset(event: FormEvent<HTMLFormElement>) {
    const value = read(event)
    setProblem(null)
    setNote('')
    void authenticate(async () => {
      try { await sendPasswordResetEmail(auth(), value.email, link()) }
      catch (error) {
        // Whether an address has an account is never told: these answers read the same as a sent link.
        if (!['auth/user-not-found', 'auth/invalid-email', 'auth/invalid-credential'].includes((error as { code?: string } | null)?.code ?? '')) throw error
      }
      setNote(SAME_ANSWER)
    }, fail)
  }

  function verified() {
    if (!allowed) return
    setProblem(null)
    setNote('')
    void authenticate(async () => {
      holdIdentity(true)
      const user = auth().currentUser
      if (!user) { go('signin'); setProblem({ message: 'Your sign-in expired. Please sign in again.', field: null }); return }
      await user.reload()
      if (!user.emailVerified) {
        setProblem({ message: 'This email isn’t verified yet. Open the link we sent, then choose I’ve verified my email again.', field: null })
        return
      }
      await user.getIdToken(true) // the new token carries the verified flag
      await establish(user)
      holdIdentity(false)
    }, fail)
  }

  function resend() {
    const user = auth().currentUser
    if (!user || wait) return
    setProblem(null)
    setNote('')
    void authenticate(async () => {
      holdIdentity(true)
      setSentAt(Date.now())
      setNow(Date.now())
      await sendEmailVerification(user, link())
      setNote('We sent the email again.')
    }, fail)
  }

  async function other() {
    holdIdentity(false)
    await signOutNow()
    setEmail('')
    go('signin')
  }

  const fields = (kind: 'signin' | 'create') => <>
    <Field label="Email">
      <input name="email" type="email" autoComplete="email" inputMode="email" autoCapitalize="none" spellCheck={false}
        maxLength={254} required aria-invalid={problem?.field === 'email' || undefined}
        aria-describedby={problem?.field === 'email' ? ids.problem : undefined} />
    </Field>
    <Field label="Password" hint={kind === 'create' ? 'At least 8 characters' : undefined}>
      <input id={ids.password} name="password" type={show ? 'text' : 'password'} maxLength={128} required
        autoComplete={kind === 'create' ? 'new-password' : 'current-password'} minLength={kind === 'create' ? 8 : undefined}
        aria-invalid={problem?.field === 'password' || undefined} aria-describedby={problem?.field === 'password' ? ids.problem : undefined} />
    </Field>
    <button type="button" className="ks-show-password" aria-controls={ids.password} aria-pressed={show} onClick={() => setShow(value => !value)}>Show password</button>
  </>

  const messages = <>
    {problem && <p id={ids.problem} role="alert" className="ks-field-error" tabIndex={-1} ref={problem.field ? undefined : lead}>{problem.message}</p>}
    <p role="status" className="ks-field-hint">{note}</p>
  </>
  const clear = () => { if (problem) setProblem(null) }

  if (step === 'check') return <div className="cc-stack ks-email-signin">
    <p ref={lead} tabIndex={-1}>We sent a link to <strong>{email}</strong>. Open it, then come back and choose I’ve verified my email.</p>
    {messages}
    <button type="button" className="button button-primary" disabled={busy || !allowed} aria-busy={busy} onClick={verified}>I’ve verified my email</button>
    <button type="button" className="button" disabled={busy || wait > 0} onClick={resend}>
      Send the email again{wait > 0 && <span> (wait {wait} s)</span>}
    </button>
    <button type="button" className="cc-link" disabled={busy} onClick={() => void other()}>Use a different email</button>
  </div>

  return <div className="cc-stack ks-email-signin">
    {/* "Send reset link" needs no security check, so the Google button and its "or" only confuse there. */}
    {step !== 'forgot' && <>{above}<p className="cc-account-divider"><span>or</span></p></>}
    <form ref={form} key={step} className="ks-form" onSubmit={step === 'create' ? create : step === 'forgot' ? reset : signIn} onInput={clear}>
      <RequiredNote />
      {step === 'forgot' ? <Field label="Email">
        <input name="email" type="email" autoComplete="email" inputMode="email" autoCapitalize="none" spellCheck={false}
          maxLength={254} required aria-invalid={problem?.field === 'email' || undefined}
          aria-describedby={problem?.field === 'email' ? ids.problem : undefined} />
      </Field> : fields(step)}
      {messages}
      <button type="submit" className="button button-primary" disabled={busy || (step !== 'forgot' && !allowed)} aria-busy={busy}>
        {step === 'create' ? 'Create account' : step === 'forgot' ? 'Send reset link' : 'Sign in'}
      </button>
    </form>
    {step === 'signin' ? <div className="cc-account-links">
      <button type="button" className="cc-link" disabled={busy} onClick={() => go('create')}>Create an account</button>
      <button type="button" className="cc-link" disabled={busy} onClick={() => go('forgot')}>Forgot password?</button>
    </div> : <button type="button" className="cc-link" disabled={busy} onClick={() => go('signin')}>Back to sign in</button>}
  </div>
}
