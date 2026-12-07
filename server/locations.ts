import { Router } from 'express'
import { createRequire } from 'node:module'
import { getPostalCodesOfState, getUnassignedPostalCodesOfCountry } from '@countrystatecity/postalcodes'
import { z } from 'zod'

// The CommonJS build resolves its data directory independently of Prisma's global __dirname.
const { getCitiesOfState, getCountries, getStatesOfCountry } =
  createRequire(import.meta.url)('@countrystatecity/countries') as typeof import('@countrystatecity/countries')

const regionName = z.string().trim().min(1).max(80)
export const locationInput = z.strictObject({
  country: regionName.optional(),
  state: regionName.optional(),
  city: regionName.optional(),
  pincode: z.string().trim().min(1).max(16).optional(),
})

export const orderContactInput = z.strictObject({
  recipient: z.string().trim().min(1).max(120),
  email: z.string().trim().max(254).pipe(z.email()).optional(),
  contact: z.string().regex(/^\+91[6-9]\d{9}$/),
  street: z.string().trim().min(1).max(180),
  country: z.literal('India').optional(),
  state: regionName,
  city: regionName,
  giftMessage: z.string().trim().max(240).optional(),
})

const query = z.strictObject({
  country: z.string().regex(/^[A-Z]{2}$/).optional(),
  state: z.string().regex(/^[A-Z0-9-]{1,12}$/i).optional(),
  city: z.string().trim().max(80).optional(),
  prefix: z.string().trim().max(16).optional(),
})

// The country's dialling code as digits ("+1-684" gives "1684"); left out when it is not a valid 1-4 digit code.
const dialCode = (phonecode = '') => {
  const dial = phonecode.replace(/\D/g, '')
  return /^[1-9]\d{0,3}$/.test(dial) ? { dial } : {}
}

export function locationRoutes() {
  const router = Router()
  router.get('/:level', async (req, res) => {
    const parsed = query.safeParse(req.query)
    if (!parsed.success) return res.set('Cache-Control', 'no-store').status(400).json({
      error: { code: 'INVALID_QUERY', message: 'Invalid location filter.' }, requestId: res.locals.requestId,
    })
    const { country, state, city, prefix } = parsed.data
    res.set('Cache-Control', 'public, max-age=3600')
    if (req.params.level === 'countries') {
      return res.json({ data: (await getCountries()).map(({ name, iso2, phonecode }) => ({ name, code: iso2, ...dialCode(phonecode) })) })
    }
    if (req.params.level === 'states' && country) {
      return res.json({ data: (await getStatesOfCountry(country)).map(({ name, iso2 }) => ({ name, code: iso2 })) })
    }
    if (req.params.level === 'cities' && country) {
      return res.json({ data: [...new Set((await getCitiesOfState(country, state ?? null)).map(({ name }) => name))].sort() })
    }
    if (req.params.level === 'postalcodes' && country && (city || prefix)) {
      const postalCodes = state ? await getPostalCodesOfState(country, state) : await getUnassignedPostalCodesOfCountry(country)
      const term = city?.toLowerCase()
      const codes = postalCodes.filter(row => prefix
        ? row.code.toUpperCase().startsWith(prefix.toUpperCase())
        : row.locality_name?.toLowerCase().includes(term ?? ''))
      return res.json({ data: [...new Set(codes.map(row => row.code))].sort().slice(0, 100) })
    }
    return res.set('Cache-Control', 'no-store').status(404).json({
      error: { code: 'NOT_FOUND', message: 'Location list unavailable.' }, requestId: res.locals.requestId,
    })
  })
  return router
}
