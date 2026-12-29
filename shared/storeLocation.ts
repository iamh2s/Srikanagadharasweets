export const postalAddress = {
  streetAddress: 'No. 3, Gandhi Road, Krishnapuram',
  addressLocality: 'Ambur',
  addressRegion: 'Tamil Nadu',
  postalCode: '635802',
  addressCountry: 'IN',
}
export const storeAddress = `${postalAddress.streetAddress}, ${postalAddress.addressLocality}, Tirupathur, ${postalAddress.addressRegion} ${postalAddress.postalCode}`
export const storePhone = '7603-945699'
// The hours and the entry the owner put on Google Maps (29 Dec 2026). shortcut: whole hours only.
export const storeHours = { opens: '08:00', closes: '22:00' }
const clock = (time: string) => { const hour = Number(time.slice(0, 2)); return `${hour % 12 || 12} ${hour < 12 ? 'AM' : 'PM'}` }
export const storeHoursText = `Open every day, ${clock(storeHours.opens)} to ${clock(storeHours.closes)}`
export const storeMapUrl = 'https://www.google.com/maps?cid=466911530137772635'
// The owner gave the company name only: no registration, GST or registered address goes with it.
export const legalLine = 'Sri Kanagadhara Sweets is a unit of SHAKSHA GROUP LLP.'
export const storeEmail = 'srikanagadharasweets@gmail.com'
export const internationalPhone = '+917603945699'
