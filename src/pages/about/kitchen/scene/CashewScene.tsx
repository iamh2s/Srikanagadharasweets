import { useFrame } from '@react-three/fiber'
import { useLayoutEffect, useMemo, useRef } from 'react'
import { Color, Euler, Group, InstancedMesh, Matrix4, MeshStandardMaterial, Quaternion, Vector3 } from 'three'
import { MILK_TOP, STIR, clamp01, lerp, span, type Story } from '../layout'
import { brass } from './materials'
import { cashewGeometry } from './shapes'
import { seeded } from './textures'

const THROW = 0.42 // story time each cashew spends in the air

/** Chapter 2: cashews fly in from all sides, tumble, land in the milk, and are stirred in. */
export function CashewScene({ story, count }: { story: Story; count: number }) {
  const geometry = useMemo(cashewGeometry, [])
  const material = useMemo(() => new MeshStandardMaterial({ roughness: 0.55 }), [])
  const nuts = useMemo(() => {
    const rand = seeded(5), light = new Color('#e9cc96'), dark = new Color('#c8975a')
    return Array.from({ length: count }, (_, i) => {
      // From just outside the picture: the sides and the back, never from right in front of the camera.
      const from = (2 / 3 + rand() * (5 / 3)) * Math.PI, angle = rand() * Math.PI * 2, radius = 0.15 + rand() * 0.45
      return {
        start: new Vector3(Math.cos(from) * 4, 2.6 + rand() * 0.6, Math.sin(from) * 3.2),
        end: new Vector3(Math.cos(angle) * radius, MILK_TOP + 0.025, Math.sin(angle) * radius),
        angle, radius,
        delay: (i / count) * 0.3,
        spin: new Euler((rand() - 0.5) * 9, (rand() - 0.5) * 9, (rand() - 0.5) * 9),
        rest: new Euler(Math.PI / 2 + (rand() - 0.5) * 0.4, rand() * Math.PI * 2, 0),
        swirl: 0.8 + rand() * 0.5,
        color: new Color().lerpColors(light, dark, rand()),
      }
    })
  }, [count])
  const mesh = useRef<InstancedMesh>(null!), spatula = useRef<Group>(null!)
  useLayoutEffect(() => {
    nuts.forEach((nut, i) => mesh.current.setColorAt(i, nut.color))
    mesh.current.instanceColor!.needsUpdate = true
  }, [nuts])

  const [matrix, turn, pose, place, size] = useMemo(() => [new Matrix4(), new Quaternion(), new Euler(), new Vector3(), new Vector3()], [])
  useFrame(() => {
    const t = story.t
    mesh.current.visible = t > 0.95 && t < 2.25
    const stirIn = span(t, STIR[0] - 0.12, STIR[0]) * (1 - span(t, STIR[1], STIR[1] + 0.1))
    spatula.current.visible = stirIn > 0
    if (!mesh.current.visible) return
    const stir = span(t, ...STIR), melt = span(t, STIR[0] + 0.2, STIR[1] + 0.03)
    nuts.forEach((nut, i) => {
      const k = clamp01((t - 1 - nut.delay) / THROW), ease = span(t, 1 + nut.delay, 1 + nut.delay + THROW)
      // An arc that falls faster at the end, like a real throw.
      place.lerpVectors(nut.start, nut.end, ease)
      place.y = lerp(nut.start.y, nut.end.y, k * k) + Math.sin(Math.PI * k) * 0.35
      // Stirring carries each cashew round the kadai while it sinks and melts into the mix.
      if (stir > 0) {
        const angle = nut.angle + stir * Math.PI * 2.5 * nut.swirl, radius = nut.radius * (1 - 0.35 * stir)
        place.set(Math.cos(angle) * radius, MILK_TOP + 0.025 - 0.05 * stir, Math.sin(angle) * radius)
      }
      pose.set(nut.rest.x + nut.spin.x * (1 - ease), nut.rest.y + nut.spin.y * (1 - ease) + 3 * stir * nut.swirl, nut.rest.z + nut.spin.z * (1 - ease))
      // Each cashew shows only once it is thrown.
      mesh.current.setMatrixAt(i, matrix.compose(place, turn.setFromEuler(pose), size.setScalar(t > 1 + nut.delay ? 1 - melt : 0)))
    })
    mesh.current.instanceMatrix.needsUpdate = true
    // The spatula dips in from above the picture on the right, stirs in circles and leaves the same way.
    const round = stir * Math.PI * 5
    spatula.current.position.set(Math.cos(round) * 0.32 + 1.6 * (1 - stirIn), MILK_TOP + 0.02 + 3.4 * (1 - stirIn), Math.sin(round) * 0.32)
    spatula.current.rotation.set(0, -round, -0.6)
  })

  return (
    <>
      <instancedMesh ref={mesh} args={[geometry, material, count]} frustumCulled={false} />
      <group ref={spatula}>
        <mesh material={brass} scale={[1, 0.16, 0.7]}>
          <sphereGeometry args={[0.12, 20, 12]} />
        </mesh>
        <mesh material={brass} position={[0, 0.46, 0]}>
          <cylinderGeometry args={[0.016, 0.02, 0.9, 10]} />
        </mesh>
      </group>
    </>
  )
}
