import { CanvasTexture, NoColorSpace, RepeatWrapping, SRGBColorSpace } from 'three'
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
  const g = canvas.getContext('2d')!
  draw(g)
  return Object.assign(texture, { redraw: () => { draw(g); texture.needsUpdate = true } })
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

export function puffTexture() {
  return paint(64, 64, g => {
    const fill = g.createRadialGradient(32, 32, 0, 32, 32, 32)
    fill.addColorStop(0, 'rgba(255,255,255,0.6)')
    fill.addColorStop(0.5, 'rgba(255,255,255,0.2)')
    fill.addColorStop(1, 'rgba(255,255,255,0)')
    g.fillStyle = fill
    g.fillRect(0, 0, 64, 64)
  })
}

/** Small creases for silver leaf, used as a bump map. */
export function foilTexture() {
  const texture = paint(256, 256, g => {
    const rand = seeded(17)
    g.fillStyle = '#808080'
    g.fillRect(0, 0, 256, 256)
    g.globalAlpha = 0.3
    for (let i = 0; i < 1400; i++) {
      const x = rand() * 256, y = rand() * 256, shade = Math.floor(rand() * 255)
      g.fillStyle = `rgb(${shade},${shade},${shade})`
      g.beginPath()
      g.moveTo(x, y)
      g.lineTo(x + (rand() - 0.5) * 40, y + (rand() - 0.5) * 40)
      g.lineTo(x + (rand() - 0.5) * 40, y + (rand() - 0.5) * 40)
      g.fill()
    }
  })
  texture.colorSpace = NoColorSpace
  texture.wrapS = texture.wrapT = RepeatWrapping
  return texture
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

/** The brand name for the gift box, in the site's own font. With paper, it is the printed card inside the lid. */
export function brandTexture(ink: string, accent: string, paper?: string) {
  const width = 1024, height = paper ? 668 : 512
  const texture = paint(width, height, g => {
    g.clearRect(0, 0, width, height)
    if (paper) {
      g.fillStyle = paper
      g.fillRect(0, 0, width, height)
      g.strokeStyle = accent
      g.lineWidth = 5
      g.strokeRect(30, 30, width - 60, height - 60)
      g.lineWidth = 2
      g.strokeRect(46, 46, width - 92, height - 92)
    }
    g.textAlign = 'center'
    g.fillStyle = ink
    g.font = '124px "Emilys Candy", Georgia, serif'
    g.fillText('Sri Kanagadhara', width / 2, height / 2, width - 160)
    g.fillStyle = accent
    g.font = '54px "Emilys Candy", Georgia, serif'
    g.fillText('S  W  E  E  T  S', width / 2, height / 2 + 100, width - 160)
  })
  // Draw again once the font is ready, in case it was still loading.
  document.fonts?.load('124px "Emilys Candy"').then(texture.redraw, () => {})
  return texture
}
