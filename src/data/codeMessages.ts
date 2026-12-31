// The two messages for a code's person: "your code is ready" and "we sent you money". The colour version is the owner's
// choice of 31 Dec, "Green and gold": no emojis and nothing moves (tables and inline styles only: Gmail drops the rest);
// the plain one is its twin.
import { cloudinaryMedia } from '../../shared/cloudinaryMedia'
import { EARN_NOTE } from '../../shared/codeGift'
import { formatOfferPrice as rupees } from './specialOfferClient'
import { storeEmail, storePhoneText } from './storeContact'
// The one picture. Not from our own server: that lets browsers show its files on our own pages only, so Gmail's write
// window would stay empty there. A PNG, because some mail apps can't read WebP.
const LOGO = cloudinaryMedia('/brand/sri-kanagadhara-logo.webp').replace('/upload/', '/upload/f_png,q_auto,w_472/')

export type Mail = { to: string; subject: string; text: string; html: string }
type Person = { name: string; email: string; origin: string }
/** The one page a code's person signs in on; the same address for everyone. */
export const myCodeLink = (origin: string) => origin + '/my-code'

const SAFE = 'We never ask for an OTP, a PIN or a bank password.'
const DEEP = '#05260f', GREEN = '#08351f', GOLD = '#c9983a', LINE = '#ead7ab', PALE = '#f0d48a', CREAM = '#fffaf0', INK = '#3a2a1c', SOFT = '#6d5a45', WINE = '#6f1322'
// FIGURES: letters and digits of one height, so the 0 in a code never looks like an o (Georgia's does).
const SERIF = "Georgia,'Times New Roman',serif", FIGURES = "'Palatino Linotype','Book Antiqua',Palatino,'Times New Roman',serif", SANS = 'Arial,Helvetica,sans-serif'
const SMALL = `font-family:${SANS};font-size:13px;line-height:20px;color:${SOFT}`
const esc = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
const table = (more: string, rows: string) => `<table role="presentation" cellpadding="0" cellspacing="0" border="0" ${more}>${rows}</table>`
// A double gold line around real text, so it also reads well with pictures switched off.
const card = (top: string, big: string, below: string) => table(`align="center" width="430" bgcolor="#ffffff" style="width:100%;max-width:430px;margin:0 auto;background-color:#ffffff;border:1px solid ${GOLD}"`,
  `<tr><td style="padding:5px">${table(`width="100%" style="border:1px solid ${LINE}"`, `<tr><td colspan="2" align="center" style="padding:18px 8px 14px"><div style="${SMALL};font-size:12px;letter-spacing:3px">${top}</div>
<div style="font-family:${FIGURES};font-size:${big.length > 16 ? 16 : big.length > 12 ? 20 : big.length > 8 ? 28 : 42}px;line-height:54px;font-weight:bold;color:${GREEN};letter-spacing:${big.length > 8 ? 0 : 3}px">${esc(big)}</div></td></tr>
<tr>${below}</tr>`)}</td></tr>`)
const share = (big: string, small: string, more = '') => `<td width="50%" align="center" style="border-top:1px solid ${LINE};padding:12px 6px;${SMALL}${more}"><span style="font-family:${FIGURES};font-size:22px;line-height:26px;font-weight:bold;color:${WINE}">${esc(big)}</span><br>${small}</td>`
const button = (link: string, label: string) => table('align="center" style="margin:14px auto 12px"', `<tr><td align="center" bgcolor="${GREEN}" style="background-color:${GREEN};border:1px solid ${GOLD};border-radius:6px"><a href="${link}" style="display:inline-block;padding:15px 46px;font-family:${SANS};font-size:17px;line-height:22px;font-weight:bold;color:${PALE};text-decoration:none">${label}</a></td></tr>`)
  + `<p style="margin:0;text-align:center;${SMALL}">Or open this page and sign in with this Gmail:<br><a href="${link}" style="color:${GREEN};white-space:nowrap">${link.replace('https://', '')}</a></p>`
const step = (n: number, line: string) => `<tr><td width="32" valign="top" style="padding:0 0 12px"><div style="width:30px;height:30px;border:1px solid ${GOLD};border-radius:16px;text-align:center;font-family:${FIGURES};font-size:16px;line-height:30px;font-weight:bold;color:${GREEN}">${n}</div></td><td style="padding:4px 0 12px 14px;font-family:${SANS};font-size:16px;line-height:24px;color:${INK}">${line}</td></tr>`
const steps = (...lines: string[]) => table('align="center" style="margin:26px auto 0"', lines.map((line, i) => step(i + 1, line)).join(''))
const words = (line: string) => `<p style="max-width:350px;margin:0 auto 22px;text-align:center;font-family:${SANS};font-size:16px;line-height:25px;color:${INK}">${line}</p>`
// The title stands beside the logo on a phone too: 36px is the largest size that fits there.
const page = (title: string, name: string, body: string) => table(`align="center" width="600" bgcolor="${CREAM}" style="width:100%;max-width:600px;margin:0 auto;background-color:${CREAM}"`, `<tr><td bgcolor="${DEEP}" style="background-color:${DEEP};border-bottom:3px solid ${GOLD};padding:24px 0">${table('width="100%"', `<tr><td width="48%" align="center" style="padding:0 2%"><img src="${LOGO}" width="236" alt="Sri Kanagadhara Sweets" style="display:block;width:100%;max-width:236px;height:auto;border:0;font-family:${SERIF};font-size:20px;color:${PALE}"></td>
<td align="center" style="border-left:1px solid ${GOLD};padding:0 8px;font-family:${SERIF};font-size:36px;line-height:46px;font-style:italic;color:${PALE}">${title}</td></tr>`)}</td></tr>
<tr><td style="padding:30px 12px 30px"><h1 style="margin:0 0 10px;text-align:center;font-family:${SERIF};font-size:27px;line-height:35px;font-weight:normal;word-break:break-word;color:${GREEN}">Hello ${esc(first(name))},</h1>${body}</td></tr>
<tr><td align="center" bgcolor="${DEEP}" style="background-color:${DEEP};padding:22px 16px;font-family:${SANS};font-size:13px;line-height:21px;color:#d9cfae"><span style="font-family:${SERIF};font-size:18px;color:${PALE}">Sri Kanagadhara Sweets</span><br>A unit of SHAKSHA GROUP LLP.<br>Questions? Reply to this message or call <span style="white-space:nowrap">${storePhoneText}</span>.<br>${SAFE}</td></tr>`)

const first = (name: string) => name.trim().split(/\s+/)[0]
const plain = (name: string, paragraphs: string[]) => [`Hello ${first(name)},`, ...paragraphs, SAFE, `Thank you!\nSri Kanagadhara Sweets\n${storePhoneText}`].join('\n\n')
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
      + button(esc(link), 'Open my page') + `<p style="margin:18px 0 0;text-align:center;${SMALL}">${EARN_NOTE}</p>`),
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
      + button(esc(link), 'Open my page')),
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
