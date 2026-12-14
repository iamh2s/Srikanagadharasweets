// Delivery zones by distance from the shop in Ambur (635802): docs/delivery-charges-spec.md. Ids are stored in orders,
// so they never change. Charges and days are data in the DeliveryZone table, set by admins; no amount lives in code.
export const deliveryZoneIds = ['local', 'tamil-nadu', 'south', 'india', 'far'] as const
export type DeliveryZoneId = typeof deliveryZoneIds[number]
// mode is FIXED (preset charge), QUOTE (the shop confirms each order's charge) or CLOSED (docs/delivery-quotes-spec.md §1).
export type DeliveryZoneRow = { id: string, mode: string, chargePaise: number | null, minDays: number | null, maxDays: number | null }
export const deliveryZoneModes = ['FIXED', 'QUOTE', 'CLOSED'] as const

// The admin form's names. The checkout shows the charge and the window instead.
export const deliveryZoneNames: Record<DeliveryZoneId, string> = {
  local: 'Ambur and nearby',
  'tamil-nadu': 'Tamil Nadu and Puducherry',
  south: 'South India',
  india: 'Rest of India',
  far: 'North-East, J&K, Ladakh, Sikkim and islands',
}

// PIN prefixes, 1 to 5 digits; the longest match wins. Changes go through review with deliveryZones.test.mjs.
const prefixes: Record<DeliveryZoneId, string[]> = {
  // Ambur, Pernambut, Vaniyambadi, Alangayam, Jolarpet and the villages around them: the shop's own timed delivery.
  local: ['6357', '6358'],
  // Tamil Nadu, including the rest of 632 and 635, Puducherry (605) and Karaikal (609).
  'tamil-nadu': ['60', '61', '62', '63', '64'],
  // Telangana, Andhra Pradesh, Karnataka, Kerala (with Mahe 673 and Yanam 533).
  south: ['50', '51', '52', '53', '54', '55', '56', '57', '58', '59', '67', '68', '69'],
  india: ['1', '2', '3', '4', '7', '8'],
  // Jammu and Kashmir, Ladakh, Sikkim, Andaman and Nicobar, the North-East, Lakshadweep.
  far: ['18', '19', '737', '744', '78', '79', '68255'],
}
const zoneByPrefix = new Map(deliveryZoneIds.flatMap(zone => prefixes[zone].map(prefix => [prefix, zone] as const)))

export function zoneFor(pincode: string): DeliveryZoneId | undefined {
  if (!/^[1-9]\d{5}$/.test(pincode)) return
  for (let length = 5; length > 0; length--) {
    const zone = zoneByPrefix.get(pincode.slice(0, length))
    if (zone) return zone
  }
}

// Open at a preset charge: FIXED (only FIXED stores a charge) and, outside local delivery, both day counts set too.
export function zoneOpen(zone: Pick<DeliveryZoneRow, 'id' | 'chargePaise' | 'minDays' | 'maxDays'>) {
  return zone.chargePaise !== null && (zone.id === 'local' || (zone.minDays !== null && zone.maxDays !== null))
}
