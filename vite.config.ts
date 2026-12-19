import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { storefrontSeo } from './scripts/storefrontSeo'
import cloudinaryAssets from './shared/cloudinary-media.json'
import { optimizedCloudinaryImage } from './shared/cloudinaryMedia'

function cloudinaryPlugin(): Plugin {
  const assets = Object.entries(cloudinaryAssets) as [string, string][]
  // "/brand/logo.webp?w=600" becomes a resized, compressed Cloudinary URL (f_auto/q_auto); a bare path stays as uploaded.
  const rewrite = (source: string) => assets.reduce((text, [path, url]) => text
    .replace(new RegExp(path.replaceAll('.', '\\.') + '\\?w=(\\d+)', 'g'), (_, width) => optimizedCloudinaryImage(path, Number(width)))
    .replaceAll(path, url), source)
  return {
    name: 'cloudinary-storefront-assets',
    enforce: 'pre',
    transform(code, id) {
      if (assets.length && /\.(tsx?|css)$/.test(id) && !id.includes('node_modules')) return rewrite(code)
    },
    transformIndexHtml: rewrite,
  }
}

function mediaOrigin(value: string): Plugin {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      !/^\/[A-Za-z0-9/_-]*$/.test(url.pathname)) throw new Error('VITE_MEDIA_ORIGIN must be a public HTTPS URL.')
  const origin = url.href.replace(/\/+$/, '')
  const rewrite = (source: string) => source
    .replace(/(["'`])\/(brand|Video)\//g, '$1' + origin + '/$2/')
    .replace(/(["'`])(\/products\/[\w-]+\.(?:webp|png|jpe?g))(?=["'`])/gi, '$1' + origin + '$2')
  return {
    name: 'storefront-media-origin',
    enforce: 'pre',
    transform(code, id) {
      const path = id.replace(/\\/g, '/')
      if (/\/(?:src|shared)\/.+\.(?:tsx?|css)$/.test(path) && !path.includes('/node_modules/')) return rewrite(code)
    },
    transformIndexHtml: rewrite,
  }
}

// The local session cookie and CSRF checks use the Firebase site's exact origin.
function localFirebaseNavigation(): Plugin {
  const origin = 'http://127.0.0.1:5175'
  return {
    name: 'local-firebase-navigation',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const host = req.headers.host ?? ''
        const path = req.url ?? '/'
        if (req.method === 'GET' && req.headers.accept?.includes('text/html') &&
            /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) && 'http://' + host !== origin &&
            path.startsWith('/') && !path.startsWith('//')) {
          res.writeHead(307, { Location: origin + path, 'Cache-Control': 'no-store' })
          res.end()
          return
        }
        next()
      })
    },
  }
}

// Only these settings reach the browser bundle (envPrefix is empty). VITE_CLARITY_PROJECT_ID is read by the analytics port.
const publicEnvKeys = [
  'VITE_CATALOG_API_ENABLED', 'VITE_CLARITY_PROJECT_ID', 'VITE_FIREBASE_ANALYTICS', 'VITE_FIREBASE_API_KEY', 'VITE_FIREBASE_APP_ID',
  'VITE_FIREBASE_AUTH_DOMAIN', 'VITE_FIREBASE_MEASUREMENT_ID', 'VITE_FIREBASE_MESSAGING_SENDER_ID',
  'VITE_FIREBASE_PROJECT_ID', 'VITE_FIREBASE_STORAGE_BUCKET', 'VITE_GTM_ID', 'VITE_INQUIRY_INBOX',
  'VITE_LOCAL_FIREBASE_ADMIN', 'VITE_MEDIA_ORIGIN', 'VITE_POSTGRES_CHECKOUT', 'VITE_SITE_URL',
  'VITE_STORE_CONTACT_EMAIL', 'VITE_EMAIL_SIGN_IN',
]

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  const { VITE_MEDIA_ORIGIN } = env
  return {
    envPrefix: [],
    define: Object.fromEntries(publicEnvKeys.map(key => ['import.meta.env.' + key, JSON.stringify(env[key] ?? '')])),
    publicDir: Object.keys(cloudinaryAssets).length ? false : 'public',
    plugins: [react(), cloudinaryPlugin(), storefrontSeo(), ...(loadEnv('firebase', process.cwd(), 'VITE_').VITE_LOCAL_FIREBASE_ADMIN === '1' && (mode === 'development' || mode === 'firebase') ? [localFirebaseNavigation()] : []), ...(VITE_MEDIA_ORIGIN && !Object.keys(cloudinaryAssets).length ? [mediaOrigin(VITE_MEDIA_ORIGIN)] : [])],
    // Only source HTML participates in dev dependency discovery.
    optimizeDeps: { entries: ['index.html'] },
    server: {
      fs: { deny: [
        '.env', '.env.*', '*.{crt,pem,key,pfx,p12}', '**/.git/**', '**/server/data/**', '**/*.sqlite*',
        '**/.secrets/**', '**/.vercel/**', '**/.aws/**', '**/*firebase-admin*.json', '**/*service-account*.json',
      ] },
      proxy: { '/api': { target: process.env.SKS_API_PROXY_TARGET ?? (mode === 'firebase' ? 'http://127.0.0.1:3002' : 'http://127.0.0.1:3001'), changeOrigin: false } },
    },
    resolve: {
      alias: {
        '@': '/src',
      },
    },
  }
})
