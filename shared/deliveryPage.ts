// The one page about delivery across Tamil Nadu; the static page and the live page read the same words.
// One page only: a copy for each city would be a doorway page, which search engines treat as spam.
import { topics } from './supportTopics.js'

const answer = (topic: 'faq' | 'shipping', question: string) => topics[topic].entries.find(([asked]) => asked === question)![1]

// The number style of the site, and a no-break space so a pack stays on one line with its price.
export const packPrice = (weight: string, price: number) => `${weight}\u00a0₹${price.toLocaleString('en-IN')}`

export const deliveryPage = {
  path: '/tamil-nadu-sweets-delivery',
  heading: 'Sweets Delivered All Over Tamil Nadu and India',
  description: 'Order traditional sweets from our shop in Ambur, sent by courier to every district of Tamil Nadu and all over India. See pack prices and delivery cost.',
  order: answer('faq', 'How do I order?'),
  cost: answer('shipping', 'Delivery by courier only'),
  time: answer('shipping', 'Delivery time'),
  cities: 'We send sweets by courier to Chennai, Coimbatore, Madurai, Tiruchirappalli, Salem, Tiruppur, Erode, Vellore, Tirunelveli, Thoothukudi, Thanjavur, Hosur and the rest of Tamil Nadu, and to every other state of India.',
  questions: [
    ['Do you send sweets all over India?', 'Yes, by courier to every district of Tamil Nadu and all over India.'],
    ['How much does delivery cost?', 'The courier charge is usually ₹50 to ₹90, depending on where you live, and the payment link adds about 3%. It is not in the price of the sweets.'],
    ['How long does delivery take?', 'It depends on the distance to your address. Ask us for the expected time for your PIN code before you order.'],
    ['Can I order sweets for a set date?', 'Tell us the date before you order, and we will confirm whether we can deliver in time.'],
    ['Can I cancel my order?', 'Yes, free within 1 hour of ordering if we have not dispatched it yet. After 1 hour we keep 10%, and a dispatched order cannot be cancelled.'],
  ],
  // The owner saw this text on 29 Dec 2026 and asked for "all over India".
  tamil: 'ஆம்பூரில் உள்ள எங்கள் கடையிலிருந்து தமிழ்நாடு மற்றும் இந்தியா முழுவதும் கூரியர் மூலம் இனிப்புகளை அனுப்புகிறோம். கூரியர் கட்டணம் இனிப்பின் விலையில் சேராது; அது பொதுவாக ₹50 முதல் ₹90 வரை இருக்கும். கட்டண இணைப்புக்கு சுமார் 3% கூடுதலாகச் சேரும். ஆர்டர் செய்ய 7603-945699 என்ற எண்ணில் அழையுங்கள்.',
} as const
