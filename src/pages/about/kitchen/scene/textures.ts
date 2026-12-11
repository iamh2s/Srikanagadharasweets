import { CanvasTexture, SRGBColorSpace } from 'three'
import { PIECE, SHEET } from '../layout'

/** The same numbers on every visit, so the wood grain never changes. */
export function seeded(seed: number) {
  let state = seed
  return () => (state = (state * 16807) % 2147483647) / 2147483647
}

function paint(width: number, height: number, draw: (g: CanvasRenderingContext2D) => void) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const texture = new CanvasTexture(canvas)
  texture.colorSpace = SRGBColorSpace
  texture.anisotropy = 4
  draw(canvas.getContext('2d')!)
  return texture
}

export function woodTexture(base: string, grain: string, seed: number) {
  return paint(512, 256, g => {
    const rand = seeded(seed)
    g.fillStyle = base
    g.fillRect(0, 0, 512, 256)
    g.strokeStyle = grain
    for (let i = 0; i < 110; i++) {
      const y = rand() * 256, wave = 1 + rand() * 5, length = 0.004 + rand() * 0.012, phase = rand() * 6
      g.globalAlpha = 0.04 + rand() * 0.14
      g.lineWidth = 0.5 + rand() * 2
      g.beginPath()
      for (let x = 0; x <= 512; x += 8) g.lineTo(x, y + Math.sin(x * length + phase) * wave)
      g.stroke()
    }
  })
}


/** Knife lines of one direction over the rolled sheet. The lines meet at the corners of the diamonds. */
export function cutLinesTexture(direction: 1 | -1) {
  const { a, b } = PIECE, { w, d } = SHEET
  const width = 1024, height = Math.round((width * d) / w), scale = width / (2 * w)
  // Canvas x runs along the sheet's width; canvas y runs from its far edge (z = -d) to its near edge.
  const at = (x: number, z: number) => [(x + w) * scale, (z + d) * scale] as const
  return paint(width, height, g => {
    g.strokeStyle = 'rgba(96, 64, 30, 0.85)'
    g.lineWidth = 3
    g.beginPath()
    // The line b·x − direction·a·z = a·b·k passes through (a·k, 0) and runs along (a, direction·b).
    for (let k = -15; k <= 15; k += 2) {
      g.moveTo(...at(a * k - 8 * a, -8 * direction * b))
      g.lineTo(...at(a * k + 8 * a, 8 * direction * b))
    }
    g.stroke()
    g.globalCompositeOperation = 'destination-in'
    g.beginPath()
    g.roundRect(6, 6, width - 12, height - 12, 0.2 * height)
    g.fill()
  })
}

