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

export const FREE_SHIPPING_THRESHOLD_INR = 999
export const announcementMessages = [
  `Free Shipping on Orders Above ₹${FREE_SHIPPING_THRESHOLD_INR}`,
  'Freshly Made in Small Batches',
  'Authentic Traditional Recipes',
  'Sweets, Savouries & Gift Boxes',
  'Thoughtfully Packed for Every Occasion',
  'A Little Taste of Tradition in Every Bite',
]

export const collections: Collection[] = [
  {
    title: 'Festival Specials',
    subtitle: 'Make every celebration a little sweeter.',
    image: '/brand/homecelebration1.webp',
    className: 'collection-festival',
    link: 'Sweets',
  },
  {
    title: 'Gifts from the heart',
    subtitle: 'Thoughtful boxes, filled with joy.',
    image: '/brand/giftbox.webp',
    className: 'collection-gifts',
    link: 'Gift Boxes',
  },
  {
    title: 'Everyday little joys',
    subtitle: 'A familiar favourite for any day.',
    image: '/products/laddu.webp',
    className: 'collection-everyday',
    link: 'Shop All',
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
