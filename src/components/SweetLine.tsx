import { Link } from 'react-router-dom'
import { catalogSlug } from '../../shared/catalogSlug'
import { sweetLines } from '../../shared/seo'

/** One more line about a sweet or a category, by its slug; the built HTML has the same line. */
export function SweetLine({ slug, className }: { slug: string; className: string }) {
  const line = sweetLines[slug]
  return line ? <>
    <p className={className}>{line.text}{line.link && <> <Link to={'/products/' + catalogSlug(line.link)}>{line.link}</Link>{line.after ?? '.'}</>}</p>
    {line.question && <p className={className}><strong>{line.question[0]}</strong><br />{line.question[1]}</p>}
  </> : null
}
