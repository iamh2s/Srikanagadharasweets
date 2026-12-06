export default function StoreLoading({ inline = false }: { inline?: boolean }) {
  return <div className={`tl tl--waiting${inline ? ' tl--inline' : ''}`} role="status" aria-label="Loading Sri Kanagadhara Sweets">
    <div className="tl__medallion">
      <div className="tl__logo"><img src="/brand/sri-kanagadhara-logo.webp?w=600" alt="" width={135} height={135} /></div>
    </div>
  </div>
}
