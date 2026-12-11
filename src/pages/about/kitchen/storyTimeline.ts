import { gsap } from 'gsap'
import { ScrollTrigger } from 'gsap/ScrollTrigger'
import { SCENES, keyParam, type Story } from './layout'

gsap.registerPlugin(ScrollTrigger)

export type StoryParts = {
  story: Story
  track: HTMLElement
  chapters: HTMLElement
  bar: HTMLElement
  /** Holds the 3D and the real footage; --right moves its fade to the words' side. */
  canvas: HTMLElement
  three: HTMLElement
  milk: HTMLVideoElement
  cashews: HTMLVideoElement
  stir: HTMLVideoElement
  katli: HTMLVideoElement
  box: HTMLElement
  /** Told when the 3D starts or stops drawing. */
  onThree: (drawing: boolean) => void
}

// Where each chapter starts on the timeline, in steps of about 0.9 screen of scrolling (see .ks-kitchen__track).
// Chapter 2 shows two videos, so it gets almost twice the scroll.
const STARTS = [0, 1, 2.8, 3.8, 4.8, 5.8, 6.8]
const END = STARTS[SCENES]

/**
 * One scrubbed timeline: scrolling moves the story, the words, the footage and the progress line, both ways.
 * It loads on its own, ahead of three.js, so the words and footage move while the 3D is still on its way. Returns a function that undoes it.
 */
export function playStory({ story, track, chapters, bar, canvas, three, milk, cashews, stir, katli, box, onThree }: StoryParts) {
  // Each video runs from its first to its last frame while the timeline moves from `from` to `to`.
  const footage = [{ video: milk, from: 0, to: 0.95 }, { video: cashews, from: 0.82, to: 1.95 }, { video: stir, from: 1.8, to: 2.75 }]
  const clock = { now: 0 }
  let right = '', katliShown = false, threeDrawing = false
  // One seek at a time per video: a slow phone skips frames instead of falling behind the scroll.
  const follow = () => {
    for (const { video, from, to } of footage) {
      if (!video.duration || video.seeking) continue
      const time = gsap.utils.clamp(0, 1, (clock.now - from) / (to - from)) * (video.duration - 0.05)
      if (Math.abs(video.currentTime - time) > 1 / 48) video.currentTime = time
    }
  }
  // Loads a video, and plays it for a moment: iOS draws a video's frames only once it has played.
  const wake = (video: HTMLVideoElement) => {
    video.preload = 'auto'
    video.play().then(() => {
      video.pause()
      follow()
    }, () => {})
  }

  const context = gsap.context(() => {
    const headerSpace = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ks-header-space')) || 0
    const timeline = gsap.timeline({
      defaults: { ease: 'none' },
      scrollTrigger: { trigger: track, start: () => `top ${headerSpace()}px`, end: 'bottom bottom', scrub: 1, invalidateOnRefresh: true },
      onUpdate: () => {
        // The 3D counts one unit a chapter, however long the chapter's scroll.
        story.t = SCENES * keyParam(STARTS, clock.now)
        const side = story.right.toFixed(3)
        if (side !== right) canvas.style.setProperty('--right', right = side)
        // The later videos load as the story nears them, so a visitor who stops early never downloads them.
        for (const { video, from } of footage) if (video.preload === 'none' && clock.now > from - 0.6) wake(video)
        follow()
        // The 3D draws only around chapters 3 and 4, from just before it fades in until it has faded out.
        const drawing = clock.now > STARTS[2] - 0.3 && clock.now < STARTS[4] + 0.1
        if (drawing !== threeDrawing) onThree(threeDrawing = drawing)
        // The Kaju Katli video plays only while it shows.
        const show = clock.now > STARTS[4] - 0.15 && clock.now < STARTS[5] + 0.1
        if (show === katliShown) return
        katliShown = show
        if (show) katli.play().catch(() => {})
        else katli.pause()
      },
    })
    timeline.to(clock, { now: END, duration: END }, 0)
    timeline.fromTo(bar, { scaleX: 0 }, { scaleX: 1, duration: END }, 0)
    const items = Array.from(chapters.children)
    items.forEach((item, i) => {
      if (i > 0) {
        timeline.fromTo(item, { opacity: 0, y: 24 }, { opacity: 1, y: 0, duration: 0.14, ease: 'power2.out' }, STARTS[i] - 0.04)
        // Odd chapters sit on the right (see KitchenStory.css).
        timeline.to(story, { right: i % 2 === 0 ? 1 : 0, duration: 0.3, ease: 'power1.inOut' }, STARTS[i] - 0.2)
      }
      if (i < items.length - 1) timeline.to(item, { opacity: 0, y: -24, duration: 0.14, ease: 'power2.in' }, STARTS[i + 1] - 0.18)
    })
    // Real footage tells chapters 1, 2, 5 and 6; the 3D kitchen the rolling and cutting between them.
    const cross = (from: Element, to: Element, at: number) => {
      timeline.to(from, { opacity: 0, duration: 0.2, ease: 'power1.inOut' }, at)
      timeline.to(to, { opacity: 1, duration: 0.2, ease: 'power1.inOut' }, at)
    }
    cross(milk, cashews, STARTS[1] - 0.18)
    cross(cashews, stir, STARTS[1] + 0.8)
    cross(stir, three, STARTS[2] - 0.18)
    cross(three, katli, STARTS[4] - 0.14)
    cross(katli, box, STARTS[5] - 0.14)
    timeline.fromTo(box, { scale: 1.12 }, { scale: 1, duration: END - STARTS[5] + 0.14 }, STARTS[5] - 0.14)
  }, track)

  for (const { video } of footage) {
    video.addEventListener('loadedmetadata', follow)
    video.addEventListener('seeked', follow)
  }
  wake(milk)

  return () => {
    context.revert()
    for (const { video } of footage) {
      video.removeEventListener('loadedmetadata', follow)
      video.removeEventListener('seeked', follow)
    }
    katli.pause()
  }
}
