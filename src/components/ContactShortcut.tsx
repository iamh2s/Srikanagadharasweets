import { useEffect, useState, type RefObject } from 'react'
import { Sparkles } from 'lucide-react'
import './ContactShortcut.css'

type ContactShortcutProps = {
  footerRef: RefObject<HTMLElement>
  onNavigate: (path: string) => void
}

export function ContactShortcut({ footerRef, onNavigate }: ContactShortcutProps) {
  const [isFooterVisible, setIsFooterVisible] = useState(false)

  useEffect(() => {
    const footer = footerRef.current
    if (!footer) return

    const observer = new IntersectionObserver(([entry]) => setIsFooterVisible(entry.isIntersecting))
    observer.observe(footer)
    return () => observer.disconnect()
  }, [footerRef])

  return (
    <a
      href="/contact"
      className={isFooterVisible ? 'whatsapp-float whatsapp-float--hidden' : 'whatsapp-float'}
      aria-label="Contact Kanagadhara Sweets"
      title="Need a hand?"
      aria-hidden={isFooterVisible}
      tabIndex={isFooterVisible ? -1 : 0}
      onClick={event => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
        event.preventDefault()
        onNavigate('contact')
      }}
    >
      <span className="liquid-metal-border" aria-hidden="true" />
      <span className="liquid-metal-inner" aria-hidden="true">
        <Sparkles size={30} strokeWidth={1.7} className="contact-sparkle-icon" />
      </span>
    </a>
  )
}
