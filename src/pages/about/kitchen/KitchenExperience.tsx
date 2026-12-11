import { PerformanceMonitor } from '@react-three/drei'
import { Canvas } from '@react-three/fiber'
import { useMemo, useState } from 'react'
import type { Story } from './layout'
import { CameraRig } from './scene/Camera'
import { CutScene } from './scene/CutScene'
import { DoughScene } from './scene/DoughScene'
import { KatliPieces } from './scene/KatliPieces'
import { Lights, Shadows } from './scene/Lighting'

type Props = {
  /** Moved by the scroll timeline (storyTimeline.ts). */
  story: Story
  /** True around chapters 3 and 4, the only ones the 3D tells (storyTimeline.ts). */
  drawing: boolean
  onReady: () => void
}

// Phones and small machines get fewer pixels and less shadow detail.
const isLight = () => matchMedia('(max-width: 767px)').matches || (navigator.hardwareConcurrency ?? 8) <= 4

/** The 3D kitchen, loaded on its own so three.js never slows the rest of the shop. */
export default function KitchenExperience({ story, drawing, onReady }: Props) {
  const light = useMemo(isLight, [])
  const [dpr, setDpr] = useState<number | [number, number]>(light ? [1, 1.5] : [1, 2])

  return (
    <Canvas
      // Every frame only around chapters 3 and 4. Otherwise one frame at the start, hidden, so the shaders are
      // ready before the 3D fades in, and again only when the canvas changes size.
      frameloop={drawing ? 'always' : 'demand'}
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
      <Shadows story={story} resolution={light ? 256 : 512} />
    </Canvas>
  )
}
