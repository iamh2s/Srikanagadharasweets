import { useFrame, useThree } from '@react-three/fiber'
import { useLayoutEffect, useMemo } from 'react'
import { CatmullRomCurve3, PerspectiveCamera, Vector3 } from 'three'
import { BOARD_X as B, BOX, keyParam, type Story } from '../layout'

type Point = [number, number, number]
const { x: X, z: Z } = BOX
// Each shot: story time, camera position, the point it looks at.
const shots: [number, Point, Point][] = [
  [0, [0.3, 2.9, 6.6], [0, 0.55, 0]],
  [0.85, [0.9, 2.2, 3.9], [0.15, 0.7, 0]],
  [1.45, [-0.6, 3.2, 3.9], [0, 0.4, 0]],
  [2.05, [0.2, 3.6, 3], [0, 0.3, 0]],
  [2.4, [B, 3.6, 3.4], [B, 0.15, 0]],
  [2.95, [B - 0.2, 3.1, 3], [B, 0.12, 0.05]],
  [3.5, [B + 0.4, 3.4, 2.6], [B, 0.12, 0]],
  [4.1, [B + 0.6, 1.5, 2], [B + 0.1, 0.3, 0.1]],
  // Close-up from just below the floating pieces, so they sit against the soft background; it holds while they turn.
  [4.54, [B + 0.3, 0.62, 1.45], [B + 0.05, 0.82, 0.2]],
  [4.74, [B + 0.12, 0.68, 1.32], [B + 0.05, 0.82, 0.2]],
  // At the box as its lid opens; the pieces then fly in from the left.
  [5.05, [X - 0.5, 2.3, 3.4], [X - 0.4, 0.3, Z]],
  [5.6, [X + 0.1, 2.6, 2.9], [X, 0.3, Z]],
  [6, [X, 3.4, 4.2], [X, 0.45, Z]],
]
const times = shots.map(shot => shot[0])
const path = new CatmullRomCurve3(shots.map(shot => new Vector3(...shot[1])), false, 'centripetal')
const aim = new CatmullRomCurve3(shots.map(shot => new Vector3(...shot[2])), false, 'centripetal')

/** Where the camera is and what it looks at, at story time t. */
export function shot(t: number, position: Vector3, target: Vector3) {
  const u = keyParam(times, t)
  path.getPoint(u, position)
  aim.getPoint(u, target)
}

/** Layer for things that should not cast contact shadows, such as steam. */
export const NO_SHADOW_LAYER = 1

export function CameraRig({ story }: { story: Story }) {
  const camera = useThree(state => state.camera) as PerspectiveCamera
  const size = useThree(state => state.size)
  // Tall screens pull the camera back so the scene still fits across.
  const reach = Math.min(2.2, Math.max(1, (0.85 * size.height) / size.width))
  useLayoutEffect(() => {
    camera.layers.enable(NO_SHADOW_LAYER)
    camera.fov = size.width < size.height ? 40 : 35
    // From 768 px the words sit on the left (see KitchenStory.css), so the scene moves right and a little down;
    // narrower screens keep the bottom free for them.
    if (size.width >= 768) camera.setViewOffset(size.width, size.height, -0.13 * size.width, -0.04 * size.height, size.width, size.height)
    else camera.setViewOffset(size.width, size.height, 0, 0.1 * size.height, size.width, size.height)
  }, [camera, size])
  const [position, target] = useMemo(() => [new Vector3(), new Vector3()], [])
  useFrame(() => {
    shot(story.t, position, target)
    camera.position.copy(position.sub(target).multiplyScalar(reach).add(target))
    camera.lookAt(target)
  })
  return null
}
