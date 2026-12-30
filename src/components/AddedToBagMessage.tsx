import { useEffect, useRef, useState } from 'react'
import { Check, CircleAlert, X } from 'lucide-react'
import type { Product, Weight } from '../pages/ModulePages'
import './AddedToBagMessage.css'

// docs/added-to-bag-message-spec.md. One dark message with a green tick after a successful add. It sits outside every
// dialog (the bag drawer is modal and would cover it), so adding no longer opens the bag.

/** refused: nothing was added, and the text says why. */
export type BagMessage = { id: number; text: string; refused?: boolean }

/** Same name and weight the bag line shows. An offer box (id < 0) is added with a placeholder weight, so it shows none. */
export const addedToBagText = (product: Pick<Product, 'id' | 'name'>, weight: Weight) =>
  product.id < 0 ? `${product.name} added to your bag` : `${product.name}, ${weight} added to your bag`

const SHOW_MS = 5000

type Edges = { left: number; top: number; right: number; bottom: number }
/** True when the two boxes share some area; edges that only touch do not count. */
export const rectsOverlap = (a: Edges, b: Edges) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

// The first pixel below the sticky nav and the logo that hangs under it; measured, because at the top of the page
// the announcement bar pushes the nav down.
function belowHeader() {
  const bar = document.querySelector('.ks-header')
  if (!bar) return null
  const logo = bar.querySelector('.ks-brand')?.getBoundingClientRect().bottom ?? 0
  return Math.max(0, Math.ceil(Math.max(bar.getBoundingClientRect().bottom, logo)) + 8)
}

function Box({ text, refused, onClose }: { text: string; refused?: boolean; onClose: () => void }) {
  const [over, setOver] = useState(false)
  const [inside, setInside] = useState(false)
  const [top, setTop] = useState<number | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const before = useRef<Element | null>(null)
  const close = useRef(onClose)
  close.current = onClose
  const held = over || inside

  // Hide after SHOW_MS; hovering or focusing the message holds it, and leaving starts the time again.
  useEffect(() => {
    if (held) return
    const timer = window.setTimeout(() => close.current(), SHOW_MS)
    return () => window.clearTimeout(timer)
  }, [held])

  useEffect(() => {
    let frame = 0
    const place = () => { frame = 0; setTop(belowHeader()) }
    const queue = () => { if (!frame) frame = requestAnimationFrame(place) }
    place()
    window.addEventListener('scroll', queue, { passive: true })
    window.addEventListener('resize', queue)
    return () => {
      window.removeEventListener('scroll', queue)
      window.removeEventListener('resize', queue)
      cancelAnimationFrame(frame)
    }
  }, [])

  // A control that takes focus under the message would be hidden by it (WCAG 2.4.11 Focus Not Obscured), so the message
  // steps aside and leaves focus where it is. The page scrolls smoothly, so a focused control can also slide under it
  // afterwards: scrolling is checked too. Escape, from anywhere, closes the message without moving focus.
  useEffect(() => {
    const stepAside = () => {
      const focused = document.activeElement
      const mine = box.current
      if (!mine || !focused || focused === document.body || mine.contains(focused)) return
      if (rectsOverlap(focused.getBoundingClientRect(), mine.getBoundingClientRect())) close.current()
    }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close.current() }
    document.addEventListener('focusin', stepAside)
    document.addEventListener('keydown', escape)
    window.addEventListener('scroll', stepAside, { passive: true })
    return () => {
      document.removeEventListener('focusin', stepAside)
      document.removeEventListener('keydown', escape)
      window.removeEventListener('scroll', stepAside)
    }
  }, [])

  // Closing from inside would drop focus to the page top, so give it back to what had it before the message did.
  function dismiss() {
    const back = before.current
    close.current()
    if (back instanceof HTMLElement && back.isConnected) back.focus()
  }

  return <div
    ref={box}
    className="atb-box"
    style={top === null ? undefined : { top }}
    onMouseEnter={() => setOver(true)}
    onMouseLeave={() => setOver(false)}
    onFocus={event => { if (!box.current?.contains(event.relatedTarget as Node | null)) before.current = event.relatedTarget as Element | null; setInside(true) }}
    onBlur={event => { if (!box.current?.contains(event.relatedTarget as Node | null)) setInside(false) }}
    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); dismiss() } }}
  >
    {refused ? <CircleAlert className="atb-tick" size={20} aria-hidden="true" /> : <Check className="atb-tick" size={20} aria-hidden="true" />}
    {/* Read from the status region, so this copy is hidden from screen readers. */}
    <span className="atb-text" aria-hidden="true">{text}</span>
    <button type="button" className="atb-close" aria-label="Close message" onClick={dismiss}><X size={20} aria-hidden="true" /></button>
  </div>
}

export function AddedToBagMessage({ message, onClose }: { message: BagMessage | null; onClose: () => void }) {
  // The status region is always mounted, so the first message is announced, and it holds only the text: the close button
  // sits in the visible box beside it, or it would be read with every add. The key on the text makes the same words
  // announced again; the key on the box restarts the time.
  return <div className="atb-region" data-nosnippet="">
    <p className="sr-only" role="status">{message && <span key={message.id}>{message.text}</span>}</p>
    {message && <Box key={message.id} text={message.text} refused={message.refused} onClose={onClose} />}
  </div>
}
