import { BufferAttribute, CylinderGeometry, ExtrudeGeometry, LatheGeometry, PlaneGeometry, Shape, SphereGeometry, Vector2 } from 'three'
import { PIECE, SHEET } from '../layout'
import { seeded } from './textures'

// Stand-in models made in code. See ../README.md to swap in Blender models later.
const lathe = (profile: number[][], segments: number) => new LatheGeometry(profile.map(([r, y]) => new Vector2(r, y)), segments)

// Inside wall of the kadai, from the rim down to the middle: [radius, height].
const kadaiInside = [[0.93, 0.585], [0.905, 0.5], [0.84, 0.36], [0.72, 0.22], [0.54, 0.115], [0.3, 0.06], [0, 0.048]]

/** A brass kadai: outer wall, rolled rim, then the inner wall back down. */
export const kadaiGeometry = () => lathe([[0, 0], [0.3, 0.012], [0.55, 0.07], [0.74, 0.18], [0.87, 0.33], [0.94, 0.48], [0.97, 0.56], [0.985, 0.585], [0.97, 0.6], ...kadaiInside], 72)

/** Radius inside the kadai at height y, so the milk meets the wall. */
export function kadaiRadiusAt(y: number) {
  for (let i = kadaiInside.length - 1; i > 0; i--) {
    const [r0, y0] = kadaiInside[i], [r1, y1] = kadaiInside[i - 1]
    if (y <= y1) return Math.max(0, r0 + ((r1 - r0) * (y - y0)) / (y1 - y0))
  }
  return kadaiInside[0][0]
}

/** A steel milk jug, open at the lip (radius 0.21, height 0.74). */
export const jugGeometry = () => lathe([[0, 0], [0.2, 0], [0.26, 0.03], [0.3, 0.12], [0.31, 0.28], [0.29, 0.42], [0.22, 0.54], [0.16, 0.6], [0.15, 0.66], [0.18, 0.72], [0.21, 0.74]], 48)

/** The milk stream: a tapering tube hanging down one unit from y = 0. */
export function streamGeometry() {
  const geometry = new CylinderGeometry(0.034, 0.022, 1, 16, 8, true)
  geometry.translate(0, -0.5, 0)
  return geometry
}

/** A cashew: a squashed sphere bent into a kidney shape. */
export function cashewGeometry() {
  const geometry = new SphereGeometry(1, 18, 12)
  geometry.scale(0.5, 0.25, 0.22)
  const position = geometry.attributes.position, bend = 0.42
  for (let i = 0; i < position.count; i++) {
    const angle = position.getX(i) / bend, radius = bend + position.getY(i)
    position.setXY(i, Math.sin(angle) * radius, Math.cos(angle) * radius - bend)
  }
  geometry.computeVertexNormals()
  return geometry.scale(0.19, 0.19, 0.19)
}

/** A dough ball whose morph target 0 is the rolled sheet: a flat, soft-edged, rounded rectangle. */
export function doughGeometry(radius: number) {
  const geometry = new SphereGeometry(radius, 56, 40)
  const position = geometry.attributes.position
  const flat = new Float32Array(position.count * 3)
  const { w, d, h } = SHEET, cap = 1.15
  for (let i = 0; i < position.count; i++) {
    const phi = Math.acos(Math.min(1, Math.max(-1, position.getY(i) / radius)))
    const theta = Math.atan2(position.getZ(i), position.getX(i))
    let reach = 1, height = 0
    if (phi < cap) [reach, height] = [phi / cap, h]
    else if (phi > Math.PI - cap) [reach, height] = [(Math.PI - phi) / cap, -h]
    else {
      const u = ((phi - cap) / (Math.PI - 2 * cap)) * Math.PI
      ;[reach, height] = [1 + 0.03 * Math.sin(u), h * Math.cos(u)]
    }
    const c = Math.cos(theta), s = Math.sin(theta)
    flat.set([w * Math.sign(c) * Math.abs(c) ** 0.25 * reach, height, d * Math.sign(s) * Math.abs(s) ** 0.25 * reach], i * 3)
  }
  const sheet = geometry.clone()
  sheet.setAttribute('position', new BufferAttribute(flat, 3))
  sheet.computeVertexNormals()
  geometry.morphAttributes.position = [sheet.attributes.position]
  geometry.morphAttributes.normal = [sheet.attributes.normal]
  return geometry
}

export const PIN_RADIUS = 0.075

/** A wooden rolling pin lying along x. */
export function rollingPinGeometry() {
  return lathe([[0, -1.2], [0.032, -1.2], [0.038, -1.14], [0.03, -1], [0.034, -0.93], [0.07, -0.9], [PIN_RADIUS, -0.85],
    [PIN_RADIUS, 0.85], [0.07, 0.9], [0.034, 0.93], [0.03, 1], [0.038, 1.14], [0.032, 1.2], [0, 1.2]], 40).rotateZ(Math.PI / 2)
}

/** A knife blade standing on its edge, along x. */
export function bladeGeometry() {
  const shape = new Shape()
  shape.moveTo(0, 0)
  shape.lineTo(0.95, 0)
  shape.quadraticCurveTo(1.12, 0.02, 1.16, 0.13)
  shape.lineTo(0, 0.2)
  shape.closePath()
  return new ExtrudeGeometry(shape, { depth: 0.01, bevelEnabled: false }).translate(-0.58, 0, -0.005)
}

/** One Kaju Katli diamond lying flat, base at y = 0. Group 0 is its top and bottom, group 1 its sides. */
export function diamondGeometry() {
  const { a, b } = PIECE, bevel = 0.008
  const shape = new Shape([new Vector2(a - bevel, 0), new Vector2(0, b - bevel), new Vector2(bevel - a, 0), new Vector2(0, bevel - b)])
  const geometry = new ExtrudeGeometry(shape, { depth: 2 * SHEET.h - 2 * bevel, bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 2 })
  return geometry.rotateX(-Math.PI / 2).translate(0, bevel, 0)
}

/** A crinkled sheet of silver leaf lying flat, a little larger than the spread-out pieces. */
export function leafGeometry() {
  const geometry = new PlaneGeometry(2.36 * SHEET.w, 2.36 * SHEET.d, 28, 20)
  const rand = seeded(11), position = geometry.attributes.position
  for (let i = 0; i < position.count; i++) position.setZ(i, (rand() - 0.5) * 0.012)
  geometry.computeVertexNormals()
  return geometry.rotateX(-Math.PI / 2)
}
