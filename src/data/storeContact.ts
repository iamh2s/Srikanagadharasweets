/// <reference types="vite/client" />
import { internationalPhone, storeEmail } from '../../shared/storeLocation'
export { legalLine, phoneHoursText, storeAddress, storeEmail, storePhone } from '../../shared/storeLocation'

const configuredEmail = import.meta.env.VITE_STORE_CONTACT_EMAIL?.trim() ?? ''
export const storePhoneHref = `tel:${internationalPhone}`
// As written in an e-mail or on a page: +91 76039 45699.
export const storePhoneText = `${internationalPhone.slice(0, 3)} ${internationalPhone.slice(3, 8)} ${internationalPhone.slice(8)}`
export const prebookingPhone = '9677209077'
export const prebookingPhoneHref = 'tel:+919677209077'

export const storeContactEmail = /^[\w.+-]+@[a-z\d.-]+\.[a-z]{2,}$/i.test(configuredEmail)
  ? configuredEmail
  : storeEmail

export function storeEmailLink(subject: string, body = '') {
  return `mailto:${storeContactEmail}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`
}

export const contactLinks = [
  { label: 'Contact us', route: 'contact' },
  { label: 'Frequently asked questions', route: 'faq' },
  { label: 'Track an order', route: 'track-order' },
  { label: 'Shipping and delivery', route: 'shipping' },
  { label: 'Cancellation and refunds', route: 'returns' },
  { label: 'Privacy', route: 'privacy' },
  { label: 'Cookie policy', route: 'cookies' },
  { label: 'Terms of purchase', route: 'terms' },
  { label: 'Raise a concern', route: 'grievance' },
  { label: 'Bulk enquiries', route: 'bulk-enquiry' },
  { label: 'Festival preorders', route: 'festival-preorders' },
].map(item => ({ ...item, href: '/' + item.route }))
