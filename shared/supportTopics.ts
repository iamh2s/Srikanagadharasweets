import { storeAddress, storeEmail, storePhone } from './storeLocation'

export type Topic = {
  title: string
  intro: string
  entries: [string, string][]
  request?: 'bulk' | 'festival' | 'grievance'
}

export const topics: Record<string, Topic> = {
  faq: {
    title: 'Frequently asked questions',
    intro: 'Find help with choosing a pack, saving favourites and contacting the shop.',
    entries: [
      ['How do I choose a pack size?', 'Open a product, choose its weight and check the displayed price before adding it to your bag. Different weights appear as separate items.'],
      ['Where can I see my favourites?', 'Select the heart on a product, then open the wishlist from the navigation bar. Your saved selection is specific to this browser.'],
      ['Can I check ingredients or allergens?', 'Ask the shop about the exact sweet, pack size and batch before ordering if you need ingredient or allergen information.'],
      ['How do I arrange gifts for an event?', 'Use Bulk enquiries to share the number of boxes, your preferred selection and the date you need them.'],
    ],
  },
  shipping: {
    title: 'Shipping and delivery',
    intro: 'Where we deliver, what it costs and how long it takes.',
    entries: [
      ['Delivery area', 'We deliver all over India.'],
      ['Delivery charge', 'The delivery charge depends on the distance to your address. You see the charge before you pay.'],
      ['Delivery time', 'How long delivery takes depends on the distance to your address. Ask us for the expected time for your PIN code before you order. We dispatch an order only after its payment is confirmed.'],
      ['Gifts and events', 'If you need the order by a set date, tell us the date before you order. We will confirm whether we can deliver in time.'],
    ],
  },
  returns: {
    title: 'Cancellation and refunds',
    intro: 'Our sweets are freshly made and perishable. This page explains when you can cancel and how refunds work.',
    entries: [
      ['Cancel an order', `To cancel, call us on ${storePhone}. Cancelling is free within 1 hour of placing your order, if we have not dispatched it yet. After 1 hour, we keep a cancellation fee of 10% of the amount you paid and refund the rest to your original payment method. Once we dispatch your order, it can no longer be cancelled.`],
      ['Returns', 'Sweets are perishable, so we do not accept returns or exchanges.'],
      ['Damaged, wrong or missing items', `Tell us within 24 hours of delivery. Email your order reference and photos of the items and packaging to ${storeEmail}, or call us on ${storePhone}. We will replace the affected items or refund them in full.`],
      ['When refunds arrive', 'After we approve a refund, it reaches your original payment method in 5 to 10 working days.'],
      ['Failed payments', `If money was debited but your order was not placed, we refund it in full to your original payment method within 5 to 10 working days. If it has not arrived by then, call us on ${storePhone}.`],
    ],
  },
  privacy: {
    title: 'Privacy',
    intro: 'This page explains the information and browser storage used by the current storefront. You can change optional analytics consent from Cookie settings in the footer.',
    entries: [
      ['Account and payment', 'Firebase handles sign-in. An essential session cookie identifies your account to the shop. Checkout uses your contact and delivery details to process your order with Razorpay. Select the save option at checkout to reuse these details on your account.'],
      ['WhatsApp order messages', 'If you tick the WhatsApp box at checkout, the shop sends that order’s confirmation through WhatsApp (Meta Platforms), which receives your phone number, your first name and the order details. The shop sends nothing else there.'],
      ['Essential storage', 'Essential session storage supports account sign-in and checkout. The storefront also uses local storage for your basket, wishlist and saved preference. These functions are needed to provide the shopping service.'],
      ['Optional analytics', 'With your permission, the shop uses Google Analytics (through Firebase) and Microsoft Clarity to understand how visitors use the site and improve it. Google Analytics measures visits and the pages viewed. It keeps data linked to your browser for 2 months; aggregated reports that do not identify your browser may be kept longer. Advertising storage, Google signals and ad personalization stay off. Microsoft Clarity records session replays and heatmaps of clicks, scrolling and mouse movement. Typed details are hidden, and areas with account, order, payment or enquiry details are masked. Clarity keeps recordings for 30 days, or 9 months if the shop saves one, and heatmap data for 9 months. Google and Microsoft process this data under their own privacy policies: policies.google.com/privacy and privacy.microsoft.com. Neither service starts unless it is enabled for the site and you choose to allow it, and neither runs on the store’s admin pages. Choosing Essential only keeps optional analytics off. You can withdraw your consent at any time using Cookie settings in the footer; both services then stop and their cookies are deleted.'],
      ['Your choice', 'The storefront saves your cookie preference in this browser. Clearing site data removes that saved choice and your locally saved shopping selections.'],
      ['Saved bags and wishlists', 'The storefront uses this browser’s local storage to remember selected product IDs, bag quantities, pack sizes and favourites. Clearing this site’s browser data also clears those selections.'],
      ['Demo addresses and orders', 'Saved demo addresses and order summaries are visible to anyone using this browser profile. Use fictional contact and delivery details. Remove saved addresses in the address book, or clear this site’s browser data to remove stored entries.'],
      ['Email enquiries', 'When the shop inbox is available, you can open and review a draft in your email app. Otherwise you can prepare and copy an unsent enquiry on this page.'],
    ],
  },
  terms: {
    title: 'Terms of purchase',
    intro: 'These terms apply when you buy from this shop online.',
    entries: [
      ['Who we are', `Sri Kanagadhara Sweets, ${storeAddress}. Phone ${storePhone}. Email ${storeEmail}.`],
      ['Prices', 'Prices are in Indian rupees and include GST. You see the full amount, including delivery, before you pay.'],
      ['Payment', 'Payment is online only, through Razorpay. You can pay by UPI, card, net banking or wallet. Your order is confirmed only after your payment is confirmed.'],
      ['Cancellation and refunds', 'Our Cancellation and refunds page explains cancellations, damaged items and refund times.'],
      ['Bulk and festival enquiries', 'An enquiry becomes a booking only after the shop confirms the price and availability.'],
      ['Governing law', 'These terms are governed by the laws of India. The courts at Ambur, Tamil Nadu, have jurisdiction. This does not limit your rights as a consumer.'],
    ],
  },
  grievance: {
    title: 'Raise a concern',
    intro: 'Tell us about a problem with a product, a delivery or your shopping experience.',
    entries: [
      ['Who handles concerns', `The shop owner handles every concern. Call ${storePhone}, email ${storeEmail}, or use the form on this page.`],
      ['What happens next', 'We acknowledge your concern within 48 hours and resolve it within one month.'],
    ],
    request: 'grievance',
  },
  'bulk-enquiry': {
    title: 'Bulk enquiries',
    intro: 'Planning gifts for a wedding, celebration or office? Share your preferred selection and approximate quantity for a quote.',
    entries: [],
    request: 'bulk',
  },
  'festival-preorders': {
    title: 'Festival preorders',
    intro: 'Ask about festive gift boxes and seasonal sweets. Booking dates, availability and collection windows are awaiting confirmation.',
    entries: [],
    request: 'festival',
  },
}
