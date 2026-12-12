import { gsap } from 'gsap'
import { ScrollTrigger } from 'gsap/ScrollTrigger'
import { frameTime } from './frameTime'

gsap.registerPlugin(ScrollTrigger)

export type StoryParts = {
  track: HTMLElement
  chapters: HTMLElement
  bar: HTMLElement
  /** The footage in story order: one video a chapter, two for chapter 2. Stills (posters) in place of videos under Save-Data. */
  videos: (HTMLVideoElement | HTMLImageElement)[]
}

// Where each chapter starts on the timeline, in steps of about 0.9 screen of scrolling (see .ks-kitchen__track).
// Chapter 2 shows two videos, so it gets almost twice the scroll.
const STARTS = [0, 1, 2.8, 3.8, 4.8, 5.8, 6.8]
const END = STARTS[STARTS.length - 1]
const FADE = 0.12
// When each video starts to fade in: just before its chapter, and halfway through chapter 2 for that chapter's second video.
const CUTS = [0, STARTS[1] - 0.18, STARTS[1] + 0.8, STARTS[2] - 0.18, STARTS[3] - 0.18, STARTS[4] - 0.18, STARTS[5] - 0.18]

/**
 * One scrubbed timeline: scrolling moves the words, the footage and the progress line, both ways.
 * Returns a function that undoes it.
 */
export function playStory({ track, chapters, bar, videos }: StoryParts) {
  // Each video runs from its first to its last frame while it shows, fades included.
  // `asked` is the last frame time sent to each video, so a scroll step that stays on the same frame does not seek again.
  const footage = videos.map((video, i) => ({ video, from: CUTS[i], to: i < videos.length - 1 ? CUTS[i + 1] + FADE : END, asked: -1 }))
    .filter((part): part is typeof part & { video: HTMLVideoElement } => part.video instanceof HTMLVideoElement)
  const clock = { now: 0 }
  // One seek at a time per video: a slow phone skips frames instead of falling behind the scroll.
  const follow = () => {
    for (const part of footage) {
      const { video, from, to } = part
      if (!video.duration || video.seeking) continue
      const time = frameTime((clock.now - from) / (to - from), video.duration)
      if (time !== part.asked) video.currentTime = part.asked = time
    }
  }
  // Loads a video, and plays it for a moment: iOS draws a video's frames only once it has played.
  const wake = (part: (typeof footage)[number]) => {
    part.video.preload = 'auto'
    part.video.play().then(() => {
      part.video.pause()
      part.asked = -1
      follow()
    }, () => {})
  }
  const context = gsap.context(() => {
    const timeline = gsap.timeline({
      defaults: { ease: 'none' },
      // A short catch-up keeps the words and footage close to the scroll position without lagging behind it.
      scrollTrigger: { trigger: track, start: 'top top', end: 'bottom bottom', scrub: 0.3, invalidateOnRefresh: true },
      onUpdate: () => {
        // Each video loads as the story nears it, so a visitor who stops early never downloads the rest.
        for (const part of footage) if (part.video.preload === 'none' && clock.now > part.from - 0.6) wake(part)
        follow()
      },
    })
    // The nav drops its blur only while the footage plays pinned under it (Navbar.css).
    ScrollTrigger.create({ trigger: track, start: 'top bottom', end: 'bottom bottom', toggleClass: { targets: document.documentElement, className: 'ks-story-playing' } })
    timeline.to(clock, { now: END, duration: END }, 0)
    timeline.fromTo(bar, { scaleX: 0 }, { scaleX: 1, duration: END }, 0)
    const items = Array.from(chapters.children)
    items.forEach((item, i) => {
      if (i > 0) {
        timeline.fromTo(item, { opacity: 0, y: 24 }, { opacity: 1, y: 0, duration: 0.08, ease: 'power2.out' }, STARTS[i] - 0.04)
      }
      if (i < items.length - 1) timeline.to(item, { opacity: 0, y: -24, duration: 0.08, ease: 'power2.in' }, STARTS[i + 1] - 0.12)
    })
    // Each video crossfades into the next.
    videos.forEach((video, i) => {
      if (i === 0) return
      timeline.to(videos[i - 1], { opacity: 0, duration: FADE, ease: 'power1.inOut' }, CUTS[i])
      timeline.to(video, { opacity: 1, duration: FADE, ease: 'power1.inOut' }, CUTS[i])
    })
  }, track)
  for (const { video } of footage) { video.addEventListener('loadedmetadata', follow); video.addEventListener('seeked', follow) }
  if (footage[0]) wake(footage[0])
  return () => {
    context.revert()
    document.documentElement.classList.remove('ks-story-playing')
    for (const { video } of footage) { video.removeEventListener('loadedmetadata', follow); video.removeEventListener('seeked', follow) }
  }
}
