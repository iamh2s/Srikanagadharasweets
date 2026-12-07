import { useEffect, useRef, useState, type FormEvent } from 'react'
import { UserRound } from 'lucide-react'
import AdminAvatar from '../components/AdminAvatar'
import { Field, RequiredNote } from '../components/Field'

type Status = 'Active' | 'Pending' | 'Expired' | 'Revoked'
type Entry = {
  id: string
  kind: 'account' | 'invitation'
  status: Status
  email: string | null
  name?: string
  photoUrl?: string
  role: 'Owner' | 'Super Admin'
  protected?: boolean
  addedBy: string
  createdAt: string
  expiresAt?: string
  lastLoginAt?: string | null
}
type AccessList = {
  canManage: boolean
  accounts: Entry[]
  invitations: Entry[]
  audit: { id: string; action: string; actor: string; subject?: string; occurredAt: string }[]
}
type Selection = { action: 'invite'; email: string } | { action: 'revoke' | 'restore'; entry: Entry }
const path = '/api/v1/admin/administrators'
const dates = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })
const statuses = ['Active', 'Pending', 'Expired', 'Revoked'] as const

export function SuperAdminManagement({ csrfToken, signOut }: { csrfToken: string; signOut: () => void }) {
  const [access, setAccess] = useState<AccessList | null>(null)
  const [reload, setReload] = useState(0)
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('All')
  const [adding, setAdding] = useState(false)
  const [email, setEmail] = useState('')
  const [pending, setPending] = useState(false)
  const [reauth, setReauth] = useState(false)
  const [notice, setNotice] = useState('')
  const noticeLine = useRef<HTMLParagraphElement>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    const request = new AbortController()
    fetch(path, { signal: request.signal, cache: 'no-store' }).then(async response => {
      if (!response.ok) throw new Error('Administrator accounts are unavailable.')
      const { data } = await response.json()
      if (!request.signal.aborted) setAccess(data)
    }).catch(() => { if (!request.signal.aborted) setError('Administrator accounts are unavailable.') })
    return () => request.abort()
  }, [reload])

  async function change(selection: Selection) {
    if (pending) return
    const target = selection.action === 'invite' ? selection.email : selection.entry.email ?? selection.entry.name
    const prompt = selection.action === 'invite' ? 'Invite ' + target + ' as a Super Admin?'
      : selection.action === 'revoke' ? 'Revoke administrator access for ' + target + '?'
        : selection.entry.kind === 'invitation' ? 'Reissue the invitation for ' + target + '?' : 'Restore administrator access for ' + target + '?'
    if (!window.confirm(prompt)) return
    setPending(true)
    setReauth(false)
    setError('')
    setNotice('')
    const inviting = selection.action === 'invite'
    try {
      const response = await fetch(inviting ? path : path + '/' + selection.entry.kind + '/' + encodeURIComponent(selection.entry.id), {
        method: inviting ? 'POST' : 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-SKS-Auth': '1', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify(inviting ? { email: selection.email } : { action: selection.action }),
      })
      if (response.status !== (inviting ? 201 : 204)) {
        const problem = await response.json().catch(() => null)
        setReauth(problem?.error?.code === 'RECENT_ADMIN_AUTH_REQUIRED')
        throw new Error(problem?.error?.message ?? 'The administrator change could not be saved.')
      }
      if (inviting) {
        setEmail('')
        setAdding(false)
        setNotice('Invitation saved. The recipient can accept it by signing in with Google on the admin page.')
        // The form closes; the result takes focus so keyboard users keep their place.
        requestAnimationFrame(() => noticeLine.current?.focus())
      } else {
        setNotice(selection.action === 'revoke' ? 'Access revoked.' : selection.entry.kind === 'invitation' ? 'Invitation reissued.' : 'Access restored.')
      }
      setReload(value => value + 1)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The administrator change could not be saved.')
    } finally { setPending(false) }
  }

  function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void change({ action: 'invite', email: email.trim() })
  }

  const canManage = access?.canManage === true
  const term = query.trim().toLowerCase()
  const filtered = [...(access?.accounts ?? []), ...(access?.invitations ?? [])].filter(entry =>
    (status === 'All' || entry.status === status) &&
    [entry.name, entry.email].some(value => (value ?? '').toLowerCase().includes(term)))

  return <>
    <section className="ks-admin-panel">
      <div className="ks-admin-panel-title">
        <h2>Administrators and invitations</h2>
        {canManage && <button type="button" className="ks-admin-primary" disabled={pending} onClick={() => setAdding(value => !value)} aria-expanded={adding}>
          {adding ? 'Close invitation form' : 'Add Super Admin'}
        </button>}
      </div>
      {access && !canManage && <p className="ks-admin-empty">Only the store owner can invite, revoke or restore administrators.</p>}
      {canManage && adding && <form className="ks-form ks-admin-invite" onSubmit={invite}>
        <RequiredNote />
        <Field label="Gmail address">
          <input name="admin-email" type="email" autoComplete="off" maxLength={254} required placeholder="name@gmail.com"
            value={email} onChange={event => setEmail(event.target.value)} disabled={pending} />
        </Field>
        <button className="ks-admin-primary" type="submit" disabled={pending} aria-busy={pending}>{pending ? 'Inviting…' : 'Invite Super Admin'}</button>
      </form>}
      <p className="ks-admin-status" role="status" ref={noticeLine} tabIndex={-1}>{notice}</p>
      {error && <div className="ks-admin-tools">
        <p role="alert">{error}</p>
        {reauth ? <button className="ks-admin-edit" type="button" onClick={signOut}>Sign in again</button>
          : !access && <button className="ks-admin-edit" type="button" onClick={() => { setError(''); setReload(value => value + 1) }}>Retry</button>}
      </div>}
      <div className="ks-admin-tools">
        <label>Search administrators<input className="ks-control" name="admin-search" type="search" value={query} onChange={event => setQuery(event.target.value)} /></label>
        <label>Status<select className="ks-control" name="admin-access-status" value={status} onChange={event => setStatus(event.target.value)}>
          <option value="All">All statuses</option>{statuses.map(value => <option key={value}>{value}</option>)}
        </select></label>
      </div>
      {!access && !error && <p className="ks-admin-empty" role="status">Loading administrator accounts…</p>}
      {access && !filtered.length && <p className="ks-admin-empty">No administrators or invitations match these filters.</p>}
      {filtered.map(entry => <article key={entry.kind + entry.id} className="ks-admin-row ks-admin-access-row">
        <div>
          <AdminAvatar photoUrl={entry.photoUrl} size={36}><UserRound size={17} aria-hidden="true" /></AdminAvatar>
          <h3>{entry.name || entry.email}</h3>
          {entry.name && entry.email && entry.name !== entry.email && <p>{entry.email}</p>}
          <p>{entry.role} · {entry.status}</p>
          <dl className="ks-admin-order-details">
            <dt>Added by</dt><dd>{entry.addedBy}</dd>
            <dt>Created</dt><dd>{dates.format(new Date(entry.createdAt))}</dd>
            {entry.kind === 'account' && <><dt>Last login</dt><dd>{entry.lastLoginAt ? dates.format(new Date(entry.lastLoginAt)) : 'No sign-in recorded'}</dd></>}
            {entry.expiresAt && <><dt>Expires</dt><dd>{dates.format(new Date(entry.expiresAt))}</dd></>}
          </dl>
        </div>
        {canManage && !entry.protected && <button type="button" className="ks-admin-edit" disabled={pending}
          onClick={() => void change({ entry, action: entry.status === 'Active' || entry.status === 'Pending' ? 'revoke' : 'restore' })}>
          {entry.status === 'Active' ? 'Revoke access' : entry.status === 'Pending' ? 'Revoke invitation' : entry.kind === 'invitation' ? 'Reissue invitation' : 'Restore access'}
        </button>}
      </article>)}
    </section>
    {access && <section className="ks-admin-panel">
      <div className="ks-admin-panel-title"><h2>Administrator audit history</h2></div>
      {!access.audit.length && <p className="ks-admin-empty">No administrator access changes recorded.</p>}
      {access.audit.map(event => <article className="ks-admin-row ks-admin-access-row" key={event.id}>
        <div><h3>{event.action}</h3><p>{event.actor}{event.subject && ' · ' + event.subject}</p></div><time dateTime={event.occurredAt}>{dates.format(new Date(event.occurredAt))}</time>
      </article>)}
    </section>}
  </>
}
