import { regexes } from 'zod'

export function validFormEmail(value: string) {
  return value.length <= 254 && regexes.email.test(value)
}

type Control = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
// A control marked data-unchecked (the country picker's search box) is not a field of the form: no checks, no messages.
const isControl = (node: unknown): node is Control =>
  (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement) && !node.hasAttribute('data-unchecked')

// What the message needs to know about a field. own: a customer's own details ("your email"), not an admin record.
export type FieldFacts = {
  label: string; type: string; value: string; minLength: number; maxLength: number
  min: string; max: string; step: string; own: boolean; message: string; missing?: string; error?: string
}

const day = (value: string) => new Date(value + 'T00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })

// The text under a field for what the browser's constraint check found; the rules stay the field's own attributes.
export function validityMessage(validity: Partial<ValidityState>, f: FieldFacts) {
  const name = (f.own ? 'your ' : '') + (/^[A-Z][a-z]/.test(f.label) ? f.label[0].toLowerCase() + f.label.slice(1) : f.label)
  const date = f.type === 'date'
  const shown = (value: string) => (date ? day(value) : value)
  if (validity.customError) return f.message
  if (validity.valueMissing) return f.missing ?? (f.type === 'checkbox' ? 'Tick this box to continue' : (f.type.startsWith('select') ? 'Choose ' : 'Enter ') + name)
  if (validity.typeMismatch) return f.type === 'email' ? 'Enter an email address like name@example.com'
    : f.type === 'url' ? 'Enter a web address that starts with https://' : f.message
  if (validity.patternMismatch) return f.error ?? 'Check the format of ' + name
  if (validity.tooShort) return `Use at least ${f.minLength} characters (you have ${f.value.length})`
  if (validity.tooLong) return `Use ${f.maxLength} characters or fewer`
  if (validity.badInput && f.type === 'number') return 'Enter a number'
  if (validity.rangeUnderflow || validity.rangeOverflow) {
    if (f.min && f.max) return `${date ? 'Choose a date' : 'Enter a number'} from ${shown(f.min)} to ${shown(f.max)}`
    if (validity.rangeUnderflow) return date ? 'Choose a date from ' + shown(f.min) : `Enter ${f.min} or more`
    return date ? 'Choose a date up to ' + shown(f.max) : `Enter ${f.max} or less`
  }
  if (validity.stepMismatch) return !f.step || f.step === '1' ? 'Enter a whole number' : 'Use steps of ' + f.step
  return f.message
}

function facts(field: Control): FieldFacts {
  const text = (field.labels?.[0]?.textContent ?? field.getAttribute('aria-label') ?? field.name).replace(/\*\s*$/, '').trim()
  const lengths = field instanceof HTMLSelectElement ? { minLength: -1, maxLength: -1 } : field
  return {
    label: text, type: field.type, value: field.value, minLength: lengths.minLength, maxLength: lengths.maxLength,
    min: field.getAttribute('min') ?? '', max: field.getAttribute('max') ?? '', step: field.getAttribute('step') ?? '',
    own: !field.closest('.ks-admin, .gd-app'), message: field.validationMessage,
    missing: field.dataset.missing, error: field.dataset.error ?? (field.title || undefined),
  }
}

// Writes the field's message into its error line and sets aria-invalid; settled (on blur) also marks a filled valid field.
// Returns false for a control outside a Field, which keeps the browser's own bubble.
function check(field: Control, settled: boolean) {
  const box = field.closest<HTMLElement>('.ks-field')
  const line = box?.querySelector<HTMLElement>(':scope > .ks-field-error')
  if (!box || !line) return false
  const message = field.validity.valid ? '' : validityMessage(field.validity, facts(field))
  line.textContent = message
  if (message) field.setAttribute('aria-invalid', 'true')
  else field.removeAttribute('aria-invalid')
  box.toggleAttribute('data-valid', !message && field.willValidate && Boolean(field.value) && (settled || box.hasAttribute('data-valid')))
  return true
}

let watching = false
const typedIn = new WeakSet<Control>()
const reporting = new WeakSet<HTMLFormElement>()

// One set of listeners for every Field on the page. The browser still runs its constraint check on submit and on
// reportValidity(); each "invalid" it fires is turned from a bubble into the text under the field, and the first
// invalid field of the form takes focus. Nothing the visitor typed is cleared.
export function watchFormFields() {
  if (watching) return
  watching = true
  document.addEventListener('invalid', event => {
    const field = event.target
    if (!isControl(field) || !check(field, false)) return
    event.preventDefault()
    const form = field.form
    if (!form || reporting.has(form)) return
    // "invalid" fires in document order, so the first one of a check is the first invalid field.
    reporting.add(form)
    field.focus()
    setTimeout(() => reporting.delete(form))
  }, true)
  // Re-check while a message shows, so it goes as soon as the value is right; a fresh field is not nagged mid-typing.
  document.addEventListener('input', event => {
    const field = event.target
    if (!isControl(field)) return
    typedIn.add(field)
    if (field.getAttribute('aria-invalid') === 'true') check(field, false)
  })
  document.addEventListener('focusout', event => {
    const field = event.target
    if (isControl(field) && (typedIn.has(field) || field.value || field.hasAttribute('aria-invalid'))) check(field, true)
  })
  // A form cleared after sending starts fresh: no messages and no valid marks.
  document.addEventListener('reset', event => {
    if (!(event.target instanceof HTMLFormElement)) return
    for (const box of event.target.querySelectorAll('.ks-field')) {
      box.removeAttribute('data-valid')
      box.querySelector(':scope > .ks-field-error')?.replaceChildren()
      box.querySelector('[aria-invalid]')?.removeAttribute('aria-invalid')
    }
  })
}

// A server or script finding on one field, shown in the same error line (or the browser bubble outside a Field).
export function reportFieldError(form: HTMLFormElement, name: string, message: string) {
  const field = form.elements.namedItem(name)
  if (!isControl(field)) return
  field.setCustomValidity(message)
  field.addEventListener('input', () => field.setCustomValidity(''), { once: true })
  field.reportValidity()
}
