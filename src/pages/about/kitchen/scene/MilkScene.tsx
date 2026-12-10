import { useFrame } from '@react-three/fiber'
import { useMemo, useRef } from 'react'
import { CircleGeometry, Group, Mesh, MeshBasicMaterial, MeshStandardMaterial, RingGeometry, Sprite, SpriteMaterial } from 'three'
import { MILK_TOP, STIR, lerp, span, type Story } from '../layout'
import { NO_SHADOW_LAYER } from './Camera'
import { brass, doughColor, milk, milkColor, steel } from './materials'
import { jugGeometry, kadaiGeometry, kadaiRadiusAt, streamGeometry } from './shapes'
import { puffTexture } from './textures'

// The jug tips around its lip, which rests here while it pours.
const LIP = { x: 0.42, y: 1.4, z: 0.05 }

/** Chapter 1: a jug pours fresh milk into a brass kadai, and steam rises. The milk turns to dough while it is stirred. */
export function MilkScene({ story, steamCount }: { story: Story; steamCount: number }) {
  const kit = useMemo(() => ({
    kadai: kadaiGeometry(),
    jug: jugGeometry(),
    stream: streamGeometry(),
    ring: new RingGeometry(0.05, 0.075, 40).rotateX(-Math.PI / 2),
    disc: new CircleGeometry(1, 64).rotateX(-Math.PI / 2),
    content: new MeshStandardMaterial({ color: '#ffffff', roughness: 0.3, emissive: '#fff4e2', emissiveIntensity: 0.08 }),
    puff: puffTexture(),
  }), [])
  const group = useRef<Group>(null!), jug = useRef<Group>(null!), stream = useRef<Mesh>(null!), surface = useRef<Mesh>(null!)
  const rings = useRef<Mesh[]>([]), puffs = useRef<Sprite[]>([])

  useFrame(({ clock }) => {
    const t = story.t, time = clock.elapsedTime
    group.current.visible = t < 2.5
    if (t >= 2.5) return
    // The jug comes in from the right, tips, pours, tips back and leaves.
    const come = span(t, 0, 0.22), leave = span(t, 0.74, 0.95), tip = span(t, 0.2, 0.34) - span(t, 0.7, 0.82)
    jug.current.position.set(lerp(2.4, LIP.x, come) + 2.2 * leave, lerp(1, LIP.y, come) + 0.9 * leave, LIP.z)
    jug.current.rotation.z = 1.95 * tip
    jug.current.visible = t < 1
    // The milk rises while the stream runs; the stream's tail falls after the jug tips back.
    const level = lerp(0.1, MILK_TOP, span(t, 0.38, 0.74))
    const reach = span(t, 0.32, 0.4), tail = span(t, 0.7, 0.77), fall = LIP.y - level
    surface.current.visible = reach > 0
    surface.current.position.y = level
    surface.current.scale.setScalar(kadaiRadiusAt(level) * 0.995)
    stream.current.visible = reach > tail
    stream.current.position.set(LIP.x, LIP.y - tail * fall, LIP.z)
    stream.current.scale.set(1, Math.max(0.001, (reach - tail) * fall), 1)
    const pouring = reach * (1 - tail)
    rings.current.forEach((ring, i) => {
      const phase = (time * 1.4 + i / rings.current.length) % 1
      ring.visible = pouring > 0.01
      ring.position.set(LIP.x, level + 0.003, LIP.z)
      ring.scale.setScalar(1 + 3.5 * phase)
      ;(ring.material as MeshBasicMaterial).opacity = 0.55 * (1 - phase) * pouring
    })
    // Stirring in the cashews turns the milk into a thick, warm dough.
    const stirred = span(t, ...STIR)
    kit.content.color.lerpColors(milkColor, doughColor, stirred)
    kit.content.emissiveIntensity = 0.08 * (1 - stirred)
    kit.content.roughness = lerp(0.3, 0.75, stirred)
    // Steam drifts up once the milk is warm, and fades as the dough leaves.
    const steam = span(t, 0.55, 0.85) * (1 - span(t, 2, 2.3))
    puffs.current.forEach((puff, i) => {
      const phase = (time * 0.18 + i / puffs.current.length) % 1
      puff.position.set(Math.sin(i * 2.4) * 0.35 + Math.sin(time * 0.6 + i) * 0.08 * phase, MILK_TOP + 0.05 + 1.1 * phase, Math.cos(i * 2.4) * 0.3)
      puff.scale.setScalar(0.25 + 0.6 * phase)
      ;(puff.material as SpriteMaterial).opacity = 0.45 * steam * Math.sin(Math.PI * phase)
    })
  })

  return (
    <group ref={group}>
      <mesh geometry={kit.kadai} material={brass} />
      {[-1, 1].map(side => (
        <mesh key={side} position={[side * 1.03, 0.5, 0]} material={brass}>
          <torusGeometry args={[0.09, 0.018, 10, 28]} />
        </mesh>
      ))}
      <mesh ref={surface} geometry={kit.disc} material={kit.content} />
      <group ref={jug}>
        <mesh geometry={kit.jug} material={steel} position={[0.21, -0.74, 0]} />
      </group>
      <mesh ref={stream} geometry={kit.stream} material={milk} />
      {[0, 1].map(i => (
        <mesh key={i} ref={ring => { if (ring) rings.current[i] = ring }} geometry={kit.ring}>
          <meshBasicMaterial color="#ffffff" transparent depthWrite={false} />
        </mesh>
      ))}
      {Array.from({ length: steamCount }, (_, i) => (
        <sprite key={i} layers={NO_SHADOW_LAYER} ref={puff => { if (puff) puffs.current[i] = puff }}>
          <spriteMaterial map={kit.puff} transparent depthWrite={false} opacity={0} />
        </sprite>
      ))}
    </group>
  )
}
