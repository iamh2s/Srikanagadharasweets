export const adminPath = '/adminofkanagadhara'

export function isAdminPath(pathname: string) {
  return pathname === adminPath || pathname.startsWith(adminPath + '/')
}
