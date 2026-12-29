// The 8 characters of an order number that a customer wrote after the word "order", or null. The message form fills it in
// as "order 1A2B3C4D"; the help form writes "Order reference: …".
export const orderNumberIn = (text: string) =>
  /\border\b(?:\s+(?:reference|number|no\.?|id))?\s*[:#]?\s*([0-9a-f]{8})\b/i.exec(text)?.[1].toUpperCase() ?? null
