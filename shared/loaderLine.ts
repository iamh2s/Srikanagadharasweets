// The line the page loader shows while a page opens: on first load, on a browser reload and after a Navbar link.
const lines: [RegExp, string][] = [
  [/^(shop-all|sweets|savouries|gift-boxes|products|search|account\/wishlist)(\/|$)/, 'Fresh sweets for every celebration'],
  [/^special-offers$/, "Today's sweet offers"],
  [/^(our-story|about)$/, 'Some recipes carry memories.'],
  [/^(contact|track-order|faq|shipping|returns|privacy|terms|grievance|bulk-enquiry|bulk-orders|festival-preorders|festival|policies)(\/|$)/, 'We are here to help.'],
  [/^account(\/|$)/, 'Opening your account'],
]

export function loaderLine(path: string, reload = false) {
  if (reload) return 'Please wait'
  const route = path.split(/[?#]/)[0].replace(/^\/+|\/+$/g, '')
  return lines.find(([pattern]) => pattern.test(route))?.[1] ?? 'Welcome to Kanagadhara Sweets'
}
