import { useFrame } from '@react-three/fiber'
import { useMemo, useRef } from 'react'
import { Group, Mesh, MeshStandardMaterial } from 'three'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'
import { BOARD_TOP, BOARD_X, SHEET, lerp, span, type Story } from '../layout'
import { doughColor } from './materials'
import { PIN_RADIUS, doughGeometry, rollingPinGeometry } from './shapes'
import { woodTexture } from './textures'

const BALL = 0.42 // dough ball radius

/** Chapter 3: the dough lands on a wooden board and a rolling pin flattens it into an even sheet. */
export function DoughScene({ story }: { story: Story }) {
  const kit = useMemo(() => {
    const grain = woodTexture('#d3a56c', '#7a5230', 9)
    // Grain along the pin, so you can see it roll.
    grain.rotation = Math.PI / 2
    grain.center.set(0.5, 0.5)
    return {
      board: new RoundedBoxGeometry(2.5, 0.12, 1.8, 3, 0.03),
      boardWood: new MeshStandardMaterial({ map: woodTexture('#b07f4f', '#5c3a1e', 3), roughness: 0.62 }),
      dough: doughGeometry(BALL),
      doughSkin: new MeshStandardMaterial({ color: doughColor, roughness: 0.72, transparent: true }),
      pin: rollingPinGeometry(),
      pinWood: new MeshStandardMaterial({ map: grain, roughness: 0.5 }),
    }
  }, [])
  const board = useRef<Group>(null!), dough = useRef<Mesh>(null!), pin = useRef<Mesh>(null!)

  useFrame(() => {
    const t = story.t
    board.current.visible = t > 1.9 && t < 5.4
    if (!board.current.visible) return
    // The dough and the pin come down from above the picture, so neither appears in view.
    // Press once, then roll forward, back and to the middle. Each pass flattens the dough a little more.
    const press = span(t, 2.48, 2.58), forward = span(t, 2.58, 2.72), back = span(t, 2.72, 2.86), centre = span(t, 2.86, 2.95)
    const flat = 0.3 * press + 0.3 * forward + 0.28 * back + 0.12 * centre
    const half = lerp(BALL, SHEET.h, flat)
    dough.current.visible = t > 2.28 && t < 4
    dough.current.morphTargetInfluences![0] = flat
    dough.current.position.set(BOARD_X, BOARD_TOP + half + 2.8 * (1 - span(t, 2.28, 2.45)), 0)
    // The cut pieces take over from the sheet at the end of chapter 4.
    kit.doughSkin.opacity = 1 - span(t, 3.9, 3.98)
    // The pin comes down onto the dough, rolls without slipping, then lifts away.
    const z = 0.55 * forward - 1.1 * back + 0.55 * centre, away = span(t, 2.95, 3.06)
    pin.current.visible = t > 2.36 && t < 3.08
    pin.current.position.set(BOARD_X + 3 * away, BOARD_TOP + 2 * half + PIN_RADIUS + 2.2 * (1 - span(t, 2.36, 2.48)) + 1.2 * away, z)
    pin.current.rotation.x = z / PIN_RADIUS
  })

  return (
    <group ref={board}>
      <mesh geometry={kit.board} material={kit.boardWood} position={[BOARD_X, BOARD_TOP / 2, 0]} />
      {/* Built with args, so three.js sets up the morph target. */}
      <mesh ref={dough} args={[kit.dough, kit.doughSkin]} />
      <mesh ref={pin} geometry={kit.pin} material={kit.pinWood} />
    </group>
  )
}
