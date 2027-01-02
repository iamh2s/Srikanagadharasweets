const wholeOfferPrice = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 })
const fractionalOfferPrice = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' })

export function formatOfferPrice(paise: number) {
  return (paise % 100 === 0 ? wholeOfferPrice : fractionalOfferPrice).format(paise / 100)
}
