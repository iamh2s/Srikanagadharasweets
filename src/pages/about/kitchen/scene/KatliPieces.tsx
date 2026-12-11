import { useFrame } from '@react-three/fiber'
import { useMemo, useRef } from 'react'
import { InstancedMesh, Matrix4, MeshStandardMaterial, Quaternion, Vector3 } from 'three'
import { BOARD_TOP, BOARD_X, piecePositions, span, type Story } from '../layout'
import { doughColor } from './materials'
import { diamondGeometry } from './shapes'
import { seeded } from './textures'

const cells = piecePositions()
const up = new Vector3(0, 1, 0)
const one = new Vector3(1, 1, 1)

/** End of chapter 4: the cut diamonds take over from the rolled sheet and drift a little apart. */
export function KatliPieces({ story }: { story: Story }) {
  const kit = useMemo(() => ({
    piece: diamondGeometry(),
    top: new MeshStandardMaterial({ color: doughColor, roughness: 0.7 }),
    side: new MeshStandardMaterial({ color: doughColor, roughness: 0.72 }),
    yaws: cells.map((_, i) => (seeded(i + 21)() - 0.5) * 0.16),
  }), [])
  const mesh = useRef<InstancedMesh>(null!)
  const [matrix, turn, place] = useMemo(() => [new Matrix4(), new Quaternion(), new Vector3()], [])

  useFrame(() => {
    const t = story.t
    mesh.current.visible = t > 3.88
    if (!mesh.current.visible) return
    const spread = span(t, 3.98, 4.2)
    cells.forEach(([x, z], i) => {
      place.set(BOARD_X + x * (1 + 0.16 * spread), BOARD_TOP + 0.002, z * (1 + 0.16 * spread))
      mesh.current.setMatrixAt(i, matrix.compose(place, turn.setFromAxisAngle(up, kit.yaws[i] * spread), one))
    })
    mesh.current.instanceMatrix.needsUpdate = true
  })

  return <instancedMesh ref={mesh} args={[kit.piece, [kit.top, kit.side], cells.length]} frustumCulled={false} />
}
