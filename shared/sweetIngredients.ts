// What is in each sweet, by its slug, in the owner's own words (30 Dec 2026). It is not a checked packet label, so never call it
// verified, and never write "free from". The owner tells us before a recipe changes.
const facts: Partial<Record<string, [ingredients: string, contains: string]>> = {
  baatusha: ['wheat flour (maida), sugar, sunflower oil, a little ghee', 'wheat, milk'],
  chandrakala: ['wheat flour (maida), sugar, sunflower oil, a little ghee, khoya, cashew', 'wheat, milk, nuts'],
  'dry-fruit-halwa': ['wheat, corn flour, sugar, sunflower oil, a little ghee, cashew, almond, pista', 'wheat, milk, nuts'],
  'ghee-mysore-pak': ['gram flour, sugar, ghee', 'milk'],
  halwa: ['wheat, corn flour, sugar, sunflower oil, a little ghee', 'wheat, milk'],
  'kaju-katli': ['cashew, sugar, sunflower oil, a little ghee, silver leaf', 'nuts, milk'],
  'kaju-roll': ['cashew, sugar, sunflower oil, a little ghee, silver leaf', 'nuts, milk'],
  kalakand: ['milk, sugar, sunflower oil, a little ghee', 'milk'],
  'khoya-samosa': ['wheat flour (maida), sugar, sunflower oil, a little ghee, khoya, cashew', 'wheat, milk, nuts'],
  laddu: ['gram flour, sugar, sunflower oil, a little ghee', 'milk'],
  'makhan-bada': ['wheat flour (maida), sugar, sunflower oil, a little ghee', 'wheat, milk'],
  'milk-cake': ['milk, sugar, sunflower oil, a little ghee', 'milk'],
  'mysore-pak': ['gram flour, sugar, sunflower oil, a little ghee', 'milk'],
  sonpapdi: ['gram flour, wheat flour (maida), sugar, sunflower oil, a little ghee', 'wheat, milk'],
  'special-laddoo': ['gram flour, sugar, ghee, a little cashew', 'nuts, milk'],
  suryakala: ['wheat flour (maida), sugar, sunflower oil, a little ghee, khoya, cashew', 'wheat, milk, nuts'],
}
export const kitchenLine = 'All our sweets are made in the same kitchen, so any sweet may have small traces of nuts, milk and wheat.'
// Ghee Sweets also lists every sweet made only with ghee, whatever its own category is (2 Jan 2027).
export function alsoListedIn(category: string, sweet: string) {
  const ingredients = facts[sweet]?.[0] ?? ''
  return category === 'ghee-sweets' && ingredients.includes('ghee') && !ingredients.includes('oil')
}
const ask = 'Please confirm dietary requirements with the shop before ordering.'

// The paragraphs of the box on a sweet's page. A sweet added later in the admin has no list yet, and its box says so.
export function ingredientLines(slug: string) {
  const fact = facts[slug]
  return fact ? [`Ingredients: ${fact[0]}.`, `Contains: ${fact[1]}.`, kitchenLine, ask] : ['Verified label information is pending for this product. ' + ask]
}
