import { ContactShadows } from '@react-three/drei'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useMemo, useRef, useState } from 'react'
import { DirectionalLight, Group, PMREMGenerator, PointLight, Vector3 } from 'three'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import { BOARD_TOP, BOARD_X, BOX, span, type Story } from '../layout'
import { shot } from './Camera'

/** Soft studio light that follows the camera from table to table, with a rim light for the silver close-up. */
export function Lights({ story }: { story: Story }) {
  const gl = useThree(state => state.gl)
  const scene = useThree(state => state.scene)
  useEffect(() => {
    // A built-in studio room gives the steel and silver something to reflect, with no download.
    const pmrem = new PMREMGenerator(gl)
    const room = new RoomEnvironment()
    const environment = pmrem.fromScene(room, 0.04).texture
    scene.environment = environment
    room.dispose()
    pmrem.dispose()
    return () => {
      scene.environment = null
      environment.dispose()
    }
  }, [gl, scene])

  const key = useRef<DirectionalLight>(null!)
  const rim = useRef<DirectionalLight>(null!)
  const glow = useRef<PointLight>(null!)
  const [eye, focus] = useMemo(() => [new Vector3(), new Vector3()], [])
  useFrame(() => {
    const t = story.t
    shot(t, eye, focus)
    const closeUp = span(t, 4, 4.4) * (1 - span(t, 4.9, 5.2))
    key.current.position.set(focus.x - 2.6, 5, 3.6)
    key.current.target.position.copy(focus)
    key.current.target.updateMatrixWorld()
    key.current.intensity = 2.7 - 0.8 * closeUp
    rim.current.position.set(focus.x + 1.8, 2.4, -3.8)
    rim.current.target.position.copy(focus)
    rim.current.target.updateMatrixWorld()
    rim.current.intensity = 0.6 + 2.4 * closeUp
    glow.current.intensity = 3 * span(t, 5.55, 5.95)
    scene.environmentIntensity = 0.65 + 0.5 * closeUp
  })
  return (
    <>
      <hemisphereLight args={['#fff8ea', '#c8b088', 0.4]} />
      <directionalLight ref={key} color="#fff0d6" />
      <directionalLight ref={rim} color="#eef2ff" />
      <pointLight ref={glow} color="#ffd88a" distance={3.5} position={[BOX.x, 1.3, BOX.z + 0.5]} />
    </>
  )
}

/** Soft shadows on the floor under the camera's table, and on the board while the dough is worked. */
export function Shadows({ story, resolution }: { story: Story; resolution: number }) {
  const floor = useRef<Group>(null!)
  const [onBoard, setOnBoard] = useState(false)
  const [eye, focus] = useMemo(() => [new Vector3(), new Vector3()], [])
  useFrame(() => {
    shot(story.t, eye, focus)
    floor.current.position.x = focus.x
    const boardInView = story.t > 2.2 && story.t < 5.2
    if (boardInView !== onBoard) setOnBoard(boardInView)
  })
  return (
    <>
      <ContactShadows ref={floor} position={[0, 0.001, 0]} scale={[6, 4]} resolution={resolution} blur={2.2} far={1.6} opacity={0.7} color="#3d2a18" />
      {onBoard && <ContactShadows position={[BOARD_X, BOARD_TOP + 0.001, 0]} scale={[2.5, 1.8]} resolution={resolution} blur={1} far={0.6} opacity={0.7} color="#3d2a18" />}
    </>
  )
}
