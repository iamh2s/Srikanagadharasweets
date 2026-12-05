import { regexes } from 'zod'

export function validFormEmail(value: string) {
  return value.length <= 254 && regexes.email.test(value)
}

export function reportFieldError(form: HTMLFormElement, name: string, message: string) {
  const field = form.elements.namedItem(name)
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement)) return
  field.setCustomValidity(message)
  field.addEventListener('input', () => field.setCustomValidity(''), { once: true })
  field.reportValidity()
}
