// Shared places and timing for the kitchen story. Story time t runs from 0 to 6, one unit per chapter.
// From 768 px the words swap sides each chapter: right is 1 while they sit on the right, 0 on the left. The scroll timeline moves both.
export type Story = { t: number; right: number }

export const SCENES = 6
// Far enough apart that each table has left the frame, even on very wide screens, before the story hides it.
export const BOARD_X = 4.8
export const BOX = { x: 9.6, z: -0.1 }
export const BOARD_TOP = 0.12
/** Half sizes of the rolled sheet. */
export const SHEET = { w: 0.95, d: 0.7, h: 0.035 }
/** Half diagonals of one Kaju Katli diamond. */
export const PIECE = { a: 0.16, b: 0.1 }

export const clamp01 = (value: number) => Math.min(1, Math.max(0, value))
export const lerp = (from: number, to: number, k: number) => from + (to - from) * k

/** 0 before `from`, 1 after `to`, eased in between. */
export function span(t: number, from: number, to: number) {
  const x = clamp01((t - from) / (to - from))
  return x * x * (3 - 2 * x)
}

/** Maps story time to a 0–1 curve parameter, so a curve through the keyframes passes each one at its time. */
export function keyParam(times: readonly number[], t: number) {
  const last = times.length - 1
  if (t <= times[0]) return 0
  if (t >= times[last]) return 1
  let k = 0
  while (t > times[k + 1]) k++
  return (k + (t - times[k]) / (times[k + 1] - times[k])) / last
}

/** Centres of the whole diamonds that fit on the rolled sheet, measured from its middle. */
export function piecePositions() {
  const { a, b } = PIECE
  const cells: [number, number][] = []
  for (let n = -12; n <= 12; n++) {
    for (let m = -12; m <= 12; m++) {
      const x = 2 * a * m + (n % 2 === 0 ? 0 : a)
      const z = b * n
      if (Math.abs(x) + a <= SHEET.w - 0.03 && Math.abs(z) + b <= SHEET.d - 0.03) cells.push([x, z])
    }
  }
  return cells
}
