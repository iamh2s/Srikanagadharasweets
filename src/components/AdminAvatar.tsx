import { useState, type ReactNode } from 'react'

export default function AdminAvatar({ photoUrl, size, children }: {
  photoUrl?: string
  size: number
  children: ReactNode
}) {
  const [failedUrl, setFailedUrl] = useState<string>()
  if (!photoUrl || photoUrl === failedUrl) return <>{children}</>
  return <img src={photoUrl} width={size} height={size} alt="" referrerPolicy="no-referrer"
    style={{ width: size, height: size, borderRadius: '50%', objectFit: 'cover' }}
    onError={() => setFailedUrl(photoUrl)} />
}
