// The one page about delivery across Tamil Nadu and India; the static page and the live page read the same words.
// One page only: a copy for each city would be a doorway page, which search engines treat as spam.
// The owner's wish (29 Dec 2026): no products, no Tamil and no amounts here. The amounts stay on /shipping.
import { storePhone } from './storeLocation.js'
import { topics } from './supportTopics.js'

export const deliveryPage = {
  path: '/tamil-nadu-sweets-delivery',
  heading: 'Sweets Delivered All Over Tamil Nadu and India',
  description: 'Order traditional sweets from Ambur, sent by courier to every district of Tamil Nadu and all over India. See how to order and pay.',
  // True both while online payment is closed and when it is open, so nothing changes here on the day it opens.
  order: `Choose your sweets, add them to your bag and pay online with Razorpay: UPI, card, net banking or wallet. When online payment is closed, order by phone on ${storePhone} or send a message from our Contact page.`,
  delivery: 'We deliver by courier only. The delivery charge depends on your address and is not in the price of the sweets. We send you the charge by email after you order.',
  time: topics.shipping.entries.find(([asked]) => asked === 'Delivery time')![1],
  cities: 'We send sweets by courier to Chennai, Coimbatore, Madurai, Tiruchirappalli, Salem, Tiruppur, Erode, Vellore, Tirunelveli, Thoothukudi, Thanjavur, Hosur and the rest of Tamil Nadu, and to every other state of India.',
  questions: [
    ['Do you send sweets all over India?', 'Yes, by courier to every district of Tamil Nadu and all over India.'],
    ['How can I pay?', 'Online with Razorpay: UPI, card, net banking or wallet. When online payment is closed, call us and order by phone.'],
    ['How much does delivery cost?', 'It depends on your address and is not in the price of the sweets. We send you the charge by email after you order, and we dispatch your sweets when it is paid.'],
    ['How long does delivery take?', 'It depends on the distance to your address. Ask us for the expected time for your PIN code before you order.'],
    ['Can I cancel my order?', 'Yes, until we send it. Call us or send us a message with your order number. Our cancellation and refund page explains the fee.'],
  ],
} as const
