import { useFrame } from '@react-three/fiber'
import { useMemo, useRef } from 'react'
import { Group, MeshStandardMaterial } from 'three'
import { BOX, span, type Story } from '../layout'
import { brandTexture } from './textures'

// Outside size and wall thickness. Low walls, like a real sweet box, so the camera sees the pieces inside.
const W = 1.5, H = 0.16, D = 1, T = 0.03

/** Chapter 6: a sage gift box with a gold ribbon opens to show the brand inside its lid, ready for the pieces. */
export function GiftBox({ story }: { story: Story }) {
  const kit = useMemo(() => ({
    card: new MeshStandardMaterial({ color: '#7f9b80', roughness: 0.58 }),
    liner: new MeshStandardMaterial({ color: '#f5ecd9', roughness: 0.8 }),
    gold: new MeshStandardMaterial({ color: '#d4a84f', metalness: 0.9, roughness: 0.32 }),
    brand: new MeshStandardMaterial({ map: brandTexture('#e4c071', '#e4c071'), transparent: true, metalness: 0.6, roughness: 0.35 }),
    inside: new MeshStandardMaterial({ map: brandTexture('#174a39', '#b8862f', '#f5ecd9'), roughness: 0.75 }),
  }), [])
  const box = useRef<Group>(null!), hinge = useRef<Group>(null!)
  useFrame(() => {
    // Shown while the camera is still at the board, so it never appears in view.
    box.current.visible = story.t > 4.62
    hinge.current.rotation.x = -1.95 * span(story.t, 5.04, 5.26)
  })
  // Each wall: x, z, width, depth.
  const walls = [
    [0, D / 2 - T / 2, W, T], [0, T / 2 - D / 2, W, T],
    [W / 2 - T / 2, 0, T, D - 2 * T], [T / 2 - W / 2, 0, T, D - 2 * T],
  ]
  return (
    <group ref={box} position={[BOX.x, 0, BOX.z]}>
      <mesh material={kit.card} position={[0, T / 2, 0]}>
        <boxGeometry args={[W, T, D]} />
      </mesh>
      <mesh material={kit.liner} position={[0, T + 0.001, 0]} rotation-x={-Math.PI / 2}>
        <planeGeometry args={[W - 2 * T, D - 2 * T]} />
      </mesh>
      {walls.map(([x, z, width, depth], i) => (
        <mesh key={i} material={kit.card} position={[x, H / 2, z]}>
          <boxGeometry args={[width, H, depth]} />
        </mesh>
      ))}
      {/* The lid turns on its back top edge. */}
      <group ref={hinge} position={[0, H, -D / 2]}>
        <group position={[0, 0, D / 2]}>
          <mesh material={kit.card} position={[0, 0.045, 0]}>
            <boxGeometry args={[W + 0.06, 0.09, D + 0.06]} />
          </mesh>
          <mesh material={kit.gold} position={[0.45, 0.046, 0]}>
            <boxGeometry args={[0.12, 0.094, D + 0.064]} />
          </mesh>
          {[-0.6, 0.6].map(tilt => (
            <mesh key={tilt} material={kit.gold} position={[0.45 + tilt * 0.1, 0.11, 0]} rotation={[Math.PI / 2, tilt, 0]} scale={[1, 1, 0.6]}>
              <torusGeometry args={[0.08, 0.016, 10, 28]} />
            </mesh>
          ))}
          <mesh material={kit.brand} position={[-0.22, 0.0915, 0.02]} rotation-x={-Math.PI / 2}>
            <planeGeometry args={[0.92, 0.46]} />
          </mesh>
          {/* The printed card under the lid faces the camera once the lid is open. */}
          <mesh material={kit.inside} position={[0, -0.002, 0]} rotation-x={Math.PI / 2}>
            <planeGeometry args={[W - 2 * T, D - 2 * T]} />
          </mesh>
        </group>
      </group>
    </group>
  )
}
