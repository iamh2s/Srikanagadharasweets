export const postalAddress = {
  streetAddress: 'No. 3, Gandhi Road, Krishnapuram',
  addressLocality: 'Ambur',
  addressRegion: 'Tamil Nadu',
  postalCode: '635802',
  addressCountry: 'IN',
}
export const storeAddress = `${postalAddress.streetAddress}, ${postalAddress.addressLocality}, Tirupathur, ${postalAddress.addressRegion} ${postalAddress.postalCode}`
export const storePhone = '7603-945699'
// The shop sells online only and nobody can visit it (owner, 30 Dec 2026): the address is the business address, the hours are
// for phone calls, and there is no map.
export const phoneHoursText = 'Call us: every day, 8 AM to 10 PM'
// The owner gave the company name only: no registration, GST or registered address goes with it.
export const legalLine = 'Sri Kanagadhara Sweets is a unit of SHAKSHA GROUP LLP.'
export const storeEmail = 'srikanagadharasweets@gmail.com'
export const internationalPhone = '+917603945699'
// As written in an e-mail or on a page: +91 76039 45699.
export const storePhoneText = `${internationalPhone.slice(0, 3)} ${internationalPhone.slice(3, 8)} ${internationalPhone.slice(8)}`
