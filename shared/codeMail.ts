// The two messages for a code's person: "your code is ready" and "we sent you money". The colour version has the shop's
// mail design (mailDesign.ts); the plain one is its twin. The admin page shows them, the server sends them: one builder for both.
import { EARN_NOTE } from './codeGift.js'
import { formatOfferPrice as rupees } from './offerPrice.js'
import { button, card, esc, first, LINE, page, plain, share, SMALL, steps, words } from './mailDesign.js'

export type Mail = { to: string; subject: string; text: string; html: string }
type Person = { name: string; email: string; origin: string }
/** The one page a code's person signs in on; the same address for everyone. */
export const myCodeLink = (origin: string) => origin + '/my-code'

const SIGN_IN = 'Or open this page and sign in with this Gmail:'
const sentOn = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' })

// One short line without control characters, whatever the name holds.
const subject = (name: string, words: string) => `${first(name)}, ${words}`.replace(/\p{Cc}/gu, '').slice(0, 150)

/** The message about a new code or a new address. */
export function codeMail({ name, email, origin, code, percentOff, percent }: Person & { code: string; percentOff: number; percent: number }): Mail {
  const link = myCodeLink(origin)
  return {
    to: email,
    subject: subject(name, `your own code ${code} is ready`),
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
    subject: subject(name, `we sent you ${amount}`),
    text: plain(name, [`we sent you ${amount} for your code ${code}.`,
      'Please look in your bank account. When the money is there, open this page, sign in with this Gmail and press "Yes, I got the money":', link]),
    html: page('Payment<br>sent', name, words(`your friends used your code <b>${esc(code)}</b>. Thank&nbsp;you!`)
      + card('WE SENT YOU', amount, `<td colspan="2" align="center" style="border-top:1px solid ${LINE};padding:12px 6px;${SMALL}">on ${sentOn.format(new Date(paidAt))}</td>`)
      + steps('Look in your bank account.', 'Press the button and sign in with this Gmail.', 'Press “Yes, I got the money”.')
      + button(esc(link), 'Open my page', SIGN_IN)),
  }
}
