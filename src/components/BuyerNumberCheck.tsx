import { storePhone, storePhoneHref } from '../data/storeContact'
import { checkCode, knownNumber, startCode } from '../data/whatsappVerify'
import { useInquiryCaptcha } from './InquiryCaptcha'
import { WhatsAppVerify } from './WhatsAppVerify'

export const CHECK_FIRST = 'Check your WhatsApp number with the code first.'

/** Checkout, while WhatsApp is on: only a buyer with a checked number can order (owner, 30 December). Everyone sees it, with no
 * tick. Once checked (now or before) only the ✓ line is left. problem: why the order did not go on, until a code is sent. */
export function BuyerNumberCheck({ phone, csrfToken, verified, onVerified, onSent, ask = true, problem = '' }: {
  phone: string; csrfToken: string; verified: boolean; onVerified: () => void; onSent?: () => void; ask?: boolean; problem?: string
}) {
  const captcha = useInquiryCaptcha(true)
  const api = {
    known: (full: string) => knownNumber(full, csrfToken),
    // A security token works once: it is renewed after every code, sent or not.
    start: async (full: string) => {
      try {
        const sent = await startCode(full, csrfToken, captcha.token)
        onSent?.()
        return sent
      } finally { captcha.reset() }
    },
    check: (full: string, code: string) => checkCode(full, code, csrfToken),
  }
  return <div className="cc-number-check" id="buyer-number-check" role="group" tabIndex={-1}
    {...(verified ? { 'aria-label': 'WhatsApp number' } : { 'aria-labelledby': 'buyer-number-title' })}>
    {!verified && <>
      <h3 id="buyer-number-title">Check your WhatsApp number</h3>
      <p>We send you a code on WhatsApp. You need it only once for this number.</p>
      {problem && <p role="alert" className="cc-number-problem">{problem}</p>}
    </>}
    <WhatsAppVerify phone={phone} verified={verified} onVerified={onVerified} ask={ask} api={api} canStart={captcha.ready} security={captcha.widget} />
    {!verified && <p>No WhatsApp? Call us to order: <a href={storePhoneHref}>{storePhone}</a></p>}
  </div>
}
