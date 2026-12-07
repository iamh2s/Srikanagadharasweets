import { useEffect, useState } from 'react'

// dial: the country's dialling code as digits, when it has a valid one.
export type Country = { name: string; code: string; dial?: string }

let countries: Country[] | undefined
let request: Promise<Country[]> | undefined

// One request for the whole page: the location fields and the phone field share the list (the server caches it for an hour).
export function loadCountries() {
  request ??= fetch('/api/v1/locations/countries')
    .then(response => { if (!response.ok) throw new Error(); return response.json() })
    .then(({ data }) => (countries = Array.isArray(data) ? data : []))
    .catch(() => { request = undefined; return [] })
  return request
}

export function useCountries(enabled = true) {
  const [list, setList] = useState<Country[]>(countries ?? [])
  useEffect(() => {
    if (!enabled) return
    let live = true
    void loadCountries().then(items => { if (live) setList(items) })
    return () => { live = false }
  }, [enabled])
  return enabled ? list : []
}

export const findCountry = (list: Country[], name = '') => list.find(item => item.name.toLowerCase() === name.trim().toLowerCase())
