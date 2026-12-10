import { useFrame } from '@react-three/fiber'
import { useMemo, useRef } from 'react'
import { DoubleSide, InstancedMesh, Matrix4, Mesh, MeshStandardMaterial, Quaternion, Vector3 } from 'three'
import { BOARD_TOP, BOARD_X, BOX, SHEET, lerp, piecePositions, span, type Story } from '../layout'
import { doughColor, silverColor } from './materials'
import { diamondGeometry, leafGeometry } from './shapes'
import { foilTexture, seeded } from './textures'

const cells = piecePositions()
// The eight pieces nearest the middle rise for the close-up and go into the box.
const chosen = cells.map(([x, z], i) => [Math.hypot(x, 1.4 * z), i] as const).sort((p, q) => p[0] - q[0]).slice(0, 8).map(([, i]) => i)
const slots = chosen.map((_, j) => [BOX.x + ((j % 4) - 1.5) * 0.34, BOX.z + (Math.floor(j / 4) - 0.5) * 0.4] as const)
const up = new Vector3(0, 1, 0)
const one = new Vector3(1, 1, 1)

/** Chapters 4 to 6: the cut diamonds drift apart, take silver leaf, float up close, then settle into the gift box. */
export function KatliPieces({ story }: { story: Story }) {
  const kit = useMemo(() => {
    const creases = foilTexture()
    const leafCreases = creases.clone()
    creases.repeat.set(4, 4)
    leafCreases.repeat.set(8, 6)
    return {
      piece: diamondGeometry(),
      top: new MeshStandardMaterial({ color: doughColor, roughness: 0.7, bumpMap: creases, bumpScale: 0 }),
      side: new MeshStandardMaterial({ color: doughColor, roughness: 0.72 }),
      leafShape: leafGeometry(),
      leaf: new MeshStandardMaterial({ color: silverColor, metalness: 0.9, roughness: 0.22, bumpMap: leafCreases, bumpScale: 2, side: DoubleSide, transparent: true }),
      turns: cells.map((_, i) => {
        const rand = seeded(i + 21)
        return { yaw: (rand() - 0.5) * 0.16, axis: new Vector3(rand() - 0.5, 0.6, rand() - 0.5).normalize() }
      }),
    }
  }, [])
  const mesh = useRef<InstancedMesh>(null!), leaf = useRef<Mesh>(null!)
  const [matrix, flat, spin, place, air, slot] = useMemo(() => [new Matrix4(), new Quaternion(), new Quaternion(), new Vector3(), new Vector3(), new Vector3()], [])

  useFrame(({ clock }) => {
    const t = story.t, time = clock.elapsedTime
    mesh.current.visible = t > 3.88
    leaf.current.visible = t > 4 && t < 4.38
    if (!mesh.current.visible) return
    // A sheet of silver leaf drifts down and sticks to the tops.
    const fall = span(t, 4.02, 4.26), silver = span(t, 4.24, 4.34)
    leaf.current.position.set(BOARD_X, lerp(BOARD_TOP + 2.6, BOARD_TOP + 2 * SHEET.h + 0.004, fall), 0)
    leaf.current.rotation.set(0.35 * (1 - fall), 0, 0.25 * (1 - fall))
    kit.leaf.opacity = 1 - span(t, 4.26, 4.37)
    kit.top.color.lerpColors(doughColor, silverColor, silver)
    kit.top.metalness = 0.85 * silver
    kit.top.roughness = lerp(0.7, 0.22, silver)
    kit.top.bumpScale = 2 * silver

    // The pieces left on the board go with it (DoughScene), once the camera is at the box.
    const cleared = t >= 5.4
    const spread = span(t, 3.98, 4.2), lift = span(t, 4.34, 4.54)
    cells.forEach(([x, z], i) => {
      const j = chosen.indexOf(i)
      if (j < 0 && cleared) return mesh.current.setMatrixAt(i, matrix.makeScale(0, 0, 0))
      // The cut pieces drift apart on the board.
      place.set(BOARD_X + x * (1 + 0.16 * spread), BOARD_TOP + 0.002, z * (1 + 0.16 * spread))
      flat.setFromAxisAngle(up, kit.turns[i].yaw * spread)
      if (j >= 0 && lift > 0) {
        // Up close they rise into the light and turn slowly.
        air.set(BOARD_X + 0.05 + 0.36 * Math.cos(0.785 * j + 0.4), 0.8 + 0.1 * Math.sin(2.1 * j), 0.2 + 0.26 * Math.sin(0.785 * j + 0.4))
        place.lerp(air, lift)
        place.y += 0.02 * Math.sin(1.3 * time + j) * lift
        flat.multiply(spin.setFromAxisAngle(kit.turns[i].axis, lift * (2.2 + 0.15 * j) + 0.3 * time * lift))
        // Then each one arcs into its place in the box and lands flat.
        const boxed = span(t, 5.18 + 0.05 * j, 5.5 + 0.05 * j)
        place.lerp(slot.set(slots[j][0], 0.035, slots[j][1]), boxed)
        place.y += 0.9 * Math.sin(Math.PI * boxed)
        flat.slerp(spin.identity(), boxed)
      }
      mesh.current.setMatrixAt(i, matrix.compose(place, flat, one))
    })
    mesh.current.instanceMatrix.needsUpdate = true
  })

  return (
    <>
      <instancedMesh ref={mesh} args={[kit.piece, [kit.top, kit.side], cells.length]} frustumCulled={false} />
      <mesh ref={leaf} geometry={kit.leafShape} material={kit.leaf} renderOrder={3} />
    </>
  )
}
