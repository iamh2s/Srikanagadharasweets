import type { Mail } from '../../shared/codeMail'
import { storeEmail } from './storeContact'
export { codeMail, moneyMail, myCodeLink, type Mail } from '../../shared/codeMail'

/** The plain message, written and ready: a phone opens its own mail app, a computer the shop's Gmail. An empty text
 *  leaves the body empty, for the colour message to be pasted into. */
export function composeLink({ to, subject, text }: Omit<Mail, 'html'>, phone: boolean) {
  // mailto: reads "+" as a plus sign, so it is not written like a web address's search.
  if (phone) return `mailto:${encodeURIComponent(to).replace('%40', '@')}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`
  return 'https://mail.google.com/mail/?' + new URLSearchParams({ authuser: storeEmail, view: 'cm', fs: '1', tf: 'cm', to, su: subject, ...(text ? { body: text } : {}) })
}

/** One click: the colour message is copied (first: the page must still have the focus), then Gmail opens with To and
 *  Subject. Without a clipboard the plain words go in the body. True: it is ready to paste. */
export async function copyAndOpen(mail: Mail, open: (url: string) => void): Promise<boolean> {
  let copied = false
  if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    const as = (type: string, value: string) => new Blob([value], { type })
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'text/html': as('text/html', mail.html), 'text/plain': as('text/plain', mail.text) })])
      copied = true
    } catch { /* not allowed: the plain message instead */ }
  }
  open(composeLink(copied ? { ...mail, text: '' } : mail, false))
  return copied
}
