/// <reference types="vite/client" />
// The two messages for a code's person: "your code is ready" and "we sent you money". The colour version is the approved
// design (tables and inline styles only: Gmail drops the rest); the plain one is its twin.
import { EARN_NOTE } from '../../shared/codeGift'
import { formatOfferPrice as rupees } from './specialOfferClient'
import { storeEmail, storePhoneText } from './storeContact'
// A real file each (never a data: address, Gmail needs one to fetch). The hash in the file's name keeps a sent message's
// address valid for as long as nobody changes the picture.
import codeGif from '../assets/mail/mail-code.gif?url&no-inline'
import moneyGif from '../assets/mail/mail-money.gif?url&no-inline'
import rowGif from '../assets/mail/mail-lights-row.gif?url&no-inline'
import sideGif from '../assets/mail/mail-lights-side.gif?url&no-inline'

const files = { 'mail-code.gif': codeGif, 'mail-money.gif': moneyGif, 'mail-lights-row.gif': rowGif, 'mail-lights-side.gif': sideGif }
export type MailPicture = keyof typeof files
type Pictures = (name: MailPicture) => string
// The test shop's gate also stops Google's picture fetcher: there the pictures come from one pushed commit of the code.
const TEST_SHOP = 'https://raw.githubusercontent.com/iamh2s/Srikanagadharasweets/b23be3f17aa993c60e78c50fbe12708ba30c7714/src/assets/mail/'
// A fixed file name and no query: the development server adds one of its own.
export const pictureAddress = (name: MailPicture, origin: string) =>
  origin.startsWith('https://srikanagadharasweets-staging') ? TEST_SHOP + name : origin + files[name].split('?')[0]

export type Mail = { to: string; subject: string; text: string; html: string }
type Person = { name: string; email: string; origin: string }
/** The one page a code's person signs in on; the same address for everyone. */
export const myCodeLink = (origin: string) => origin + '/my-code'

