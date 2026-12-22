import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowRight } from 'lucide-react'
import { adminPath } from '../data/adminRoute'
import './AdminDatabase.css'

type Table = { name: string; rows: number; sizeBytes: number }
type Answer = { version: string; sizeBytes: number; tables: Table[]; migrations: { applied: number; unfinished: number; newestAt: string | null } | null }
type Load = { state: 'loading' } | { state: 'failed' } | { state: 'owner-only' } | { state: 'ready'; data: Answer }

// Plain names for the tables the owner cares about, in the order they are shown; `see` is the admin page that shows the same data.
const plain: Record<string, { label: string; see?: string }> = {
  CommerceOrder: { label: 'Orders', see: '/orders' },
  CommercePayment: { label: 'Payments', see: '/payments' },
  CommerceCapture: { label: 'Money received', see: '/payments' },
  CommerceRefund: { label: 'Refunds', see: '/payments' },
  Product: { label: 'Sweets', see: '/products' },
  ProductVariant: { label: 'Weights and prices', see: '/products' },
  Category: { label: 'Categories', see: '/categories' },
  SpecialOffer: { label: 'Offers', see: '/offers' },
  AnnouncementBar: { label: 'Announcement bar', see: '/offers' },
  Coupon: { label: 'Coupons', see: '/coupons' },
  CustomerEnquiry: { label: 'Messages from customers', see: '/inquiries' },
  Customer: { label: 'Customers' },
  CustomerAddress: { label: 'Customer addresses' },
  Administrator: { label: 'Admins', see: '/administrators' },
  AdminInvitation: { label: 'Admin invitations', see: '/administrators' },
  AdminAuditEvent: { label: 'Audit log', see: '/audit' },
  DeliveryZone: { label: 'Delivery areas' },
  DeliveryQuote: { label: 'Delivery charges', see: '/orders' },
}
const order = Object.keys(plain)
const number = new Intl.NumberFormat('en-IN')
const day = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium' })

export function formatBytes(bytes: number) {
  if (bytes < 1024) return bytes + ' bytes'
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024, unit = 0
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++ }
  return (value >= 100 ? Math.round(value) : Math.round(value * 10) / 10) + ' ' + units[unit]
}

const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null

// The server answer is checked once here, so the page never renders a half-shaped answer.
export function readAnswer(body: unknown): Answer | null {
  const data = (body as { data?: Record<string, unknown> } | null)?.data
  if (!data || typeof data.version !== 'string' || count(data.sizeBytes) === null || !Array.isArray(data.tables)) return null
  const tables: Table[] = []
  for (const item of data.tables as Record<string, unknown>[]) {
    if (typeof item?.name !== 'string' || count(item.rows) === null || count(item.sizeBytes) === null) return null
    tables.push({ name: item.name, rows: item.rows as number, sizeBytes: item.sizeBytes as number })
  }
  const m = data.migrations as Record<string, unknown> | null | undefined
  const migrations = m && count(m.applied) !== null && count(m.unfinished) !== null
    ? { applied: m.applied as number, unfinished: m.unfinished as number, newestAt: typeof m.newestAt === 'string' ? m.newestAt : null } : null
  return { version: data.version, sizeBytes: data.sizeBytes as number, tables, migrations }
}

// "PostgreSQL 16.4 on x86_64 ..." becomes "16.4"; anything else is shown as sent.
const shortVersion = (version: string) => /^\D*(\d+(?:\.\d+)*)/.exec(version)?.[1] ?? version

function Row({ table, links }: { table: Table; links: ReadonlySet<string> }) {
  const name = plain[table.name]
  const see = name?.see && links.has(name.see) ? name.see : undefined
  return <tr role="row">
    <th scope="row" role="rowheader" className="adb-what">
      <span className="adb-plain">{name?.label ?? table.name}</span>
      {name && <small className="adb-tech">{table.name}</small>}
    </th>
    <td role="cell" data-label="Rows">{number.format(table.rows)}</td>
    <td role="cell" data-label="Size">{formatBytes(table.sizeBytes)}</td>
    <td role="cell" className="adb-see">{see && <Link to={adminPath + see}>See it<span className="sr-only">: {name!.label}</span> <ArrowRight size={14} aria-hidden="true" /></Link>}</td>
  </tr>
}

