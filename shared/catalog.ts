/* =====================================================
   SRI KANAGADHARA SWEETS
   PRODUCT CATALOG — owner's prices of 10 Dec 2026, GST included (Halwa, Sonpapdi, Special Laddoo and Ghee Mysore Pak are still demo)
   ===================================================== */

/* =====================================================
   PRODUCT CATALOG
   ===================================================== */

export const catalogProducts = [
  {
    id: 1,
    name: 'Mysore Pak',
    description: 'A traditional South Indian sweet with a rich, melt-in-your-mouth texture.',
    category: 'Traditional Sweets',
    image: '/products/mysore-pak.webp',
    prices: { '250g': 160, '500g': 300, '1kg': 600 },
  },

  {
    id: 2,
    name: 'Kaju Katli',
    description: 'Smooth and delicate cashew sweets, perfect for every celebration.',
    category: 'Dry Fruit Sweets',
    image: '/products/kaju-katli.webp',
    prices: { '250g': 310, '500g': 600, '1kg': 1200 },
  },

  {
    id: 3,
    name: 'Laddu',
    description: 'Traditional golden laddus made for sweet celebrations.',
    category: 'Traditional Sweets',
    image: '/products/laddu.webp',
    prices: { '250g': 160, '500g': 300, '1kg': 600 },
  },

  {
    id: 4,
    name: 'Baatusha',
    description: 'A classic Indian sweet with delicate flaky layers and a delicious sugar glaze.',
    category: 'Traditional Sweets',
    image: '/products/badusha.webp',
    prices: { '250g': 160, '500g': 300, '1kg': 600 },
  },

  {
    id: 5,
    name: 'Chandrakala',
    description: 'A traditional festive sweet with a rich and delicious filling.',
    category: 'Traditional Sweets',
    image: '/products/chandrakala.webp',
    prices: { '250g': 160, '500g': 300, '1kg': 600 },
  },

  {
    id: 6,
    name: 'Suryakala',
    description: 'A beautifully crafted traditional sweet for special occasions.',
    category: 'Traditional Sweets',
    image: '/products/suryakala.webp',
    prices: { '250g': 160, '500g': 300, '1kg': 600 },
  },

  {
    id: 7,
    name: 'Khoya Samosa',
    description: 'A traditional sweet pastry with a delicious khoya filling.',
    category: 'Milk Sweets',
    image: '/products/khoya-samosa.webp',
    prices: { '250g': 160, '500g': 300, '1kg': 600 },
  },

  {
    id: 8,
    name: 'Milk Cake',
    description: 'A rich and delicious traditional milk-based sweet.',
    category: 'Milk Sweets',
    image: '/products/milk-cake.webp',
    prices: { '250g': 200, '500g': 400, '1kg': 750 },
  },

  {
    id: 9,
    name: 'Kalakand',
    description: 'A soft, delicately textured milk sweet for every occasion.',
    category: 'Milk Sweets',
    image: '/products/kalakand.webp',
    prices: { '250g': 200, '500g': 400, '1kg': 750 },
  },

  {
    id: 10,
    name: 'Halwa',
    description: 'A rich and comforting traditional Indian sweet.',
    category: 'Traditional Sweets',
    image: '/products/halwa.webp',
    prices: { '250g': 160, '500g': 310, '1kg': 600 },
  },

  {
    id: 11,
    name: 'Kaju Roll',
    description: 'An elegant cashew-based sweet with a deliciously smooth texture.',
    category: 'Dry Fruit Sweets',
    image: '/products/kaju-roll.webp',
    prices: { '250g': 310, '500g': 600, '1kg': 1200 },
  },

  {
    id: 12,
    name: 'Makhan Bada',
    description: 'A delightful traditional sweet with a rich, flaky texture.',
    category: 'Traditional Sweets',
    image: '/products/makhan-bada.webp',
    prices: { '250g': 160, '500g': 300, '1kg': 600 },
  },

  {
    id: 13,
    name: 'Sonpapdi',
    description: 'A light and delicate flaky Indian sweet that melts in your mouth.',
    category: 'Traditional Sweets',
    image: '/products/sonpapdi.webp',
    prices: { '250g': 140, '500g': 270, '1kg': 520 },
  },

  {
    id: 14,
    name: 'Special Laddoo',
    description: 'A premium laddoo crafted for memorable celebrations.',
    category: 'Traditional Sweets',
    image: '/products/special-laddoo.webp',
    prices: { '250g': 220, '500g': 430, '1kg': 840 },
  },

  {
    id: 15,
    name: 'Dry Fruit Halwa',
    description: 'A premium halwa enriched with delicious dry fruits.',
    category: 'Dry Fruit Sweets',
    image: '/products/dry-fruit-halwa.webp',
    prices: { '250g': 160, '500g': 300, '1kg': 600 },
  },

  {
    id: 16,
    name: 'Ghee Mysore Pak',
    description: 'Rich and aromatic Mysore Pak with a melt-in-your-mouth texture.',
    category: 'Ghee Sweets',
    image: '/products/ghee-mysore-pak.webp',
    prices: { '250g': 240, '500g': 470, '1kg': 920 },
  },
]


