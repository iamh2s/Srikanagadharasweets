import { reportFieldError, validFormEmail } from './formValidation'
import { verifyErrorText } from './whatsappVerify'
import type { LocationValues } from '../components/LocationFields'

export const inquiryInboxEnabled = import.meta.env.VITE_INQUIRY_INBOX === '1' ||
  ['localhost', '127.0.0.1'].includes(window.location.hostname)

export function checkEnquiryContact(form: HTMLFormElement, name: string, email: string) {
  if (!name) {
    reportFieldError(form, 'name', 'Enter your name')
    return false
  }
  if (!validFormEmail(email)) {
    reportFieldError(form, 'email', 'Enter an email address like name@example.com')
    return false
  }
  return true
}

// The line shown after a request is sent; the extra sentences only when the server queued that message.
export const enquirySentText = (reference: string, whatsappQueued: boolean, emailQueued = false) =>
  `Thank you! We have received your request. Your request number is ${reference}.${whatsappQueued ? ' We have also sent this to you on WhatsApp.' : ''}${emailQueued ? ' We are also sending it to your email. Please look in Spam too.' : ''}`

export async function sendInquiry(fields: { type?: 'contact'; name: string; email?: string; phone?: string; subject?: string; message: string; location?: Partial<LocationValues>; whatsappOptIn?: boolean; whatsappVerification?: string }, key: string, captchaToken?: string) {
  const response = await fetch('/api/v1/inquiries', {
    method: 'POST', headers: {
      'Content-Type': 'application/json', 'X-Inquiry-Request': '1', 'Idempotency-Key': key,
      ...(captchaToken ? { 'X-Captcha-Token': captchaToken } : {}),
    },
    body: JSON.stringify(fields),
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok || typeof payload?.data?.reference !== 'string') {
    // A refused WhatsApp check or an out-of-India number gets the page's own sentence; any other refusal keeps the server's words.
    throw Object.assign(new Error(verifyErrorText(payload?.error?.code, payload?.error?.details) ?? payload?.error?.message ?? 'The enquiry could not be sent. Please try again.'), { code: payload?.error?.code as string | undefined })
  }
  return { reference: payload.data.reference as string, whatsappQueued: payload.data.whatsappQueued === true, emailQueued: payload.data.emailQueued === true }
}

