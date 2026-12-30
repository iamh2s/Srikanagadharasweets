// The WhatsApp code check at checkout: send a 6-digit code to the number, then check it. India (+91) only.
export const VERIFY_LINE = 'Verify your WhatsApp number, or untick the box.'
export const INDIA_ONLY_TEXT = 'WhatsApp updates work only for Indian (+91) numbers.'

type Details = { retryAfterSeconds?: number; triesLeft?: number }
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
// A wait as a person would say it: minutes up to an hour and a half, then whole hours.
const waitText = (seconds: number) => {
  const minutes = Math.max(1, Math.ceil(seconds / 60))
  return minutes <= 90 ? count(minutes, 'minute', 'minutes') : `about ${Math.round(minutes / 60)} hours`
}

// The plain sentence for a refusal code; undefined for a code this page does not know (the server's own message is shown then).
export function verifyErrorText(code: string | undefined, details: Details = {}): string | undefined {
  switch (code) {
    case 'INVALID_PHONE': return 'Check the phone number.'
    case 'TOO_MANY_CODES': return typeof details.retryAfterSeconds === 'number'
      ? `Too many codes. Try again in ${waitText(details.retryAfterSeconds)}.` : 'Too many codes. Try again later.'
    case 'WHATSAPP_OFF': return 'WhatsApp messages are not available right now. Untick the box to continue.'
    case 'WHATSAPP_SEND_FAILED': return 'We could not send the code. Check that this number uses WhatsApp.'
    case 'WRONG_CODE': return typeof details.triesLeft === 'number' ? `Wrong code. ${count(details.triesLeft, 'try', 'tries')} left.` : 'Wrong code.'
    case 'CODE_EXPIRED': return 'The code expired. Send a new one.'
    case 'TOO_MANY_ATTEMPTS': return 'Too many wrong tries. Send a new code.'
    case 'WHATSAPP_NOT_VERIFIED': return VERIFY_LINE
    case 'WHATSAPP_INDIA_ONLY': return INDIA_ONLY_TEXT
  }
}

// A 10-digit Indian mobile number, as the checkout phone box keeps it.
export const indianMobileOk = (digits: string) => /^[6-9]\d{9}$/.test(digits)

// One request to a code endpoint; a refusal throws with its plain sentence (or the server's own words) and its code.
async function send<T>(url: string, headers: Record<string, string>, body: object): Promise<{ data: T; status: number; code?: string }> {
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
  const payload = await response.json().catch(() => null)
  const error = payload?.error
  if (!response.ok) {
    throw Object.assign(new Error(verifyErrorText(error?.code, error?.details) ?? (typeof error?.message === 'string' ? error.message : 'The code could not be checked. Please try again.')), { code: error?.code as string | undefined, status: response.status })
  }
  return { data: payload?.data, status: response.status }
}

// At checkout: a signed-in customer, so the admin-style headers and CSRF; a refused session asks the page for a fresh one.
async function post<T>(path: string, body: object, csrfToken: string, captchaToken = ''): Promise<T> {
  try { return (await send<T>('/api/v1/whatsapp/verify/' + path, { 'X-SKS-Auth': '1', 'X-CSRF-Token': csrfToken, ...(captchaToken ? { 'X-Captcha-Token': captchaToken } : {}) }, body)).data }
  catch (err) {
    const { code, status } = err as { code?: string; status?: number }
    // Switched off while the page was open: there is no box to untick here, and a fresh profile takes the check away.
    if (code === 'WHATSAPP_OFF') (err as Error).message = 'We can’t send codes right now. Please call us to order.'
    if (typeof window !== 'undefined' && (status === 401 || code === 'CSRF_DENIED' || code === 'WHATSAPP_OFF')) window.dispatchEvent(new Event('sks-refresh-checkout'))
    throw err
  }
}

// Has this customer or device checked this number before? Only a clear yes counts: any failure (429 too) shows the code button.
const yes = (call: Promise<{ verified?: boolean }>) => call.then(data => data?.verified === true, () => false)
export const knownNumber = (phone: string, csrfToken: string) => yes(post('known', { phone }, csrfToken))
export const knownEnquiryNumber = (phone: string) => yes(inquiry('known', { phone }))

// status "verified": the number was already known, and nothing was sent.
export const startCode = (phone: string, csrfToken: string, captchaToken = '') => post<{ resendInSeconds?: number; status?: string }>('start', { phone }, csrfToken, captchaToken)
export const checkCode = (phone: string, code: string, csrfToken: string) => post<{ verified?: boolean }>('check', { phone, code }, csrfToken)

// On the Contact and help forms: a visitor, so the inquiry header. A security token works once: sending a code uses one, checking uses none.
const inquiry = (path: string, body: object, captchaToken = '') =>
  send<any>('/api/v1/inquiries/whatsapp/' + path, { 'X-Inquiry-Request': '1', ...(captchaToken ? { 'X-Captcha-Token': captchaToken } : {}) }, body).then(result => result.data)
export const startEnquiryCode = (phone: string, captchaToken: string): Promise<{ status: string; verificationId?: string; resendInSeconds?: number }> => inquiry('start', { phone }, captchaToken)
export const checkEnquiryCode = (verificationId: string, phone: string, code: string): Promise<{ verified?: boolean }> => inquiry('check', { verificationId, phone, code })
