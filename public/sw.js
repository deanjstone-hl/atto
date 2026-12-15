const SHELL_CACHE = 'atto1-shell-v1'
const DATA_CACHE = 'atto1-data-v1'
const SHELL_URLS = ['/', '/index.html', '/manifest.webmanifest', '/favicon.svg', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-maskable-512.png', '/icons/apple-touch-icon.png']

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_URLS)).then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((key) => ![SHELL_CACHE, DATA_CACHE].includes(key)).map((key) => caches.delete(key))),
    ).then(() => self.clients.claim()),
  )
})

function isApiGet(request, url) {
  return request.method === 'GET' && url.origin === self.location.origin && url.pathname.startsWith('/api/')
}

function shouldCacheApi(url) {
  return url.pathname === '/api/dashboard'
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return

  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  if (isApiGet(request, url)) {
    if (!shouldCacheApi(url)) return
    event.respondWith(
      caches.open(DATA_CACHE).then(async (cache) => {
        try {
          const response = await fetch(request)
          if (response.ok && response.type === 'basic') {
            await cache.put(request, response.clone())
          }
          return response
        } catch {
          const cached = await cache.match(request)
          if (cached) return cached
          throw new Error('offline')
        }
      }),
    )
    return
  }

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then(async (response) => {
          if (response.ok && response.type === 'basic') {
            const copy = response.clone()
            const cache = await caches.open(SHELL_CACHE)
            await cache.put('/index.html', copy)
          }
          return response
        })
        .catch(async () => {
          const cache = await caches.open(SHELL_CACHE)
          return (await cache.match('/index.html')) || Response.error()
        }),
    )
    return
  }

  event.respondWith(
    caches.open(SHELL_CACHE).then(async (cache) => {
      const cached = await cache.match(request)
      try {
        const response = await fetch(request)
        if (response.ok && (response.type === 'basic' || response.type === 'default')) {
          await cache.put(request, response.clone())
        }
        return response
      } catch {
        if (cached) return cached
        return Response.error()
      }
    }),
  )
})
