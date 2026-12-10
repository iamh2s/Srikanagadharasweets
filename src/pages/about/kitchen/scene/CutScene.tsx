import { useFrame } from '@react-three/fiber'
import { useMemo, useRef } from 'react'
import { Group, MeshBasicMaterial, Plane, PlaneGeometry, Vector3 } from 'three'
import { BOARD_TOP, BOARD_X, PIECE, SHEET, clamp01, lerp, span, type Story } from '../layout'
import { darkWood, steel } from './materials'
import { bladeGeometry } from './shapes'
import { cutLinesTexture } from './textures'

const { a, b } = PIECE
const diagonal = Math.hypot(a, b)
const spacing = (2 * a * b) / diagonal // distance between neighbouring knife lines
const across = (SHEET.w * b + SHEET.d * a) / diagonal // half the sheet, measured across the lines
const top = BOARD_TOP + 2 * SHEET.h
// Two passes: lines along (a, b), then along (a, −b). The knife sweeps across each set.
const passes = [{ along: 1 as const, from: 3.05, to: 3.42 }, { along: -1 as const, from: 3.5, to: 3.88 }]

/** Where the knife is during a pass at progress k, and the way its lines run. */
function knifeAt(pass: (typeof passes)[number], k: number, out: Vector3) {
  const offset = lerp(-across, across, k)
  // Down on each line, up between them.
  const lift = Math.abs(Math.sin((Math.PI * offset) / spacing - Math.PI / 2))
  out.set(BOARD_X + (offset * b) / diagonal, top - 0.012 + 0.16 * lift, (-pass.along * offset * a) / diagonal)
  return Math.atan2(-pass.along * b, a)
}

/** Chapter 4: a knife cuts the sheet along two sets of lines, leaving diamond shapes. */
export function CutScene({ story }: { story: Story }) {
  const kit = useMemo(() => {
    const planes = passes.map(() => new Plane())
    return {
      blade: bladeGeometry(),
      sheet: new PlaneGeometry(2 * SHEET.w, 2 * SHEET.d).rotateX(-Math.PI / 2),
      planes,
      lines: passes.map((pass, i) => new MeshBasicMaterial({ map: cutLinesTexture(pass.along), transparent: true, depthWrite: false, clippingPlanes: [planes[i]] })),
    }
  }, [])
  const group = useRef<Group>(null!), knife = useRef<Group>(null!)
  const [here, next, normal] = useMemo(() => [new Vector3(), new Vector3(), new Vector3()], [])

  useFrame(() => {
    const t = story.t
    group.current.visible = t > 2.96 && t < 3.98
    if (!group.current.visible) return
    // Lines show only where the knife has already passed.
    passes.forEach((pass, i) => {
      const reached = lerp(-across - 0.01, across + 0.05, clamp01((t - pass.from) / (pass.to - pass.from)))
      normal.set(-b / diagonal, 0, (pass.along * a) / diagonal)
      kit.planes[i].set(normal, (BOARD_X * b) / diagonal + reached)
      kit.lines[i].opacity = 1 - span(t, 3.9, 3.98)
    })
    // Between the passes the knife lifts and turns to the second direction.
    const turn = span(t, 3.42, 3.5)
    const yaw = knifeAt(passes[0], clamp01((t - passes[0].from) / (passes[0].to - passes[0].from)), here)
    const nextYaw = knifeAt(passes[1], clamp01((t - passes[1].from) / (passes[1].to - passes[1].from)), next)
    knife.current.position.lerpVectors(here, next, turn)
    // It comes down from above the picture and goes back up out of it.
    knife.current.position.y += 0.3 * Math.sin(Math.PI * turn) + 3.5 * (1 - span(t, 2.96, 3.06) + span(t, 3.88, 3.97))
    knife.current.rotation.y = lerp(yaw, nextYaw, turn)
  })

  return (
    <group ref={group}>
      {kit.lines.map((material, i) => (
        <mesh key={i} geometry={kit.sheet} material={material} position={[BOARD_X, top + 0.0015 + 0.0005 * i, 0]} renderOrder={1 + i} />
      ))}
      <group ref={knife}>
        <mesh geometry={kit.blade} material={steel} />
        <mesh material={darkWood} position={[-0.79, 0.13, 0]} rotation={[0, 0, Math.PI / 2]}>
          <capsuleGeometry args={[0.04, 0.34, 4, 12]} />
        </mesh>
      </group>
    </group>
  )
}
