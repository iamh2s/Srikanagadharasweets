import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { ANNOUNCEMENT_LIMITS } from '../../shared/announcements'
import { Field } from '../components/Field'
import { reportFieldError } from '../data/formValidation'
import { announcementProblem, fetchAdminAnnouncements, saveAnnouncements, type AdminAnnouncements } from '../data/announcementClient'

type Row = { key: number; text: string }

export function AnnouncementsAdmin({ csrfToken }: { csrfToken: string }) {
  const [loaded, setLoaded] = useState<AdminAnnouncements | null>(null)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  // After Reload or Try again the editor is replaced, so focus goes to its first message instead of dropping to the page.
  const [refocus, setRefocus] = useState(false)
  const again = () => { setRefocus(true); setReload(value => value + 1) }
  useEffect(() => {
    const request = new AbortController()
    setLoaded(null)
    setError('')
    fetchAdminAnnouncements(request.signal).then(value => { if (!request.signal.aborted) setLoaded(value) })
      .catch(failure => { if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : 'The announcement bar could not be loaded.') })
    return () => request.abort()
  }, [reload])

  return <section className="ks-admin-panel" aria-labelledby="announcement-bar-title">
    <div className="ks-admin-panel-title"><h2 id="announcement-bar-title">Announcement bar</h2></div>
    {error && <p role="alert">{error}{' '}<button type="button" className="ks-admin-edit" onClick={again}>Try again</button></p>}
    {!loaded && !error && <p role="status">Loading the announcement bar…</p>}
    {loaded && <AnnouncementEditor key={reload} initial={loaded} csrfToken={csrfToken} reload={again} focusFirst={refocus} />}
  </section>
}

/** The messages above the storefront nav: edit, add, remove and reorder, then save them all at once. */
export function AnnouncementEditor({ initial, csrfToken, reload, focusFirst = false }: {
  initial: AdminAnnouncements; csrfToken: string; reload: () => void; focusFirst?: boolean
}) {
  const nextKey = useRef(initial.messages.length)
  const [rows, setRows] = useState<Row[]>(() => initial.messages.map((text, key) => ({ key, text })))
  const [version, setVersion] = useState(initial.version)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [changed, setChanged] = useState(false)
  // Reordering and removing moves or drops the focused button; focus follows the message after React renders.
  const focusNext = useRef(focusFirst ? 'announcement-0' : '')
  useEffect(() => {
    if (focusNext.current) document.getElementById(focusNext.current)?.focus()
    focusNext.current = ''
  })

  function edit(next: Row[], focus = '') {
    setRows(next)
    setNotice('')
    focusNext.current = focus
  }
  function move(index: number, by: -1 | 1) {
    const next = [...rows]
    const [row] = next.splice(index, 1)
    next.splice(index + by, 0, row)
    const end = by < 0 ? index + by === 0 : index + by === next.length - 1
    edit(next, `announcement-${row.key}-${end ? (by < 0 ? 'down' : 'up') : (by < 0 ? 'up' : 'down')}`)
  }
  function remove(index: number) {
    const neighbour = rows[index + 1] ?? rows[index - 1]
    edit(rows.filter((_, at) => at !== index), `announcement-${neighbour.key}`)
  }
  function add() {
    const key = nextKey.current++
    edit([...rows, { key, text: '' }], `announcement-${key}`)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const form = event.currentTarget
    for (const row of rows) {
      const problem = announcementProblem(row.text)
      if (problem) return reportFieldError(form, `announcement-${row.key}`, problem)
    }
    setSaving(true)
    setNotice('')
    setError('')
    try {
      const saved = await saveAnnouncements(rows.map(row => row.text.trim()), version, csrfToken)
      if (saved === 'changed') return setChanged(true)
      setRows(saved.messages.map(text => ({ key: nextKey.current++, text })))
      setVersion(saved.version)
      setNotice('Saved. Customers see the new messages within a minute.')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The announcement bar could not be saved.')
    } finally { setSaving(false) }
  }

  const busy = saving || changed
  return <form className="ks-form ks-admin-announcements" onSubmit={event => void submit(event)}>
    <p className="ks-field-hint">Shown on every page, in this order. The first message is bold.</p>
    <ol>
      {rows.map((row, index) => <li key={row.key}>
        <Field label={`Message ${index + 1}`} hint={`${[...row.text.trim()].length} / ${ANNOUNCEMENT_LIMITS.maxLength} characters`}>
          <input id={`announcement-${row.key}`} name={`announcement-${row.key}`} required autoComplete="off" value={row.text} disabled={busy}
            onChange={event => edit(rows.map(item => item.key === row.key ? { ...item, text: event.target.value } : item))} />
        </Field>
        <div className="ks-admin-record-actions">
          <button type="button" className="ks-admin-edit" id={`announcement-${row.key}-up`} disabled={busy || index === 0}
            onClick={() => move(index, -1)}><ArrowUp size={14} aria-hidden="true" />Move up<span className="sr-only">: message {index + 1}</span></button>
          <button type="button" className="ks-admin-edit" id={`announcement-${row.key}-down`} disabled={busy || index === rows.length - 1}
            onClick={() => move(index, 1)}><ArrowDown size={14} aria-hidden="true" />Move down<span className="sr-only">: message {index + 1}</span></button>
          <button type="button" className="ks-admin-edit ks-admin-remove" disabled={busy || rows.length === 1}
            onClick={() => remove(index)}><Trash2 size={14} aria-hidden="true" />Remove<span className="sr-only">: message {index + 1}</span></button>
        </div>
      </li>)}
    </ol>
    <div className="ks-admin-record-actions">
      <button type="button" className="ks-admin-edit" id="announcement-add" disabled={busy || rows.length >= ANNOUNCEMENT_LIMITS.maxMessages} onClick={add}>
        <Plus size={14} aria-hidden="true" />Add message</button>
      <button type="submit" className="ks-admin-primary" disabled={busy} aria-busy={saving}>{saving ? 'Saving…' : 'Save'}</button>
    </div>
    <p className="ks-admin-status" role="status">{notice}</p>
    {changed && <p role="alert">Someone else changed the announcement bar after you opened it, so nothing was saved. Reload to see their messages, then make your changes again.{' '}
      <button type="button" className="ks-admin-edit" onClick={reload}>Reload</button></p>}
    {error && <p role="alert">{error}</p>}
  </form>
}
