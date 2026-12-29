import { useEffect, useState } from 'react'
import { giftLine, giftPercent } from '../data/giftCode'
import './GiftLine.css'

/** The percent of a code, asked after `wait` ms of no change, so a code being typed isn't asked letter by letter. */
export function useGiftPercent(code: string, wait = 0) {
  const [answer, setAnswer] = useState<{ code: string; percent: number | null } | null>(null)
  useEffect(() => {
    if (!code) return
    let live = true
    const timer = window.setTimeout(() => void giftPercent(code).then(percent => { if (live) setAnswer({ code, percent }) }), wait)
    return () => { live = false; window.clearTimeout(timer) }
  }, [code, wait])
  return answer?.code === code ? answer.percent : null
}

/** "Code RAVI10: 10% off your sweets." Empty for any other code. */
export function GiftLine({ code, wait }: { code: string; wait?: number }) {
  const percent = useGiftPercent(code, wait)
  // Always on the page, so a screen reader hears the line when it appears or changes.
  return <p className="ks-gift-line" role="status">{percent ? giftLine(code, percent) : ''}</p>
}
