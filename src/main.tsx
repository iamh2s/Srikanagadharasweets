import { isAdminPath } from './data/adminRoute'
import React, { useLayoutEffect } from 'react'
import ReactDOM from 'react-dom/client'
import 'aos/dist/aos.css'
import { createBrowserRouter, RouterProvider } from 'react-router-dom'
import App from './App'
import { StoreErrorBoundary } from './pages/ServicePage'
import './index.css'
import { configureAnalytics } from './data/cookiePreference'
import { applyClarityMasking } from './data/clarity'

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

// Mask pages with personal details before they render, on load and on every navigation.
applyClarityMasking(window.location.pathname)
router.subscribe(({ location }) => {
  applyClarityMasking(location.pathname)
  configureAnalytics(location.pathname)
})

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Storefront />
  </React.StrictMode>,
)

const syncAnalytics = () => configureAnalytics()
syncAnalytics()
window.addEventListener('sks-cookie-choice', syncAnalytics)
window.addEventListener('storage', syncAnalytics)
