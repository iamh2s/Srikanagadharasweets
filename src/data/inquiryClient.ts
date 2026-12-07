import { reportFieldError, validFormEmail } from './formValidation'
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

export async function sendInquiry(fields: { name: string; email: string; phone?: string; subject: string; message: string; location?: Partial<LocationValues> }, key: string, captchaToken?: string) {
  const response = await fetch('/api/v1/inquiries', {
    method: 'POST', headers: {
      'Content-Type': 'application/json', 'X-Inquiry-Request': '1', 'Idempotency-Key': key,
      ...(captchaToken ? { 'X-Captcha-Token': captchaToken } : {}),
    },
    body: JSON.stringify(fields),
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok || typeof payload?.data?.reference !== 'string') {
    throw new Error(payload?.error?.message ?? 'The enquiry could not be sent. Please try again.')
  }
  return payload.data.reference as string
}