const SAFE = 'We never ask for an OTP, a PIN or a bank password.'
const GREEN = '#0b3d2e', WINE = '#7b1023', GOLD = '#d2a54a', CREAM = '#fff8ea', INK = '#3b2417', SERIF = "Georgia,'Times New Roman',serif", SANS = "Arial,Helvetica,sans-serif"
const esc = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
const img = (src: string, w: number, h: number, alt = '', more = '') => `<img src="${src}" width="${w}" height="${h}" alt="${alt}" style="display:block;border:0;${more}">`
// The ticket: a frame of moving lights around real text, so it also reads well with pictures switched off.
const ticket = (pictures: Pictures, top: string, big: string, below: string) => `<table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" style="margin:0 auto;border-collapse:collapse;background-color:${GREEN}" bgcolor="${GREEN}">
<tr><td colspan="3">${img(pictures('mail-lights-row.gif'), 336, 28)}</td></tr>
<tr><td width="28">${img(pictures('mail-lights-side.gif'), 28, 140)}</td><td width="280" height="140" align="center" valign="middle" bgcolor="#ffffff" style="background-color:#ffffff;font-family:${SANS};color:${INK}">
<div style="font-size:12px;letter-spacing:3px;color:${WINE};font-weight:bold">${top}</div><div style="font-size:${big.length > 12 ? 20 : big.length > 8 ? 28 : 40}px;line-height:54px;font-weight:bold;color:${WINE};letter-spacing:${big.length > 8 ? 0 : 2}px">${esc(big)}</div><div style="font-size:14px;line-height:20px">${below}</div></td>
<td width="28">${img(pictures('mail-lights-side.gif'), 28, 140)}</td></tr>
<tr><td colspan="3">${img(pictures('mail-lights-row.gif'), 336, 28)}</td></tr></table>`
const button = (link: string, words: string) => `<table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" style="margin:26px auto 8px"><tr><td align="center" bgcolor="${WINE}" style="background-color:${WINE};border-radius:30px;border-bottom:4px solid ${GOLD}"><a href="${link}" style="display:inline-block;padding:16px 34px;background-color:${WINE};border-radius:30px;font-family:${SANS};font-size:18px;font-weight:bold;color:#ffffff;text-decoration:none">${words}</a></td></tr></table>
<p style="margin:0 0 4px;text-align:center;font-family:${SANS};font-size:13px;line-height:20px;color:#6b5138">Or open this page and sign in with this Gmail:<br><a href="${link}" style="color:${WINE};white-space:nowrap">${link.replace('https://', '')}</a></p>`
const step = (n: number, colour: string, words: string) => `<tr><td width="32" height="32" align="center" bgcolor="${colour}" style="background-color:${colour};border-radius:16px;color:#ffffff;font-family:${SANS};font-size:16px;font-weight:bold">${n}</td><td style="padding:5px 0 5px 12px;font-family:${SANS};font-size:16px;line-height:22px;color:${INK}">${words}</td></tr>`
const page = (pictures: Pictures, picture: MailPicture, hello: string, body: string) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f3e6cf" style="background-color:#f3e6cf"><tr><td align="center" style="padding:16px 0">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" bgcolor="${CREAM}" style="width:100%;max-width:600px;background-color:${CREAM};border-collapse:collapse">
<tr><td bgcolor="${GREEN}" style="background-color:${GREEN}">${img(pictures(picture), 600, 240, 'Sri Kanagadhara Sweets', `width:100%;max-width:600px;height:auto;color:#ffd97a;font-family:${SERIF};font-size:26px;text-align:center`)}</td></tr>
<tr><td style="padding:26px 12px 24px"><h1 style="margin:0 0 18px;text-align:center;font-family:${SERIF};font-size:28px;line-height:36px;color:${WINE}">${hello}</h1>${body}</td></tr>
<tr><td align="center" bgcolor="${GREEN}" style="background-color:${GREEN};padding:18px 16px;border-top:4px solid ${GOLD};font-family:${SANS};font-size:13px;line-height:21px;color:#f6e7c4"><strong style="font-family:${SERIF};font-size:17px;color:#ffd97a">Sri Kanagadhara Sweets</strong><br>A unit of SHAKSHA GROUP LLP.<br>Questions? Reply to this message or call <span style="white-space:nowrap">${storePhoneText}</span>.<br><span style="font-size:12px">${SAFE}</span></td></tr></table></td></tr></table>`
const words = (line: string, more = '') => `<p style="margin:0 0 18px;text-align:center;font-family:${SANS};font-size:16px;line-height:25px;color:${INK};${more}">${line}</p>`

const first = (name: string) => name.trim().split(/\s+/)[0]
const plain = (name: string, paragraphs: string[]) => [`Hello ${first(name)},`, ...paragraphs, SAFE, `Thank you!\nSri Kanagadhara Sweets\n${storePhoneText}`].join('\n\n')
const sentOn = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' })
const steps = (...lines: string[]) => `<table role="presentation" align="center" cellpadding="0" cellspacing="10" border="0" style="margin:16px auto 0">${lines.map((line, i) => step(i + 1, ['#d9480f', '#b02a6b', '#0b7a4b'][i], line)).join('')}</table>`

/** The message about a new code or a new address. */
export function codeMail({ name, email, origin, code, percentOff, percent }: Person & { code: string; percentOff: number; percent: number }): Mail {
  const link = myCodeLink(origin), pictures: Pictures = picture => esc(pictureAddress(picture, origin))
  return {
    to: email,
    subject: `${first(name)}, your own code ${code} is ready`,
    text: plain(name, [`you have your own code at Sri Kanagadhara Sweets: ${code}.`,
      'Please open this page and sign in with this Gmail. That is all: after that we can send you your money.', link, EARN_NOTE]),
    html: page(pictures, 'mail-code.gif', `${esc(first(name))}, your own code is ready`, words('Share it with your friends. They pay less, and you earn.')
      + ticket(pictures, 'YOUR CODE', code, `<b style="color:#0b6b43">${percentOff}% off</b> for them &nbsp;·&nbsp; <b style="color:#b3560b">${percent}%</b> for you`)
      + steps('Press the button.', 'Sign in with this Gmail.', 'Done. Now we can send you your money.')
      + button(esc(link), 'Open my page') + words(EARN_NOTE, 'margin:16px 0 0;font-size:13px;line-height:20px;color:#6b5138')),
  }
}

/** After a payment was noted. */
export function moneyMail({ name, email, origin, code, amountPaise, paidAt }: Person & { code: string; amountPaise: number; paidAt: string }): Mail {
  const link = myCodeLink(origin), pictures: Pictures = picture => esc(pictureAddress(picture, origin))
  const amount = rupees(amountPaise)
  return {
    to: email,
    subject: `${first(name)}, we sent you ${amount}`,
    text: plain(name, [`we sent you ${amount} for your code ${code}.`,
      'Please look in your bank account. When the money is there, open this page, sign in with this Gmail and press "Yes, I got the money":', link]),
    html: page(pictures, 'mail-money.gif', `${esc(first(name))}, we sent you money`, words(`Your friends used your code <b>${esc(code)}</b>. Thank you!`)
      + ticket(pictures, 'WE SENT YOU', amount, sentOn.format(new Date(paidAt)))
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
