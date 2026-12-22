import { Children, useEffect, useState, type ReactNode } from 'react'
import './AdminFilters.css'

const phone = '(max-width: 699px)'

function useNarrow() {
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.matchMedia(phone).matches)
  useEffect(() => {
    const query = window.matchMedia(phone)
    const change = () => setNarrow(query.matches)
    change()
    query.addEventListener('change', change)
    return () => query.removeEventListener('change', change)
  }, [])
  return narrow
}

// Desktop: every filter in one row, the search box at position `at`, as before. Phones: the search box stays in view and the other
// filters fold into one 44 px "Filters" button that shows how many are on and opens by itself while any is on.
export function AdminFilters({ lead, at, active, children }: { lead: ReactNode; at: number; active: number; children: ReactNode }) {
  const narrow = useNarrow()
  const [chosen, setChosen] = useState<boolean | null>(null)
  if (!narrow) {
    const rest = Children.toArray(children)
    return <div className="ks-admin-tools">{rest.slice(0, at)}{lead}{rest.slice(at)}</div>
  }
  return <div className="ks-admin-tools ks-filters">
    {lead}
    <details open={chosen ?? active > 0} onToggle={event => setChosen(event.currentTarget.open)}>
      <summary>Filters{active ? <span className="ks-filters-count">{active} on</span> : null}</summary>
      <div className="ks-filters-body">{children}</div>
    </details>
  </div>
}
