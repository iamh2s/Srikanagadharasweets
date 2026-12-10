import { PerformanceMonitor } from '@react-three/drei'
import { Canvas } from '@react-three/fiber'
import { useGSAP } from '@gsap/react'
import { gsap } from 'gsap'
import { ScrollTrigger } from 'gsap/ScrollTrigger'
import { useEffect, useMemo, useState, type RefObject } from 'react'
import { SCENES, type Story } from './layout'
import { CameraRig } from './scene/Camera'
import { CashewScene } from './scene/CashewScene'
import { CutScene } from './scene/CutScene'
import { DoughScene } from './scene/DoughScene'
import { GiftBox } from './scene/GiftBox'
import { KatliPieces } from './scene/KatliPieces'
import { Lights, Shadows } from './scene/Lighting'
import { MilkScene } from './scene/MilkScene'

gsap.registerPlugin(ScrollTrigger, useGSAP)

type Props = {
  track: RefObject<HTMLDivElement>
  chapters: RefObject<HTMLOListElement>
  bar: RefObject<HTMLSpanElement>
  onReady: () => void
}

// Phones and small machines get fewer pixels, cashews, steam puffs and shadow detail.
const isLight = () => matchMedia('(max-width: 767px)').matches || (navigator.hardwareConcurrency ?? 8) <= 4

/** The 3D kitchen, loaded on its own so three.js never slows the rest of the shop. */
export default function KitchenExperience({ track, chapters, bar, onReady }: Props) {
  const story = useMemo<Story>(() => ({ t: 0 }), [])
  const light = useMemo(isLight, [])
  const [dpr, setDpr] = useState<number | [number, number]>(light ? [1, 1.5] : [1, 2])
  const [onScreen, setOnScreen] = useState(false)

  // One scrubbed timeline: scrolling moves the story, the words and the progress line, both ways.
  useGSAP(() => {
    const headerSpace = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ks-header-space')) || 0
    const timeline = gsap.timeline({
      defaults: { ease: 'none' },
      scrollTrigger: { trigger: track.current, start: () => `top ${headerSpace()}px`, end: 'bottom bottom', scrub: 1, invalidateOnRefresh: true },
    })
    timeline.to(story, { t: SCENES, duration: SCENES }, 0)
    timeline.fromTo(bar.current, { scaleX: 0 }, { scaleX: 1, duration: SCENES }, 0)
    const items = Array.from(chapters.current!.children)
    items.forEach((item, i) => {
      if (i > 0) timeline.fromTo(item, { opacity: 0, y: 24 }, { opacity: 1, y: 0, duration: 0.14, ease: 'power2.out' }, i - 0.04)
      if (i < items.length - 1) timeline.to(item, { opacity: 0, y: -24, duration: 0.14, ease: 'power2.in' }, i + 0.82)
    })
  })

  // Draw only while the story is on screen.
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setOnScreen(entry.isIntersecting))
    observer.observe(track.current!)
    return () => observer.disconnect()
  }, [track])

  return (
    <Canvas
      frameloop={onScreen ? 'always' : 'never'}
      dpr={dpr}
      camera={{ fov: 35, near: 0.1, far: 40, position: [0.3, 2.9, 6.6] }}
      gl={{ antialias: true, alpha: true, powerPreference: 'high-performance' }}
      // Touches pass through to the page, so scrolling never sticks on the picture.
      style={{ pointerEvents: 'none' }}
      onCreated={({ gl }) => {
        gl.localClippingEnabled = true
        onReady()
      }}
    >
      <PerformanceMonitor onDecline={() => setDpr(1)} />
      <CameraRig story={story} />
      <Lights story={story} />
      <MilkScene story={story} steamCount={light ? 5 : 9} />
      <CashewScene story={story} count={light ? 22 : 40} />
      <DoughScene story={story} />
      <CutScene story={story} />
      <KatliPieces story={story} />
      <GiftBox story={story} />
      <Shadows story={story} resolution={light ? 256 : 512} />
    </Canvas>
  )
}
