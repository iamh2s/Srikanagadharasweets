import { storeMapUrl } from '../../shared/storeLocation'

// The shop's own Google Maps entry, shown next to its address. 44 px high for a thumb.
export function MapLink() {
  return <a href={storeMapUrl} target="_blank" rel="noopener noreferrer"
    style={{ display: 'inline-flex', alignItems: 'center', justifySelf: 'start', minHeight: 44, textDecoration: 'underline' }}>Find us on Google Maps</a>
}
