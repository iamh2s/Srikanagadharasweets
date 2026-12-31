// The two messages for a code's person: "your code is ready" and "we sent you money". The colour version has the shop's
// mail design (shared/mailDesign.ts); the plain one is its twin.
import { EARN_NOTE } from '../../shared/codeGift'
import { formatOfferPrice as rupees } from './specialOfferClient'
import { storeEmail } from './storeContact'
import { button, card, esc, first, LINE, page, plain, share, SMALL, steps, words } from '../../shared/mailDesign'

export type Mail = { to: string; subject: string; text: string; html: string }
type Person = { name: string; email: string; origin: string }
/** The one page a code's person signs in on; the same address for everyone. */
export const myCodeLink = (origin: string) => origin + '/my-code'

const SIGN_IN = 'Or open this page and sign in with this Gmail:'
const sentOn = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' })

/** The message about a new code or a new address. */
export function codeMail({ name, email, origin, code, percentOff, percent }: Person & { code: string; percentOff: number; percent: number }): Mail {
  const link = myCodeLink(origin)
  return {
    to: email,
    subject: `${first(name)}, your own code ${code} is ready`,
    text: plain(name, [`you have your own code at Sri Kanagadhara Sweets: ${code}.`,
      'Please open this page and sign in with this Gmail. That is all: after that we can send you your money.', link, EARN_NOTE]),
    html: page('Your code<br>is ready', name, words('this is your own code. Share it with your friends. They pay less, and you earn.')
      + card('YOUR CODE', code, share(percentOff + '% off', 'for your friends', ';border-right:1px solid ' + LINE) + share(percent + '%', 'for you, on every order'))
      + steps('Press the button.', 'Sign in with this Gmail.', 'Done. Now we can send you your money.')
      + button(esc(link), 'Open my page', SIGN_IN) + `<p style="margin:18px 0 0;text-align:center;${SMALL}">${EARN_NOTE}</p>`),
  }
}

/** After a payment was noted. */
export function moneyMail({ name, email, origin, code, amountPaise, paidAt }: Person & { code: string; amountPaise: number; paidAt: string }): Mail {
  const link = myCodeLink(origin)
  const amount = rupees(amountPaise)
  return {
    to: email,
    subject: `${first(name)}, we sent you ${amount}`,
    text: plain(name, [`we sent you ${amount} for your code ${code}.`,
      'Please look in your bank account. When the money is there, open this page, sign in with this Gmail and press "Yes, I got the money":', link]),
    html: page('Payment<br>sent', name, words(`your friends used your code <b>${esc(code)}</b>. Thank&nbsp;you!`)
      + card('WE SENT YOU', amount, `<td colspan="2" align="center" style="border-top:1px solid ${LINE};padding:12px 6px;${SMALL}">on ${sentOn.format(new Date(paidAt))}</td>`)
      + steps('Look in your bank account.', 'Press the button and sign in with this Gmail.', 'Press “Yes, I got the money”.')
      + button(esc(link), 'Open my page', SIGN_IN)),
  }
}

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
