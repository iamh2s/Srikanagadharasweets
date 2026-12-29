import { isAdminPath } from './data/adminRoute'
import React, { useLayoutEffect } from 'react'
import ReactDOM from 'react-dom/client'
import 'aos/dist/aos.css'
import { createBrowserRouter, RouterProvider } from 'react-router-dom'
import App from './App'
import { StoreErrorBoundary } from './pages/ServicePage'
import './index.css'
import { configureAnalytics } from './data/cookiePreference'
import { takeCodeFromAddress } from './data/giftCode'

// Before the router reads the address: a shared link's ?code= is kept and taken out of it.
takeCodeFromAddress()

const router = createBrowserRouter([
  { path: '*', element: <StoreErrorBoundary><App /></StoreErrorBoundary> },
])

// One guard per router instance, including during React Fast Refresh.
router.getBlocker('admin-exit', ({ currentLocation, nextLocation }) =>
  isAdminPath(currentLocation.pathname) && !isAdminPath(nextLocation.pathname) &&
  !window.confirm('You are leaving the admin page. Do you want to continue?'),
)
if (import.meta.hot) import.meta.hot.dispose(() => router.dispose())

function Storefront() {
  useLayoutEffect(() => {
    document.getElementById('store-startup')?.remove()
  }, [])
  return <RouterProvider router={router} />
}

// Re-check on every navigation, so moving into admin reloads the page without trackers.
router.subscribe(({ location }) => configureAnalytics(location.pathname))

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Storefront />
  </React.StrictMode>,
)

const syncAnalytics = () => configureAnalytics()
syncAnalytics()
window.addEventListener('sks-cookie-choice', syncAnalytics)
window.addEventListener('storage', syncAnalytics)
