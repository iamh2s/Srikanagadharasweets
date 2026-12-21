import { useId } from 'react'
import { Field } from './Field'
import { useOptions } from './LocationFields'
import { cleanPincode } from '../data/numberInput'

export const addressLabels = ['Home', 'Friends', 'Work', 'Other'] as const
export type AddressLabel = typeof addressLabels[number]
export const isAddressLabel = (value: unknown): value is AddressLabel => addressLabels.includes(value as AddressLabel)

// The server takes one street line (180 characters): the house or building, then the area.
export const composeStreet = (house: string, area: string) => [house, area].map(part => part.trim()).filter(Boolean).join(', ')
export const streetTooLong = (house: string, area: string) => composeStreet(house, area).length > 180

type Place = { pin: string; street: string; city: string; state: string }

// Pincode first (the delivery zone reads it), then house, area, city and state. India only: the server takes no other country.
export function AddressBlock({ value, area, change, changeArea }: {
  value: Place; area: string; change: (place: Place) => void; changeArea: (area: string) => void
}) {
  const id = useId()
  const states = useOptions<{ name: string }>('states?country=IN')
  return <>
    <Field label="Pincode">
      {/* maxLength leaves room for a pasted "600 001": the browser cuts a paste before onChange, and onChange keeps six digits. */}
      <input name="pincode" autoComplete="postal-code" inputMode="numeric" placeholder="600001" required maxLength={12} pattern="[1-9][0-9]{5}"
        data-error="Enter a 6-digit PIN code" value={value.pin} onChange={e => change({ ...value, pin: cleanPincode(e.target.value, true) })} />
    </Field>
    <Field label="House No / Building">
      <input name="street" autoComplete="street-address" required maxLength={100} pattern=".*\S.*"
        data-error="Enter your house number or building" value={value.street} onChange={e => change({ ...value, street: e.target.value })} />
    </Field>
    <Field label="Area / Locality">
      <input name="area" autoComplete="address-line2" maxLength={78} value={area} onChange={e => changeArea(e.target.value)} />
    </Field>
    <div className="ks-form-pair">
      <Field label="City">
        <input name="city" autoComplete="address-level2" required maxLength={80} pattern=".*\S.*"
          data-error="Enter your city" value={value.city} onChange={e => change({ ...value, city: e.target.value })} />
      </Field>
      <Field label="State">
        <input name="state" autoComplete="address-level1" list={id + 'states'} required maxLength={80} pattern=".*\S.*"
          data-error="Enter your state" value={value.state} onChange={e => change({ ...value, state: e.target.value })} />
      </Field>
    </div>
    <datalist id={id + 'states'}>{states.map(state => <option key={state.name} value={state.name} />)}</datalist>
  </>
}

// Optional chips: pressing the chosen one again clears it.
export function SaveAs({ value, change }: { value: AddressLabel | ''; change: (label: AddressLabel | '') => void }) {
  return <fieldset className="cc-save-as">
    <legend>Save as</legend>
    <div className="cc-chips">{addressLabels.map(label =>
      <label key={label} className="cc-chip"><input type="radio" name="address-label" value={label} checked={value === label}
        onChange={() => change(label)} onClick={() => value === label && change('')} /><span>{label}</span></label>)}</div>
  </fieldset>
}
