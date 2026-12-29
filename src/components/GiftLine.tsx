import { useEffect, useState } from 'react'
import type { GiftStep } from '../../shared/codeGift'
import { giftLine, giftSteps } from '../data/giftCode'
import './GiftLine.css'

/** The steps of a code, asked after `wait` ms of no change, so a code being typed isn't asked letter by letter. */
export function useGiftSteps(code: string, wait = 0) {
  const [answer, setAnswer] = useState<{ code: string; steps: GiftStep[] | null } | null>(null)
  useEffect(() => {
    if (!code) return
    let live = true
    const timer = window.setTimeout(() => void giftSteps(code).then(steps => { if (live) setAnswer({ code, steps }) }), wait)
    return () => { live = false; window.clearTimeout(timer) }
  }, [code, wait])
  return answer?.code === code ? answer.steps : null
}

/** "Your gift: 5% off your first order. Add ₹200 more for 10%." Empty for any other code. */
export function GiftLine({ code, sweetsPaise, wait }: { code: string; sweetsPaise: number; wait?: number }) {
  const steps = useGiftSteps(code, wait)
  // Always on the page, so a screen reader hears the line when it appears or changes.
  return <p className="ks-gift-line" role="status">{steps ? giftLine(steps, sweetsPaise) : ''}</p>
}
