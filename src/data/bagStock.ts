import type { CartLine } from '../components/ShoppingOverlays'
import type { Product, Weight } from '../pages/ModulePages'
import { gramsText, weightGrams } from './stockLeft'

type Limited = Pick<Product, 'id' | 'stockLeftGrams'>

/** Grams of one sweet already in the bag, across all its weights. */
export const bagGrams = (cart: CartLine[], productId: number) =>
  cart.reduce((sum, line) => line.product.id === productId ? sum + weightGrams[line.weight] * line.quantity : sum, 0)

/** True when one more pack of this weight would be more than what is left. An unlimited sweet never is. */
export const overStock = (cart: CartLine[], product: Limited, weight: Weight) =>
  typeof product.stockLeftGrams === 'number' && bagGrams(cart, product.id) + weightGrams[weight] > product.stockLeftGrams

/** Why the bag takes no more of a limited sweet. */
export function stockFullText(cart: CartLine[], product: Limited & Pick<Product, 'name'>) {
  const left = product.stockLeftGrams ?? 0
  const held = bagGrams(cart, product.id)
  const only = `Only ${gramsText(left)} of ${product.name} is left`
  return held >= left ? `${only}, and it is already in your bag.` : held ? `${only}. You have ${gramsText(held)} in your bag.` : `${only}.`
}