function Group({ title, tables, links }: { title: string; tables: Table[]; links: ReadonlySet<string> }) {
  if (!tables.length) return null
  return <tbody role="rowgroup"><tr role="row" className="adb-group"><th colSpan={4} scope="colgroup" role="columnheader">{title}</th></tr>
    {tables.map(table => <Row key={table.name} table={table} links={links} />)}</tbody>
}

export default function AdminDatabase({ links }: { links: ReadonlySet<string> }) {
  const [load, setLoad] = useState<Load>({ state: 'loading' })
  const [again, setAgain] = useState(0)
  useEffect(() => {
    const request = new AbortController()
    fetch('/api/v1/admin/database', { cache: 'no-store', signal: request.signal }).then(async response => {
      if (request.signal.aborted) return
      // Any other Super Admin gets 403 OWNER_REQUIRED; a signed-out request gets a different 403 and is shown as a failure.
      if (response.status === 403) {
        const code = await response.json().then((body: { error?: { code?: string } }) => body?.error?.code, () => undefined)
        if (!request.signal.aborted) setLoad({ state: code === 'OWNER_REQUIRED' ? 'owner-only' : 'failed' })
        return
      }
      const data = response.ok ? readAnswer(await response.json()) : null
      if (!request.signal.aborted) setLoad(data ? { state: 'ready', data } : { state: 'failed' })
    }).catch(() => { if (!request.signal.aborted) setLoad({ state: 'failed' }) })
    return () => request.abort()
  }, [again])
  const refresh = () => { setLoad({ state: 'loading' }); setAgain(value => value + 1) }

  if (load.state === 'owner-only') return <section className="adb"><p className="adb-note" role="status">Only the store owner can see this page.</p></section>
  const data = load.state === 'ready' ? load.data : null
  const known = data ? data.tables.filter(table => plain[table.name]).sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name)) : []
  const technical = data ? data.tables.filter(table => !plain[table.name]).sort((a, b) => a.name.localeCompare(b.name)) : []
  const rows = data ? data.tables.reduce((sum, table) => sum + table.rows, 0) : 0
  const missing = load.state === 'loading' ? 'Loading…' : 'Not available'
  return <section className="adb" aria-busy={load.state === 'loading'}>
    <div className="adb-head">
      <p>Look only. Nothing can be changed here.</p>
      <button type="button" className="ks-admin-edit" disabled={load.state === 'loading'} onClick={refresh}>Refresh</button>
    </div>
    <ul className="adb-cards" aria-label="The database in numbers">
      <li data-shade="black"><span>Size</span><strong>{data ? formatBytes(data.sizeBytes) : <em>{missing}</em>}</strong></li>
      <li data-shade="white"><span>Rows in all tables</span><strong>{data ? number.format(rows) : <em>{missing}</em>}</strong></li>
      <li data-shade="grey"><span>PostgreSQL version</span><strong>{data ? shortVersion(data.version) : <em>{missing}</em>}</strong></li>
    </ul>
    {load.state === 'loading' && <p className="adb-note" role="status">Loading the database figures…</p>}
    {load.state === 'failed' && <p className="adb-note" role="alert">The database figures could not be loaded. <button type="button" className="ks-admin-edit" onClick={refresh}>Try again</button></p>}
    {data?.migrations && <p className="adb-note">Database updates applied: {number.format(data.migrations.applied)}
      {data.migrations.newestAt && !Number.isNaN(Date.parse(data.migrations.newestAt)) ? ', the newest on ' + day.format(new Date(data.migrations.newestAt)) : ''}.
      {data.migrations.unfinished > 0 && <strong> {number.format(data.migrations.unfinished)} update{data.migrations.unfinished === 1 ? ' is' : 's are'} not finished. Tell the developer.</strong>}</p>}
    {data && <div className="adb-scroll"><table className="adb-table" role="table">
      <caption className="sr-only">Every table in the shop database, with its rows and size</caption>
      <thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">What</th><th scope="col" role="columnheader">Rows</th><th scope="col" role="columnheader">Size</th><th scope="col" role="columnheader">See it</th></tr></thead>
      <Group title="Your shop" tables={known} links={links} />
      <Group title="Technical tables" tables={technical} links={links} />
    </table></div>}
  </section>
}
