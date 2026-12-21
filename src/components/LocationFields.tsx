import { useEffect, useId, useState } from 'react'
import { Field } from './Field'
import { isIndia } from './PhoneField'
import { findCountry, useCountries, type Country } from '../data/countries'
import { cleanPincode } from '../data/numberInput'

export type LocationValues = { country: string; state: string; city: string; pincode: string }
const emptyLocation: LocationValues = { country: '', state: '', city: '', pincode: '' }

// A country picked on the phone button becomes the Country box: its list name, with state, city and PIN cleared as a Country
// change clears them. Picking the box's own country again keeps them and only fixes the spelling.
export const placeAfterPick = (place: LocationValues, country: { name: string }): LocationValues =>
  place.country.trim().toLowerCase() === country.name.toLowerCase() ? { ...place, country: country.name } : { ...emptyLocation, country: country.name }

// The Country box shows the list's spelling ("India", not "india") once it names a country; anything else stays as typed.
export function listSpelling(place: LocationValues, list: Country[]) {
  const match = findCountry(list, place.country)
  return match && match.name !== place.country ? { ...place, country: match.name } : place
}
type Region = { name: string; code: string }

export function useOptions<T>(path: string, enabled = true) {
  const [result, setResult] = useState<{ path: string; items: T[] }>()
  useEffect(() => {
    if (!enabled) return
    const request = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch('/api/v1/locations/' + path, { signal: request.signal })
        if (response.ok) {
          const { data } = await response.json()
          if (!request.signal.aborted && Array.isArray(data)) setResult({ path, items: data })
        }
      } catch { /* Manual entry is available. */ }
    }, 250)
    return () => { clearTimeout(timer); request.abort() }
  }, [path, enabled])
  return enabled && result?.path === path ? result.items : []
}

export function submittedLocation(values: FormData) {
  return Object.fromEntries(Object.keys(emptyLocation).flatMap(key => {
    const value = String(values.get(key) ?? '').trim()
    return value ? [[key, value]] : []
  })) as Partial<LocationValues>
}

export function LocationFields({ value, change, checkout = false, className }: {
  value?: LocationValues
  change?: (location: LocationValues) => void
  checkout?: boolean
  className?: string
}) {
  const [local, setLocal] = useState(emptyLocation)
  const fields = value ?? local
  const setFields = change ?? setLocal
  const id = useId()
  const countries = useCountries(!checkout)
  const country = checkout ? 'IN' : findCountry(countries, fields.country)?.code ?? ''
  const states = useOptions<Region>('states?country=' + country, Boolean(country))
  const state = states.find(item => item.name.toLowerCase() === fields.state.trim().toLowerCase())?.code
  const scope = new URLSearchParams({ country, ...(state && { state }) })
  const cities = useOptions<string>('cities?' + scope, Boolean(country && (!fields.state || state)))
  const postalQuery = new URLSearchParams(scope)
  postalQuery.set('city', fields.city)
  postalQuery.set('prefix', fields.pincode)
  const postcodes = useOptions<string>('postalcodes?' + postalQuery,
    Boolean(country && (!fields.state || state) && (fields.city.trim() || fields.pincode.trim().length >= 2)))

  // The list spelling ("India", not "india") on leaving the Country box and when Enter submits from it: the form reads the box's
  // own value, so it is set here as well as in the state.
  function fixSpelling(input: HTMLInputElement) {
    const next = listSpelling(fields, countries)
    if (next === fields) return
    input.value = next.country
    setFields(next)
  }

  function field(key: keyof LocationValues, label: string, autoComplete: string, options: string[]) {
    const pin = key === 'pincode'
    return <>
      <Field label={label} hint={pin && checkout ? '6 digits' : undefined}>
        <input name={key} autoComplete={autoComplete} list={id + key} value={fields[key]}
          required={checkout} maxLength={pin ? 16 : 80}
          readOnly={checkout && key === 'country'}
          onBlur={key === 'country' && !checkout ? () => setFields(listSpelling(fields, countries)) : undefined}
          onKeyDown={key === 'country' && !checkout ? event => { if (event.key === 'Enter') fixSpelling(event.currentTarget) } : undefined}
          inputMode={pin && (checkout || india) ? 'numeric' : undefined}
          placeholder={pin && india ? '600001' : undefined}
          pattern={pin && checkout ? '[1-9][0-9]{5}' : checkout ? '.*\\S.*' : undefined}
          data-error={pin ? 'Enter a 6-digit PIN code' : 'Enter your ' + label.toLowerCase()}
          onChange={event => setFields({ ...fields, [key]: pin ? cleanPincode(event.target.value, india) : event.target.value,
            ...(key === 'country' && { state: '', city: '', pincode: '' }),
            ...(key === 'state' && { city: '', pincode: '' }),
            ...(key === 'city' && { pincode: '' }),
          })} />
      </Field>
      <datalist id={id + key}>{options.map(option => <option key={option} value={option} />)}</datalist>
    </>
  }

  const india = checkout || isIndia(fields.country)
  return <div className={className}>
    {field('country', checkout ? 'Delivery country' : 'Country', 'country-name', countries.map(item => item.name))}
    {field('state', checkout ? 'State or union territory' : 'State or region', 'address-level1', states.map(item => item.name))}
    {field('city', 'Town or city', 'address-level2', cities)}
    {field('pincode', india ? 'PIN code' : 'Postal code', 'postal-code', postcodes)}
  </div>
}
