// The look of every message to people, the owner's choice of 31 Dec 2026: "Green and gold", no emojis and nothing moves
// (tables and inline styles only: Gmail drops the rest). Each colour message has a plain twin.
import { cloudinaryMedia } from './cloudinaryMedia.js'
import { storePhoneText } from './storeLocation.js'
// The one picture. Not from our own server: that lets browsers show its files on our own pages only, so Gmail's write
// window would stay empty there. A PNG, because some mail apps can't read WebP.
const LOGO = cloudinaryMedia('/brand/sri-kanagadhara-logo.webp').replace('/upload/', '/upload/f_png,q_auto,w_472/')

// "payment": the shop does ask for the delivery code (customerEmail.ts).
export const SAFE = 'We never ask for a payment OTP, a PIN or a bank password.'
export const LINE = '#ead7ab'
const DEEP = '#05260f', GREEN = '#08351f', GOLD = '#c9983a', PALE = '#f0d48a', CREAM = '#fffaf0', INK = '#3a2a1c', SOFT = '#6d5a45', WINE = '#6f1322'
// FIGURES: letters and digits of one height, so the 0 in a code never looks like an o (Georgia's does).
const SERIF = "Georgia,'Times New Roman',serif", FIGURES = "'Palatino Linotype','Book Antiqua',Palatino,'Times New Roman',serif", SANS = 'Arial,Helvetica,sans-serif'
export const SMALL = `font-family:${SANS};font-size:13px;line-height:20px;color:${SOFT}`
export const esc = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
const table = (more: string, rows: string) => `<table role="presentation" cellpadding="0" cellspacing="0" border="0" ${more}>${rows}</table>`
// A double gold line around real text, so it also reads well with pictures switched off.
export const card = (top: string, big: string, below: string) => table(`align="center" width="430" bgcolor="#ffffff" style="width:100%;max-width:430px;margin:0 auto;background-color:#ffffff;border:1px solid ${GOLD}"`,
  `<tr><td style="padding:5px">${table(`width="100%" style="border:1px solid ${LINE}"`, `<tr><td colspan="2" align="center" style="padding:18px 8px 14px"><div style="${SMALL};font-size:12px;letter-spacing:3px">${top}</div>
<div style="font-family:${FIGURES};font-size:${big.length > 16 ? 16 : big.length > 12 ? 20 : big.length > 8 ? 28 : 42}px;line-height:54px;font-weight:bold;color:${GREEN};letter-spacing:${big.length > 8 ? 0 : 3}px">${esc(big)}</div></td></tr>
<tr>${below}</tr>`)}</td></tr>`)
export const share = (big: string, small: string, more = '') => `<td width="50%" align="center" style="border-top:1px solid ${LINE};padding:12px 6px;${SMALL}${more}"><span style="font-family:${FIGURES};font-size:22px;line-height:26px;font-weight:bold;color:${WINE}">${esc(big)}</span><br>${small}</td>`
/** Facts under the big line, one row each. Every value is escaped here. */
export const facts = (...rows: [string, string][]) => `<td colspan="2" style="border-top:1px solid ${LINE};padding:8px 12px">${table('width="100%"', rows.map(([label, value]) =>
  `<tr><td width="36%" valign="top" style="padding:6px 8px 6px 0;${SMALL}">${label}</td><td valign="top" style="padding:6px 0;font-family:${SANS};font-size:15px;line-height:21px;font-weight:bold;word-break:break-word;color:${INK}">${esc(value)}</td></tr>`).join(''))}</td>`
export const note = (line: string) => `<p style="max-width:400px;margin:18px auto 0;text-align:center;${SMALL}">${line}</p>`
// `or`: the line above the address written out under the button.
export const button = (link: string, label: string, or?: string) => table('align="center" style="margin:14px auto 12px"', `<tr><td align="center" bgcolor="${GREEN}" style="background-color:${GREEN};border:1px solid ${GOLD};border-radius:6px"><a href="${link}" style="display:inline-block;padding:15px 46px;font-family:${SANS};font-size:17px;line-height:22px;font-weight:bold;color:${PALE};text-decoration:none">${label}</a></td></tr>`)
  + (or ? `<p style="margin:0;text-align:center;${SMALL}">${or}<br><a href="${link}" style="color:${GREEN};white-space:nowrap">${link.replace('https://', '')}</a></p>` : '')
const step = (n: number, line: string) => `<tr><td width="32" valign="top" style="padding:0 0 12px"><div style="width:30px;height:30px;border:1px solid ${GOLD};border-radius:16px;text-align:center;font-family:${FIGURES};font-size:16px;line-height:30px;font-weight:bold;color:${GREEN}">${n}</div></td><td style="padding:4px 0 12px 14px;font-family:${SANS};font-size:16px;line-height:24px;color:${INK}">${line}</td></tr>`
export const steps = (...lines: string[]) => table('align="center" style="margin:26px auto 0"', lines.map((line, i) => step(i + 1, line)).join(''))
export const words = (line: string) => `<p style="max-width:350px;margin:0 auto 22px;text-align:center;font-family:${SANS};font-size:16px;line-height:25px;color:${INK}">${line}</p>`
// The title stands beside the logo on a phone too: 36px is the largest size that fits there.
export const page = (title: string, name: string, body: string) => table(`align="center" width="600" bgcolor="${CREAM}" style="width:100%;max-width:600px;margin:0 auto;background-color:${CREAM}"`, `<tr><td bgcolor="${DEEP}" style="background-color:${DEEP};border-bottom:3px solid ${GOLD};padding:24px 0">${table('width="100%"', `<tr><td width="48%" align="center" style="padding:0 2%"><img src="${LOGO}" width="236" alt="Sri Kanagadhara Sweets" style="display:block;width:100%;max-width:236px;height:auto;border:0;font-family:${SERIF};font-size:20px;color:${PALE}"></td>
<td align="center" style="border-left:1px solid ${GOLD};padding:0 8px;font-family:${SERIF};font-size:36px;line-height:46px;font-style:italic;color:${PALE}">${title}</td></tr>`)}</td></tr>
<tr><td style="padding:30px 12px 30px"><h1 style="margin:0 0 10px;text-align:center;font-family:${SERIF};font-size:27px;line-height:35px;font-weight:normal;word-break:break-word;color:${GREEN}">${esc(hello(name))}</h1>${body}</td></tr>
<tr><td align="center" bgcolor="${DEEP}" style="background-color:${DEEP};padding:22px 16px;font-family:${SANS};font-size:13px;line-height:21px;color:#d9cfae"><span style="font-family:${SERIF};font-size:18px;color:${PALE}">Sri Kanagadhara Sweets</span><br>A unit of SHAKSHA GROUP LLP.<br>Questions? Reply to this message or call <span style="white-space:nowrap">${storePhoneText}</span>.<br>${SAFE}</td></tr>`)

export const first = (name: string) => name.trim().split(/\s+/)[0]
const hello = (name: string) => first(name) ? `Hello ${first(name)},` : 'Hello,'
export const plain = (name: string, paragraphs: string[]) => [hello(name), ...paragraphs, SAFE, `Thank you!\nSri Kanagadhara Sweets\n${storePhoneText}`].join('\n\n')