/* =====================================================
   SHOP BY CATEGORY
   Separate Local Images
   ===================================================== */

export const categories = [
  {
    name: 'Traditional Sweets',
    image: '/brand/hero-slide-1.webp',
    route: 'sweets',
  },

  {
    name: 'Milk Sweets',
    image: '/brand/hero-slide-5.webp',
    route: 'sweets',
  },

  {
    name: 'Ghee Sweets',
    image: '/products/ghee-mysore-pak.webp',
    route: 'sweets',
  },

  {
    name: 'Dry Fruit Sweets',
    image: '/products/dry-fruit-halwa.webp',
    route: 'sweets',
  },

  {
    name: 'Gift Boxes',
    image: '/brand/sweetbox.webp',
    route: 'gift-boxes',
  },
]


// Pictures for categories an admin added, until the admin panel can change a category picture.
export const defaultCategoryImages = new Map([['seasonal-fruits', '/brand/seasonal-fruits.webp']])

export const defaultOfferImages: Record<string, string> = {
  'signature-sweets': '/brand/offers/signature-sweets.webp',
  'custom-combo': '/brand/offers/custom-combo.webp',
  'combo-daily-sharing': '/brand/offers/daily-sharing.webp',
  'combo-cashew-classic': '/brand/offers/cashew-classic.webp',
  'combo-festival-family': '/brand/offers/festival-family.webp',
  'combo-premium-celebration': '/brand/offers/premium-celebration.webp',
}

export const starterComboOffers = [
  {
    seedKey: 'combo-daily-sharing',
    title: 'Daily Sharing Combo',
    description: 'Three familiar favourites, packed together for everyday sharing.',
    details: '250g Mysore Pak\n250g Laddu\n250g Baatusha',
    basePricePaise: 49_900,
    discountPercent: 10,
  },
  {
    seedKey: 'combo-cashew-classic',
    title: 'Cashew Classic Combo',
    description: 'A rich cashew favourite paired with melt-in-your-mouth Mysore Pak.',
    details: '250g Kaju Katli\n250g Mysore Pak',
    basePricePaise: 44_900,
    discountPercent: 10,
  },
  {
    seedKey: 'combo-festival-family',
    title: 'Festival Family Combo',
    description: 'A generous trio of traditional sweets for festivals and family visits.',
    details: '500g Mysore Pak\n500g Laddu\n500g Baatusha',
    basePricePaise: 99_900,
    discountPercent: 15,
  },
  {
    seedKey: 'combo-premium-celebration',
    title: 'Premium Celebration Combo',
    description: 'A festive selection featuring cashew, classic and filled sweets.',
    details: '500g Kaju Katli\n500g Mysore Pak\n500g Chandrakala',
    basePricePaise: 129_900,
    discountPercent: 20,
  },
] as const

/* =====================================================
   SIGNATURE SWEETS OFFER — ₹375
   ===================================================== */

// The one live offer (owner, 14 Dec 2026). The database row comes from migration 20261214000200_assorted_sweets_offer;
// this copy feeds the pages built before JavaScript runs.
export const assortedSweetsOffer = {
  title: 'ASSORTED SWEETS',
  description: '1 kg box of sweets of your choice for ₹750. Kaju Katli and Kaju Roll are not included.',
  details: 'Make your own 1 kg box with any of our sweets, mixed as you like. Kaju Katli and Kaju Roll are not included. '
    + 'After you order, call or WhatsApp us with your choice of sweets.',
  price: 750,
}

export const signatureSweetsOffer = {
  title: 'Our Signature Sweets',

  subtitle:
    'Crafted for your sweetest occasions with our premium sweets.',

  price: 375,

  currency: 'INR',

  availability: 'Pre-book your order now',

  contact: '9677209077',

  products: [
    'Chandrakala',
    'Suryakala',
    'Khoya Samosa',
    'Mysore Pak',
    'Milk Cake',
    'Kalakand',
    'Halwa',
    'Kaju Katli',
    'Kaju Roll',
    'Laddu',
    'Makhan Bada',
    'Sonpapdi',
  ],
}


/* =====================================================
   SPECIAL SWEETS
   ===================================================== */

export const specialSweets = [
  {
    name: 'Special Laddoo',
    category: 'Traditional Sweets',
    image: '/products/special-laddoo.webp',
  },

  {
    name: 'Dry Fruit Halwa',
    category: 'Dry Fruit Sweets',
    image: '/products/dry-fruit-halwa.webp',
  },

  {
    name: 'Ghee Mysore Pak',
    category: 'Ghee Sweets',
    image: '/products/ghee-mysore-pak.webp',
  },
]
