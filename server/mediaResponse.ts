import type { Request, Response } from 'express'

export function sendMedia(req: Request, res: Response, media: { bytes: Uint8Array; mime: string }, cacheControl: string) {
  const bytes = Buffer.from(media.bytes.buffer, media.bytes.byteOffset, media.bytes.byteLength)
  res.set({ 'Accept-Ranges': 'bytes', 'Cache-Control': cacheControl, 'Content-Type': media.mime })
  const range = req.get('Range')
  if (!range) return res.send(bytes)
  const match = /^bytes=(\d*)-(\d*)$/.exec(range)
  const start = match?.[1] ? Number(match[1]) : match?.[2] ? Math.max(0, bytes.length - Number(match[2])) : 0
  const end = match?.[1] && match?.[2] ? Math.min(Number(match[2]), bytes.length - 1) : bytes.length - 1
  if (!match || (!match[1] && !match[2]) || start > end || start >= bytes.length) {
    return res.set('Content-Range', `bytes */${bytes.length}`).sendStatus(416)
  }
  return res.status(206).set('Content-Range', `bytes ${start}-${end}/${bytes.length}`).send(bytes.subarray(start, end + 1))
}
