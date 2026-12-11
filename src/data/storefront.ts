import type { Collection, Product } from '../pages/ModulePages'

import { categories, catalogProducts } from '../../shared/catalog'

import { categoryShopPath, type CatalogCategory } from './catalogClient'

export { categories }

export function getShopLinks(catalogCategories: CatalogCategory[]) {
  return [
    { label: 'Shop all', route: 'shop-all#catalog', href: '/shop-all#catalog' },
    ...catalogCategories.map(category => {
      const route = categoryShopPath(category) + (category.route === 'gift-boxes' ? '' : '#catalog')
      return { label: category.name, route, href: '/' + route }
    }),
  ]
}
export const products: Product[] = catalogProducts

export const enquirySweets = [
  { name: 'Special Laddoo', category: 'Traditional Sweets' },
  { name: 'Dry Fruit Halwa', category: 'Dry Fruit Sweets' },
  { name: 'Ghee Mysore Pak', category: 'Ghee Sweets' },
]

// The gift boxes page takes its picture from here.
export const collections: Collection[] = [
  {
    title: 'Gifts from the heart',
    subtitle: 'Thoughtful boxes, filled with joy.',
    image: '/brand/giftbox.webp',
    className: 'collection-gifts',
    link: 'Gift Boxes',
  },
]

const originalCraftStories = [
  {
    title: 'Fresh Jalebi, Made by Hand',
    caption: 'Tradition in Every Swirl',
    image: '/brand/jalebi-maker.webp',
  },
  {
    title: 'Traditional Kaju Katli',
    caption: 'Precision in Every Piece',
    image: '/brand/kaju-katli-maker.webp',
  },
  {
    title: 'Handmade Motichoor Laddus',
    caption: 'Handcrafted with Love',
    image: '/brand/laddu-maker.webp',
  },
  {
    title: 'Authentic Mysore Pak',
    caption: 'A Sweet Legacy',
    image: '/brand/mysorepak-maker.webp',
  },
  {
    title: 'Delicious Milk Peda',
    caption: 'A Taste of Tradition',
    image: '/brand/milk.webp',
  },
]

// Repeat all 6 cards 5 times = 30 cards
export const craftStories = Array.from(
  { length: 5 },
  () => originalCraftStories
).flat()


export const formatPrice = (amount: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(amount)
