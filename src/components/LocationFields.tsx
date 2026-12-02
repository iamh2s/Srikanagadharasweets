import { useEffect, useId, useState } from 'react'

export type LocationValues = { country: string; state: string; city: string; pincode: string }
const emptyLocation: LocationValues = { country: '', state: '', city: '', pincode: '' }
type Region = { name: string; code: string }

function useOptions<T>(path: string, enabled = true) {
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
  const countries = useOptions<Region>('countries', !checkout)
  const country = checkout ? 'IN' : countries.find(item => item.name.toLowerCase() === fields.country.trim().toLowerCase())?.code ?? ''
  const states = useOptions<Region>('states?country=' + country, Boolean(country))
  const state = states.find(item => item.name.toLowerCase() === fields.state.trim().toLowerCase())?.code
  const scope = new URLSearchParams({ country, ...(state && { state }) })
  const cities = useOptions<string>('cities?' + scope, Boolean(country && (!fields.state || state)))
  const postalQuery = new URLSearchParams(scope)
  postalQuery.set('city', fields.city)
  postalQuery.set('prefix', fields.pincode)
  const postcodes = useOptions<string>('postalcodes?' + postalQuery,
    Boolean(country && (!fields.state || state) && (fields.city.trim() || fields.pincode.trim().length >= 2)))

  function field(key: keyof LocationValues, label: string, autoComplete: string, options: string[]) {
    const pin = key === 'pincode'
    return <label>{label}
      <input name={key} autoComplete={autoComplete} list={id + key} value={fields[key]}
        required={checkout} maxLength={pin ? (checkout ? 6 : 16) : 80}
        readOnly={checkout && key === 'country'}
        inputMode={pin && checkout ? 'numeric' : undefined}
        pattern={pin && checkout ? '[1-9][0-9]{5}' : checkout ? '.*\\S.*' : undefined}
        onChange={event => setFields({ ...fields, [key]: event.target.value,
          ...(key === 'country' && { state: '', city: '', pincode: '' }),
          ...(key === 'state' && { city: '', pincode: '' }),
          ...(key === 'city' && { pincode: '' }),
        })} />
      <datalist id={id + key}>{options.map(option => <option key={option} value={option} />)}</datalist>
    </label>
  }

  return <div className={className}>
    {field('country', checkout ? 'Delivery country' : 'Country (optional)', 'country-name', countries.map(item => item.name))}
    {field('state', checkout ? 'State or union territory' : 'State or region (optional)', 'address-level1', states.map(item => item.name))}
    {field('city', checkout ? 'Town or city' : 'Town or city (optional)', 'address-level2', cities)}
    {field('pincode', checkout ? 'PIN code' : 'Postal code (optional)', 'postal-code', postcodes)}
  </div>
}
