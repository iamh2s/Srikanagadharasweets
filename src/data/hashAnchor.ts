/** The anchor id in a URL hash; a broken escape such as #%E0%A4 is no anchor at all, instead of an error. */
export function hashAnchorId(hash: string) {
  try { return decodeURIComponent(hash.slice(1)) } catch { return '' }
}
