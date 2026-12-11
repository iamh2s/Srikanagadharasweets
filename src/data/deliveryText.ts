// Delivery dates from the server are calendar days (YYYY-MM-DD), shown in words, for example 15 December 2026.
const longDate = new Intl.DateTimeFormat('en-IN', { dateStyle: 'long', timeZone: 'UTC' })
export const deliveryDate = (date: string) => longDate.format(new Date(date + 'T00:00:00Z'))

/** When a dispatched order is expected: "on 15 December 2026" or "between 15 December 2026 and 18 December 2026". */
export const arrivalWindow = (from: string, to: string) =>
  from === to ? `on ${deliveryDate(from)}` : `between ${deliveryDate(from)} and ${deliveryDate(to)}`
