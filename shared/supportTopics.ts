import { assortedSweetsOffer, catalogProducts } from './catalog.js'
import { CANCEL_FEE_PERCENT, DELIVERY_REFUSED, REFUND_BUSINESS_DAYS } from './cancelRule.js'
import { EARN_NOTE } from './codeGift.js'
import { storeAddress, storeEmail, storePhone } from './storeLocation.js'
import { kitchenLine } from './sweetIngredients.js'

export type Topic = {
  title: string
  intro: string
  // An entry may carry a stable anchor id, for links from outside the site, and a moment from which it is no longer shown.
  entries: [heading: string, copy: string, id?: string, until?: string][]
  request?: 'bulk' | 'festival' | 'grievance'
}

export const isCurrent = ([, , , until]: Topic['entries'][number]) => !until || Date.now() < Date.parse(until)

const cancelFee = `we keep a cancellation fee of ${CANCEL_FEE_PERCENT}% of the amount you paid for the sweets and send ${100 - CANCEL_FEE_PERCENT}% back to you`

const sweetNames = catalogProducts.map(product => product.name)
const sweetList = sweetNames.slice(0, -1).join(', ') + ' and ' + sweetNames[sweetNames.length - 1]

// The page shows this and the server's receipt for a concern reads the same words.
export const GRIEVANCE_PROMISE = 'We acknowledge your concern within 48 hours and resolve it within one month.'

