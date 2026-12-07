import { cloneElement, useEffect, useId, type ReactElement, type ReactNode } from 'react'
import { watchFormFields } from '../data/formValidation'
import '../styles/forms.css'

type ControlProps = { id?: string; required?: boolean; 'aria-describedby'?: string }

// One labelled control for every form: the label above (a star when the control is required), an optional hint,
// the control (optionally behind a fixed prefix such as +91) and the error line the form checks write into.
export function Field({ label, hint, prefix, className, children }: {
  label: ReactNode
  hint?: ReactNode
  prefix?: ReactNode | null
  className?: string
  children: ReactElement<ControlProps>
}) {
  const generated = useId()
  const id = children.props.id ?? generated
  useEffect(watchFormFields, [])
  const describedBy = [children.props['aria-describedby'], hint && id + '-hint', id + '-error'].filter(Boolean).join(' ')
  const control = cloneElement(children, { id, 'aria-describedby': describedBy })
  return <div className={className ? 'ks-field ' + className : 'ks-field'}>
    <label htmlFor={id}>{label}{children.props.required && <span className="ks-field-star" aria-hidden="true">*</span>}</label>
    {hint && <p id={id + '-hint'} className="ks-field-hint">{hint}</p>}
    {/* A null prefix keeps the row, so the control is not remounted (and keeps its value) when the prefix comes and goes. */}
    {prefix === undefined ? control : <span className="ks-field-row">{prefix && <span className="ks-field-prefix">{prefix}</span>}{control}</span>}
    {/* Left empty here: the form checks fill it, and React never overwrites an element it gave no children. */}
    <p id={id + '-error'} className="ks-field-error" />
  </div>
}

export const RequiredNote = () => <p className="ks-form-note">Fields marked * are required</p>
