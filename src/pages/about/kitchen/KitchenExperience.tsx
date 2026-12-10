import { PerformanceMonitor } from '@react-three/drei'
import { Canvas } from '@react-three/fiber'
import { useEffect, useMemo, useState, type RefObject } from 'react'
import type { Story } from './layout'
import { CameraRig } from './scene/Camera'
import { CutScene } from './scene/CutScene'
import { DoughScene } from './scene/DoughScene'
import { GiftBox } from './scene/GiftBox'
import { KatliPieces } from './scene/KatliPieces'
import { Lights, Shadows } from './scene/Lighting'

type Props = {
  /** Moved by the scroll timeline (storyTimeline.ts). */
  story: Story
  track: RefObject<HTMLDivElement>
  onReady: () => void
}

// Phones and small machines get fewer pixels and less shadow detail.
const isLight = () => matchMedia('(max-width: 767px)').matches || (navigator.hardwareConcurrency ?? 8) <= 4

/** The 3D kitchen, loaded on its own so three.js never slows the rest of the shop. */
export default function KitchenExperience({ story, track, onReady }: Props) {
  const light = useMemo(isLight, [])
  const [dpr, setDpr] = useState<number | [number, number]>(light ? [1, 1.5] : [1, 2])
  const [onScreen, setOnScreen] = useState(false)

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
      <DoughScene story={story} />
      <CutScene story={story} />
      <KatliPieces story={story} />
      <GiftBox story={story} />
      <Shadows story={story} resolution={light ? 256 : 512} />
    </Canvas>
  )
}
