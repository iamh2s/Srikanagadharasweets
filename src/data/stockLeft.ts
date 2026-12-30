import type { Weight } from '../pages/ModulePages'

export const weightGrams: Record<Weight, number> = { '250g': 250, '500g': 500, '1kg': 1000 }

// Under 1000 g in grams; otherwise kg with at most one decimal ("3.5 kg", "1 kg").
export const gramsText = (grams: number) => grams < 1000 ? `${grams} g` : `${Number((grams / 1000).toFixed(1))} kg`

/** "1 kg left" while some stock is left (no "Only": no false hurry); nothing when it is not limited (null) or gone (0, the button says Out of stock). */
export const stockLeftLabel = (grams: unknown) => typeof grams === 'number' && grams > 0 ? `${gramsText(grams)} left` : null

/** The manual box: an amount in kg or g as whole grams, or null when it is not a number above one gram. */
export function manualGrams(amount: string, unit: 'kg' | 'g') {
  const typed = amount.trim()
  const value = typed === '' ? NaN : Number(typed)
  const grams = Math.round(unit === 'kg' ? value * 1000 : value)
  return Number.isSafeInteger(grams) && grams >= 1 ? grams : null
}