export const topics: Record<string, Topic> = {
  faq: {
    title: 'Frequently asked questions',
    intro: 'Find help with choosing a pack, saving favourites and contacting the shop.',
    entries: [
      ['Do you deliver all over Tamil Nadu and India?', 'Yes, by courier to every district of Tamil Nadu and all over India. The delivery charge is not in the price of the sweets. After you order, we send you the charge by email with a secure payment link; the link adds a 3% online payment fee.'],
      ['Do you have a shop I can visit?', `No. We sell online only and send your sweets by courier from Ambur. For any question, call us on ${storePhone}.`],
      ['How do I order?', `Choose your sweets on this site and pay online. You can also call us on ${storePhone} or send a message from our Contact page. We confirm every order by email. When online payment is closed, order by phone on ${storePhone}.`],
      ['Do you have cash on delivery?', 'No. Payment is online only: UPI, card, net banking or wallet. We send your sweets only after your payment is confirmed.'],
      ['Which sweets do you sell?', `We sell sweets only, including ${sweetList}. Each sweet’s page shows its pack sizes and prices.`],
      ['Which sweets are made only with ghee?', 'Ghee Mysore Pak and Special Laddoo. Our other sweets are made with oil and a little ghee.'],
      ['Do you take orders for weddings and offices?', 'Yes. Send your preferred sweets, the approximate quantity and the date you need them from our Bulk enquiries page. An enquiry becomes a booking only after we confirm the price and availability.'],
      ['What is the 1 kg assorted box?', `It is a ${assortedSweetsOffer.description} After you order, call or WhatsApp us with your choice of sweets.`],
      ['Can I cancel my order?', `Yes, until we send it. Call us on ${storePhone} or use the form on this page, with your order number. When we approve it, ${cancelFee}. ${DELIVERY_REFUSED} After we send your order, it can’t be cancelled.`],
      ['Do prices include GST?', 'Yes, prices are in Indian rupees and include GST. The delivery charge is not in the price.'],
      ['How do I choose a pack size?', 'Choose 250 g, 500 g or 1 kg. Every sweet comes in these three packs. Open a sweet, choose its weight and check the price before you add it to your bag. Different weights appear as separate items.'],
      ['Where can I see my favourites?', 'Select the heart on a product, then open the wishlist from the navigation bar. Your saved selection is specific to this browser.'],
      ['Can I check ingredients or allergens?', `Yes. The page of each sweet lists its ingredients and what it contains. ${kitchenLine} If you have an allergy, please ask the shop before you order.`],
      ['Which sweets have nuts?', 'Kaju Katli, Kaju Roll, Special Laddoo, Chandrakala, Suryakala, Khoya Samosa and Dry Fruit Halwa. All our sweets are made in the same kitchen, so any sweet may have small traces of nuts. If you have a nut allergy, please call us before you order.'],
      ['Which sweets have maida?', 'Six of our sweets: Baatusha, Makhan Bada, Chandrakala, Suryakala, Khoya Samosa and Sonpapdi. Halwa and Dry Fruit Halwa are made with wheat and corn flour. All our sweets are made in the same kitchen, so any sweet may have small traces of wheat. If you have a wheat allergy, please call us before you order.'],
      ['How do I arrange gifts for an event?', 'Use Bulk enquiries to share the number of boxes, your preferred selection and the date you need them.'],
      ['What is the difference between Mysore Pak and Ghee Mysore Pak?', 'The difference is the ghee. Our Ghee Mysore Pak has only three ingredients: gram flour, sugar and ghee. It is rich, aromatic and melts in your mouth. Our regular Mysore Pak is made with oil and a little ghee, so it costs less. Choose Ghee Mysore Pak for a special gift, and regular Mysore Pak for everyday sweetness.'],
      ['What is the difference between Chandrakala and Suryakala?', 'The shape and the name. Chandrakala is named after the moon and looks like a half moon. Suryakala is named after the sun and is round. Inside, both have the same rich filling of khoya and cashew.'],
      ['Which sweets have khoya inside?', 'Three of our sweets have a khoya and cashew filling: Chandrakala, shaped like a half moon; Suryakala, round like the sun; and Khoya Samosa, a sweet pastry. They contain wheat, milk and nuts.'],
    ],
  },
  shipping: {
    title: 'Shipping and delivery',
    intro: 'Where we deliver, what it costs and how long it takes.',
    entries: [
      ['Delivery area', 'We deliver all over Tamil Nadu and the rest of India.'],
      ['Delivery by courier only', `We deliver by courier only. The delivery charge is not in the price of the sweets. After you order, we call the courier and send you the delivery charge by email with a secure payment link. The link adds a 3% online payment fee. We send your sweets after you pay it. ${DELIVERY_REFUSED}`],
      ['Order confirmation', 'We confirm every order by email.'],
      ['Delivery time', 'How long delivery takes depends on the distance to your address. Ask us for the expected time for your PIN code before you order. We dispatch an order only after its payment is confirmed.'],
      ['Gifts and events', 'If you need the order by a set date, tell us the date before you order. We will confirm whether we can deliver in time.'],
    ],
  },
  returns: {
    title: 'Cancellation and refunds',
    intro: 'Our sweets are freshly made and perishable. This page explains when you can cancel and how refunds work.',
    entries: [
      ['Cancel an order', `You can’t cancel a paid order yourself on this website. Call us on ${storePhone} or use the form on this page, with your order number. We check every request and tell you our answer. When we approve it, ${cancelFee}. After we send your order, it can’t be cancelled.`],
      ['When the shop cancels', 'If we cancel your order, we refund everything you paid, including the delivery charge.'],
      ['Returns', 'Sweets are perishable, so we do not accept returns or exchanges.'],
      ['Delivery charge', `We deliver by courier only, and the delivery charge is not in the price of the sweets: we send it to you by email as a separate payment link. ${DELIVERY_REFUSED} If your order is cancelled before we send it, you get the whole delivery charge back.`],
      ['Damaged, wrong or missing items', `Tell us within 24 hours of delivery. Email your order reference and photos of the items and packaging to ${storeEmail}, or call us on ${storePhone}. We will replace the affected items or refund them in full, without a fee.`],
      ['When refunds arrive', `After we approve a refund, the money goes back to the bank account, UPI or card you paid with, within ${REFUND_BUSINESS_DAYS} business days.`],
      ['Failed payments', `If money was debited but your order was not placed, we refund it in full to your original payment method within ${REFUND_BUSINESS_DAYS} business days. If it has not arrived by then, call us on ${storePhone}.`],
    ],
  },
  privacy: {
    title: 'Privacy',
    intro: 'This page explains the information and browser storage used by the current storefront. You can change optional analytics consent from Cookie settings in the footer. The Cookie policy lists every cookie and storage item, with how long each one lasts.',
    entries: [
      // Name the e-mail and password way here again when VITE_EMAIL_SIGN_IN is switched on in the real shop.
      ['Account and payment', 'Firebase (Google) handles sign-in, with your Google account; the shop never sees your Google password. An essential session cookie identifies your account to the shop. Checkout uses your contact and delivery details to process your order with Razorpay. Select the save option at checkout to reuse these details on your account.'],
      ['Cancel requests and refunds', 'When you ask us to cancel an order, we use your name, phone number and order number to check the request. We keep our decision and the refund with your order. Razorpay sends the refund.'],
      ['Gift codes', 'If you order with a gift code, we keep the code with your order. We compare your phone number and delivery address with those of the person who shared the code, to stop misuse. That person sees only the number of orders and the amounts, never your name, phone number, address or what you bought. If you share a code for us, we keep your name, your phone number, your Gmail address (you open one page on our website and sign in with that Gmail; the page shows your first name, your codes and the payments we noted), and what we paid you. Our emails to you about your code and your payments go through Resend (Resend, Inc., a company in the USA). Resend receives your Gmail address, your first name, your code and its percents and, for a payment, the amount and the date, only to send you these emails, so this data leaves India. It stores a copy of these emails there for 30 days. If you give us bank details, we use them only to pay your commission, and only the shop’s owner can see them in full. We keep these records as long as tax and accounting laws require. To have your Gmail address or your bank details removed, message or call the shop; we remove bank details once nothing is owed to you.'],
      ['Delivery by courier', 'For a gift, we take the receiver’s name, phone number and address, and use them only for the delivery. We share your name, phone number and delivery address with the courier only to deliver your order.'],
      ['WhatsApp order messages', 'If you tick a WhatsApp box at checkout or on a request form, the shop sends your order confirmation, delivery charge link, order updates and updates on your requests through WhatsApp (Meta Platforms), which receives your phone number, your first name and the order or request details. Without the tick, a person at the shop may still call you or write to you on WhatsApp from the shop’s own phone, only about your order or your message. The shop sends nothing else there. For every paid order, our own shop phone gets a message through WhatsApp (Meta Platforms) with the order number, the sweets, the amount, and your town and PIN code. It never has your name, your phone number or your street address. When you check your WhatsApp number with a code, we remember that check for 180 days, so we don’t ask you again.'],
      ['Order emails', 'We send your order confirmation, cancellation, delivery charge and dispatch messages, a message when a payment did not go through, and a 6-digit code when your sweets have arrived, to the Google address you signed in with, through Resend (Resend, Inc.). Resend receives your email address, first name, order number, sweets, amounts, delivery dates, courier name, tracking number, the 6-digit code and, for a delivery charge, its payment link, only to send you these emails, so this data leaves India. Resend is a company in the USA. It stores a copy of these emails there for 30 days. You tell the 6-digit code to our shop, and we then note your order as delivered. We keep that code only in a form that nobody can read. For every paid order, our own shop inbox also gets an email through Resend with the order number, the sweets, the amount, and your town and PIN code. When a delivery charge is paid, it gets one more with the order number, the amount, town and PIN code. These never have your name, your phone number or your street address. For every new message from a form on this site, that inbox also gets an email through Resend with the request number, the topic and the time. It never has your name or anything you typed. When you are signed in and send a form, we link it to your account and also email you at the address you signed in with, through Resend in the same way. That email has your first name, the request number, the topic and the time, never what you typed.'],
      ['Essential storage', 'Essential session storage supports account sign-in and checkout. The storefront also uses local storage for your basket, wishlist and saved preference. These functions are needed to provide the shopping service.'],
      ['Optional analytics', 'With your permission, the shop uses Google Analytics and Microsoft Clarity to understand how visitors use the site and improve it. Google Analytics measures visits and the pages viewed. It keeps data linked to your browser for 2 months; aggregated reports that do not identify your browser may be kept longer. Advertising storage, Google signals and ad personalization stay off. Microsoft Clarity records session replays and heatmaps of clicks, scrolling and mouse movement. Typed details are hidden, and areas with account, order, payment or enquiry details are masked. Clarity keeps recordings for 30 days, or 9 months if the shop saves one, and heatmap data for 9 months. Google and Microsoft process this data under their own privacy policies: policies.google.com/privacy and privacy.microsoft.com. Neither service starts unless it is enabled for the site and you choose to allow it, and neither runs on the store’s admin pages. Choosing Essential only keeps optional analytics off. You can withdraw your consent at any time using Cookie settings in the footer; both services then stop and the cookies they set on this site are deleted.'],
      ['Your choice', 'The storefront saves your cookie preference in this browser. Clearing site data removes that saved choice and your locally saved shopping selections.'],
      ['Saved bags and wishlists', 'The storefront uses this browser’s local storage to remember selected product IDs, bag quantities, pack sizes and favourites. Clearing this site’s browser data also clears those selections.'],
      ['Email enquiries', 'When the shop inbox is available, you can open and review a draft in your email app. Otherwise you can prepare and copy an unsent enquiry on this page.'],
      ['How to delete your data', `To ask the shop to delete your data, call us on ${storePhone}, email ${storeEmail}, or use the form on this page. Tell us the phone number or email you use to sign in. We then delete your account, your saved addresses, your enquiries, and we stop all WhatsApp messages to you. We keep your order and payment records for as long as tax and accounting laws require, because shops must keep them. We reply within 30 days.`, 'delete-your-data'],
    ],
  },
  cookies: {
    title: 'Cookie policy',
    intro: 'This page lists every cookie and browser storage item this storefront uses: its name, what it is for, how long it lasts and whether it is essential or optional. You can change your choice at any time with Cookie settings. Last updated: 30 December 2026.',
    entries: [
      ['Essential sign-in cookies', 'The shop’s server sets these only when you sign in. Page scripts cannot read them, and sign-in and checkout need them, so they cannot be switched off. __Host-sks_session keeps a customer signed in for up to 30 days, or until you sign out. __Host-sks_admin_session is used only by shop staff on the admin pages and ends after 4 hours, or after 15 minutes without activity.'],
      ['Remembered WhatsApp number', '__Host-sks_wa_device is a strictly necessary security cookie. Remembers that this device has already checked a WhatsApp number, so we don’t ask for a new code. Kept for 180 days. The shop’s server sets it only when you send a form with a newly checked number without being signed in. Page scripts cannot read it.'],
      ['Optional Google Analytics cookies', 'Used only if the shop switches it on and you choose Allow optional analytics, and never on the admin pages. Google Analytics sets _ga, which tells visits from the same browser apart, and _ga_<ID>, which keeps one visit together. On this site both last 2 months. Google Analytics keeps data linked to your browser for 2 months. Advertising storage, Google signals and ad personalization stay off. Google’s privacy policy: policies.google.com/privacy.'],
      ['Optional Microsoft Clarity cookies', 'Used only if the shop switches it on and you choose Allow optional analytics, and never on the admin pages. Clarity sets _clck, which keeps its visitor ID and preferences, and _clsk, which joins the pages of one visit into one recording. Clarity keeps recordings for 30 days, or 9 months if the shop saves one, and heatmap data for 9 months. Microsoft sets how long the cookies last and lists them, with the cookies Clarity can set on Microsoft’s own domains, at learn.microsoft.com/clarity (Clarity cookies). Microsoft’s privacy statement: privacy.microsoft.com.'],
      ['Local storage in this browser', 'These are not cookies: the browser keeps them for this site and does not send them with each request. They stay until you clear this site’s data. kanagadhara.cart.v2 keeps your bag, kanagadhara.wishlist.v2 your favourites and kanagadhara.cookie-choice.v1 your cookie choice. kanagadhara.announcements.v1 and kanagadhara.announcements.saved-at let the message bar show at once. kanagadhara.catalog.changed tells other open tabs of this site to reload products and prices. kanagadhara.catalog-review.v2 records that you checked items saved by an older version of the site. sks-gift-code keeps the gift code from a link you opened, so your bag can use it. It is removed after 30 days, after your order, or when the code does not work for you.'],
      ['Session storage for this visit', 'These stay only until you close the tab. sks-welcomed keeps the welcome box closed for the rest of your visit. After an online payment, ks-payment:<reference> lets the payment status page show that payment. sks-gift-seen remembers that you have seen the gift message.'],
      ['Sign-in and services in their own windows', 'Sign-in is kept in the open page’s memory, not in browser storage. Once you start a sign-in, Firebase, the Google service behind it, keeps a small IndexedDB database named firebase-heartbeat-database for this site, holding only dates and Firebase library versions, no personal details, until you clear this site’s data, even after Essential only. Google sign-in, the Cloudflare security check (Turnstile), which now runs on every sign-in (customers and shop staff) and on forms, and the Razorpay payment window, when online payment is on, may use their own cookies under their own policies: policies.google.com/privacy, cloudflare.com/turnstile-privacy-policy and razorpay.com/privacy.'],
      ['How to change your choice', 'Use Change cookie settings on this page, or Cookie settings in the footer. Choosing Essential only withdraws consent: both analytics services stop and the cookies they set on this site are deleted. Your browser settings can also block or delete cookies, but blocking the essential cookies stops sign-in and checkout. Clearing this site’s data also clears your bag and favourites.'],
    ],
  },
  terms: {
    title: 'Terms of purchase',
    intro: 'These terms apply when you buy from this shop online.',
    entries: [
      ['Who we are', `Sri Kanagadhara Sweets, ${storeAddress}. Phone ${storePhone}. Email ${storeEmail}.`],
      ['Prices', 'Prices are in Indian rupees and include GST. The price is for the sweets only. You see the amount you pay on this site before you pay.'],
      ['Delivery', `We deliver by courier only. The delivery charge is not in the price. After you order, we send you the delivery charge by email with a secure payment link. The link adds a 3% online payment fee. We send your sweets after you pay it. ${DELIVERY_REFUSED} At checkout you confirm that you understand this. We confirm your order by email.`],
      ['Payment', 'Payment is online only, through Razorpay. You can pay by UPI, card, net banking or wallet. Your order is confirmed only after your payment is confirmed.'],
      ['Gift codes', 'Some people share a gift code for this shop. It works on every order. It lowers the price of the sweets, not of offer boxes or delivery, and each order takes one code. You see the percent in your bag and what you save before you pay. The person who shared the code earns a commission on your order from us; you do not pay more because of that. We can turn a code off at any time. An order you have already placed keeps its price. ' + EARN_NOTE],
      ['Cancellation and refunds', `To cancel an order, call us or send us a message before we send it. When we approve it, ${cancelFee}. Our Cancellation and refunds page explains this, damaged items and refund times.`],
      ['Bulk and festival enquiries', 'An enquiry becomes a booking only after the shop confirms the price and availability.'],
      ['Governing law', 'These terms are governed by the laws of India. The courts at Ambur, Tamil Nadu, have jurisdiction. This does not limit your rights as a consumer.'],
    ],
  },
  grievance: {
    title: 'Raise a concern',
    intro: 'Tell us about a problem with a product, a delivery or your shopping experience.',
    entries: [
      ['Who handles concerns', `The shop owner handles every concern. Call ${storePhone}, email ${storeEmail}, or use the form on this page.`],
      ['What happens next', GRIEVANCE_PROMISE],
    ],
    request: 'grievance',
  },
  'bulk-enquiry': {
    title: 'Bulk enquiries',
    intro: 'Order sweets for weddings, engagements, festivals and offices. Tell us which sweets you want, how many kilos or boxes, and the date. We will tell you the price and if we can make it. Your order is booked only after we confirm it. We send sweets by courier all over Tamil Nadu and India.',
    entries: [
      ['How many kilos of sweets do I need for 100 guests?', '25 kg, if you give each guest one 250 g pack. For 500 g packs, you need 50 kg.'],
    ],
    request: 'bulk',
  },
  'festival-preorders': {
    title: 'Festival preorders',
    intro: 'Need sweets for Pongal, Tamil New Year or Diwali? Tell us the sweets, the quantity and the date you need them. We will confirm the price and availability before you order.',
    entries: [
      // Gone from the page and from the built HTML once 10 January is over in India.
      ['What is the last date to order for Pongal?', `Sunday, 10 January 2027. Call ${storePhone} to order. We confirm the price and availability first.`, undefined, '2027-01-11T00:00:00+05:30'],
      ['Which sweets can I order for Pongal?', `Choose from our ${sweetNames.length} sweets, including Ghee Mysore Pak, Special Laddoo, Kaju Katli and Halwa. Packs are 250 g, 500 g and 1 kg.`],
    ],
    request: 'festival',
  },
}
