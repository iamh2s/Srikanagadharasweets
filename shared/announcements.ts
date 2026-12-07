// The scrolling bar above the storefront nav: the messages shown until an admin saves a list, and the limits the
// server enforces (docs/announcement-bar-spec.md). The first message is shown in bold.
export const defaultAnnouncements: readonly string[] = [
  'Free Shipping on Orders Above ₹999',
  'Freshly Made in Small Batches',
  'Authentic Traditional Recipes',
  'Sweets, Savouries & Gift Boxes',
  'Thoughtfully Packed for Every Occasion',
  'A Little Taste of Tradition in Every Bite',
]

export const ANNOUNCEMENT_LIMITS = { maxMessages: 8, maxLength: 90 } as const
