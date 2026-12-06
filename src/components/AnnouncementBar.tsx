import { useState } from 'react'
import { PackageCheck, Pause, Play, Sparkles } from 'lucide-react'

type AnnouncementBarProps = {
  messages: string[]
}

export function AnnouncementBar({ messages }: AnnouncementBarProps) {
  // WCAG 2.2.2: moving text needs a way to stop it. Hover and focus also pause it in CSS.
  const [paused, setPaused] = useState(false)
  return (
    <div className={paused ? 'announcement announcement--paused' : 'announcement'}>
      <div className="announcement-marquee" aria-hidden="true">
        <div className="announcement-track">
          {[0, 1].map((copy) => (
            <div className="announcement-group" key={copy}>
              <PackageCheck className="announcement-truck" size={18} />
              {messages.map((message, index) => (
                <span className="announcement-item" key={`${copy}-${index}`}>
                  {index > 0 && <Sparkles className="announcement-divider" size={14} />}
                  {index === 0 ? <strong>{message}</strong> : message}
                </span>
              ))}
            </div>
          ))}
        </div>
      </div>
      <p className="sr-only">{messages.join(' • ')}</p>
      <button
        type="button"
        className="announcement-toggle"
        aria-label={paused ? 'Play announcements' : 'Pause announcements'}
        onClick={() => setPaused(!paused)}
      >
        {paused ? <Play size={14} aria-hidden="true" /> : <Pause size={14} aria-hidden="true" />}
      </button>
    </div>
  )
}
