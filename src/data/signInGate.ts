// Small rules of the customer sign-in page, kept apart from the components so they can be tested on their own.

/** What GET /api/v1/auth/captcha answers: the public Turnstile key, or null when the server has no check configured (dev). */
export type CaptchaConfig = { siteKey: string | null }

/**
 * May a sign-in button work yet? It waits until the check's setting is known and, when a key is set, until the box is
 * ticked. With no key (local development) a customer signs in as before; the admin page never skips the check.
 */
export function signInAllowed({ admin, config, unavailable, ticked }: {
  admin: boolean; config: CaptchaConfig | null; unavailable: boolean; ticked: boolean
}) {
  if (unavailable || !config) return false
  return config.siteKey ? ticked : !admin
}

/** The Turnstile action each sign-in page asks for; the server checks it, so a customer token cannot open the admin page. */
export const signInCaptchaAction = (admin: boolean) => (admin ? 'login' : 'customer_login') as 'login' | 'customer_login'

export type EmailStep = 'signin' | 'create' | 'forgot' | 'check'

/** The panel's heading names the step the visitor is on. */
export const signInHeading = (step: EmailStep) => (step === 'create' ? 'Create an account' : step === 'forgot' ? 'Reset your password' : 'Sign in')

/** After a step change the button that was pressed is gone, so focus goes to the new heading; the check step focuses its own text. */
export const shouldFocusHeading = (from: EmailStep, to: EmailStep) => from !== to && to !== 'check'

/** The email and password form is a customer-page feature behind the build flag VITE_EMAIL_SIGN_IN=1. */
export const emailSignInOn = (admin: boolean, flag: string | undefined) => !admin && flag === '1'

const messages: Record<string, string> = {
  'invalid-credential': 'Email or password is wrong.',
  'wrong-password': 'Email or password is wrong.',
  'user-not-found': 'Email or password is wrong.',
  'email-already-in-use': 'This email already has an account. Sign in, use Continue with Google, or reset your password.',
  'weak-password': 'Choose a stronger password: at least 8 characters.',
  'too-many-requests': 'Too many tries. Wait a few minutes or reset your password.',
  'operation-not-allowed': 'Email sign-in is unavailable right now. Use Continue with Google.',
  'invalid-email': 'Enter a valid email address.',
  'user-disabled': 'This account can’t sign in. Please contact the shop.',
  'network-request-failed': 'Firebase could not be reached. Check your internet connection and try again.',
  'account-exists-with-different-credential': 'This email signs in with a password. Use the email form below.',
}

/** The text for a Firebase Auth error code (auth/...); null for a code not listed, so the page can use its own wording. */
export const emailSignInMessage = (code: string | undefined) => (code?.startsWith('auth/') ? messages[code.slice(5)] ?? null : null)

/** Where the verification link leads back to: this site's /account, with only the known next step and never the email. */
export function verifyReturnUrl(origin: string, next: string | null) {
  return origin + '/account' + (next === 'checkout' || next === 'orders' ? '?next=' + next : '')
}

export const RESEND_WAIT_MS = 60_000

/** Seconds left before another verification email may be asked for. */
export const resendWaitSeconds = (sentAt: number, now: number) => Math.max(0, Math.ceil((sentAt + RESEND_WAIT_MS - now) / 1000))
