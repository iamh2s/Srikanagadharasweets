// The WhatsApp code check at checkout: send a 6-digit code to the number, then check it. India (+91) only.
export const VERIFY_LINE = 'Verify your WhatsApp number, or untick the box.'
export const INDIA_ONLY_TEXT = 'WhatsApp updates work only for Indian (+91) numbers.'

// The server puts retryAfterSeconds and attemptsLeft on the error itself.
type Details = { retryAfterSeconds?: number; attemptsLeft?: number }
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

// The plain sentence for a refusal code; undefined for a code this page does not know (the server's own message is shown then).
export function verifyErrorText(code: string | undefined, details: Details = {}): string | undefined {
  switch (code) {
    case 'INVALID_PHONE': return 'Check the phone number.'
    case 'TOO_MANY_CODES': return typeof details.retryAfterSeconds === 'number'
      ? `Too many codes. Try again in ${count(Math.max(1, Math.ceil(details.retryAfterSeconds / 60)), 'minute', 'minutes')}.` : 'Too many codes. Try again later.'
    case 'WHATSAPP_OFF': return 'WhatsApp messages are not available right now. Untick the box to continue.'
    case 'WHATSAPP_SEND_FAILED': return 'We could not send the code. Check that this number uses WhatsApp.'
    case 'WRONG_CODE': return typeof details.attemptsLeft === 'number' ? `Wrong code. ${count(details.attemptsLeft, 'try', 'tries')} left.` : 'Wrong code.'
    case 'CODE_EXPIRED': return 'The code expired. Send a new one.'
    case 'TOO_MANY_ATTEMPTS': return 'Too many wrong tries. Send a new code.'
    case 'WHATSAPP_NOT_VERIFIED': return VERIFY_LINE
    case 'WHATSAPP_INDIA_ONLY': return INDIA_ONLY_TEXT
  }
}

// A 10-digit Indian mobile number, as the checkout phone box keeps it.
export const indianMobileOk = (digits: string) => /^[6-9]\d{9}$/.test(digits)

async function post<T>(path: string, body: object, csrfToken: string): Promise<T> {
  const response = await fetch('/api/v1/whatsapp/verify/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SKS-Auth': '1', 'X-CSRF-Token': csrfToken }, body: JSON.stringify(body),
  })
  const payload = await response.json().catch(() => null)
  const error = payload?.error
  if (typeof window !== 'undefined' && (response.status === 401 || error?.code === 'CSRF_DENIED')) window.dispatchEvent(new Event('sks-refresh-checkout'))
  if (!response.ok) {
    throw Object.assign(new Error(verifyErrorText(error?.code, error) ?? (typeof error?.message === 'string' ? error.message : 'The code could not be checked. Please try again.')), { code: error?.code as string | undefined })
  }
  return payload?.data
}

export const startCode = (phone: string, csrfToken: string) => post<{ resendInSeconds: number }>('start', { phone }, csrfToken)
export const checkCode = (phone: string, code: string, csrfToken: string) => post<{ verified?: boolean }>('check', { phone, code }, csrfToken)
