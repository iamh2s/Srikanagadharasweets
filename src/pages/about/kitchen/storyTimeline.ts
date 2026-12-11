import { gsap } from 'gsap'
import { ScrollTrigger } from 'gsap/ScrollTrigger'

gsap.registerPlugin(ScrollTrigger)

export type StoryParts = {
  track: HTMLElement
  chapters: HTMLElement
  bar: HTMLElement
  /** Holds the footage; --right moves its fade to the words' side. */
  canvas: HTMLElement
  /** The footage in story order: one video a chapter, two for chapter 2. */
  videos: HTMLVideoElement[]
}

// Where each chapter starts on the timeline, in steps of about 0.9 screen of scrolling (see .ks-kitchen__track).
// Chapter 2 shows two videos, so it gets almost twice the scroll.
const STARTS = [0, 1, 2.8, 3.8, 4.8, 5.8, 6.8]
const END = STARTS[STARTS.length - 1]
const FADE = 0.2
// When each video starts to fade in: just before its chapter, and halfway through chapter 2 for that chapter's second video.
const CUTS = [0, STARTS[1] - 0.18, STARTS[1] + 0.8, STARTS[2] - 0.18, STARTS[3] - 0.18, STARTS[4] - 0.18, STARTS[5] - 0.18]

/**
 * One scrubbed timeline: scrolling moves the words, the footage and the progress line, both ways.
 * Returns a function that undoes it.
 */
export function playStory({ track, chapters, bar, canvas, videos }: StoryParts) {
  // Each video runs from its first to its last frame while it shows, fades included.
  // `asked` is the last time each video was sent to. The browser reports the nearest frame's time instead
  // (0.0417 for 0 when the first frame starts late), so comparing with that would seek again and again.
  const footage = videos.map((video, i) => ({ video, from: CUTS[i], to: i < videos.length - 1 ? CUTS[i + 1] + FADE : END, asked: -1 }))
  const clock = { now: 0 }, side = { right: 1 }
  let right = ''
  // One seek at a time per video: a slow phone skips frames instead of falling behind the scroll.
  const follow = () => {
    for (const part of footage) {
      const { video, from, to } = part
      if (!video.duration || video.seeking) continue
      const time = gsap.utils.clamp(0, 1, (clock.now - from) / (to - from)) * (video.duration - 0.05)
      if (Math.abs(part.asked - time) > 1 / 48) video.currentTime = part.asked = time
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
    const headerSpace = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ks-header-space')) || 0
    const timeline = gsap.timeline({
      defaults: { ease: 'none' },
      scrollTrigger: { trigger: track, start: () => `top ${headerSpace()}px`, end: 'bottom bottom', scrub: 1, invalidateOnRefresh: true },
      onUpdate: () => {
        const at = side.right.toFixed(3)
        if (at !== right) canvas.style.setProperty('--right', right = at)
        // Each video loads as the story nears it, so a visitor who stops early never downloads the rest.
        for (const part of footage) if (part.video.preload === 'none' && clock.now > part.from - 0.6) wake(part)
        follow()
      },
    })
    timeline.to(clock, { now: END, duration: END }, 0)
    timeline.fromTo(bar, { scaleX: 0 }, { scaleX: 1, duration: END }, 0)
    const items = Array.from(chapters.children)
    items.forEach((item, i) => {
      if (i > 0) {
        timeline.fromTo(item, { opacity: 0, y: 24 }, { opacity: 1, y: 0, duration: 0.14, ease: 'power2.out' }, STARTS[i] - 0.04)
        // Odd chapters sit on the right (see KitchenStory.css).
        timeline.to(side, { right: i % 2 === 0 ? 1 : 0, duration: 0.3, ease: 'power1.inOut' }, STARTS[i] - 0.2)
      }
      if (i < items.length - 1) timeline.to(item, { opacity: 0, y: -24, duration: 0.14, ease: 'power2.in' }, STARTS[i + 1] - 0.18)
    })
    // Each video crossfades into the next.
    videos.forEach((video, i) => {
      if (i === 0) return
      timeline.to(videos[i - 1], { opacity: 0, duration: FADE, ease: 'power1.inOut' }, CUTS[i])
      timeline.to(video, { opacity: 1, duration: FADE, ease: 'power1.inOut' }, CUTS[i])
    })
  }, track)
  for (const { video } of footage) { video.addEventListener('loadedmetadata', follow); video.addEventListener('seeked', follow) }
  wake(footage[0])
  return () => {
    context.revert()
    for (const { video } of footage) { video.removeEventListener('loadedmetadata', follow); video.removeEventListener('seeked', follow) }
  }
}
