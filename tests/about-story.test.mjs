// The About story's frame timing and its footage budget: the rules the browser tests do not cover cheaply.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { createServer } from 'vite'

const kitchen = join(process.cwd(), 'src/pages/about/kitchen')
let vite
let frameTime

before(async () => {
  vite = await createServer({ root: process.cwd(), logLevel: 'silent', appType: 'custom', server: { middlewareMode: true, hmr: false } })
  ;({ frameTime } = await vite.ssrLoadModule('/src/pages/about/kitchen/frameTime.ts'))
})

after(() => vite?.close())

// Pixel width of a JPEG, from its first start-of-frame segment.
function jpegWidth(bytes) {
  let i = 2
  while (i < bytes.length) {
    if (bytes[i] !== 0xff) { i += 1; continue }
    const marker = bytes[i + 1]
    if (marker === 0xff) { i += 1; continue }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return bytes.readUInt16BE(i + 7)
    i += 2 + bytes.readUInt16BE(i + 2)
  }
  throw new Error('no size in the JPEG')
}

// Pixel width of an MP4's track, from its tkhd box (16.16 fixed point). Reads the version 0 layout only.
const mp4Width = bytes => {
  const box = bytes.indexOf('tkhd')
  assert.equal(bytes[box + 4], 0, 'tkhd is version 0')
  return bytes.readUInt32BE(box + 4 + 76) / 65536
}

test('frame times land on whole frames, 24 a second, from the first frame to the last shown', () => {
  assert.equal(frameTime(0, 4), 0)
  assert.equal(frameTime(1, 4), 95 / 24, 'a 96-frame clip ends on frame 95')
  assert.equal(frameTime(1, 5), 119 / 24, 'a 120-frame clip ends on frame 119')
  assert.equal(frameTime(-1, 4), 0, 'progress below 0 stays on the first frame')
  assert.equal(frameTime(2, 4), 95 / 24, 'progress above 1 stays on the last frame')
  let previous = 0
  for (let step = 0; step <= 1000; step += 1) {
    const time = frameTime(step / 1000, 4)
    assert.ok(Math.abs(time * 24 - Math.round(time * 24)) < 1e-9, 'lands on a whole frame')
    assert.ok(time >= previous, 'never goes back as the story scrolls on')
    previous = time
  }
})

test('each story clip is exactly 24 fps, starts on a keyframe with one at least every 8 frames and ends within 8 of the last, has no sound, is under 2 MB at its expected width, and has a poster no wider than the clip', () => {
  const clips = readdirSync(kitchen).filter(name => name.endsWith('.mp4')).sort()
  assert.equal(clips.length, 7)
  for (const clip of clips) {
    const name = clip.replace(/\.mp4$/, '')
    const bytes = readFileSync(join(kitchen, clip))
    assert.ok(bytes.length < 2 * 1024 * 1024, `${name} is under 2 MB`)
    assert.equal(bytes.indexOf('soun'), -1, `${name} has no sound track`)
    // Single-track files: mdhd (timescale), stts (the first frame length), stsz (frame count) and stss (keyframes) each appear once.
    const timescale = bytes.readUInt32BE(bytes.indexOf('mdhd') + 4 + 12)
    const frameLength = bytes.readUInt32BE(bytes.indexOf('stts') + 4 + 12)
    assert.equal(timescale, 24 * frameLength, `${name} is exactly 24 frames a second`)
    const frames = bytes.readUInt32BE(bytes.indexOf('stsz') + 4 + 8)
    const keys = bytes.indexOf('stss') + 4
    const count = bytes.readUInt32BE(keys + 4)
    let previous = bytes.readUInt32BE(keys + 8)
    assert.equal(previous, 1, `${name} starts on a keyframe`)
    for (let k = 1; k < count; k += 1) {
      const sample = bytes.readUInt32BE(keys + 8 + 4 * k)
      assert.ok(sample - previous <= 8, `${name} has a keyframe at least every 8 frames`)
      previous = sample
    }
    assert.ok(frames - previous + 1 <= 8, `${name} ends within 8 frames of its last keyframe`)
    // dough-roll stays at its native 640 px (README); the other six are 1280 px.
    const width = mp4Width(bytes)
    const expected = name === 'dough-roll' ? 640 : 1280
    assert.equal(width, expected, `${name} is ${expected} px wide`)
    const poster = readFileSync(join(kitchen, `${name}.jpg`))
    assert.ok(jpegWidth(poster) <= width, `${name} poster is no wider than its clip`)
  }
})
