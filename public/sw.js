// Bull service worker. It keeps the built app on the device, so an installed Bull opens and shows its
// last known chats while the server sleeps, and it lets Chrome and Edge offer "Install app". Only
// page loads and the hashed files under /assets/ pass through it: the chats themselves come over
// `/ws`, and Vite's dev server has neither hashed files nor a page worth keeping.
const SHELL_CACHE = 'bull-shell-v1'
const SHELL_URL = '/'
/** More than one build has; the oldest files go first. */
const MAX_OLD_ASSETS = 40
/** A phone waits this long for the server before it opens the kept app. */
const NAVIGATION_TIMEOUT_MS = 3000

// Shown only when there is no kept app yet. vue-i18n is not reachable here, so the note carries its
// own two languages.
const OFFLINE_TEXT = {
  de: 'Bull erreicht den Server nicht. Läuft er, und ist dieses Gerät mit ihm verbunden?',
  en: 'Bull cannot reach the server. Is it running, and is this device connected to it?'
}

const offlinePage = () => {
  const lang = self.navigator.language.startsWith('de') ? 'de' : 'en'
  return new Response(
    `<!doctype html><html lang="${lang}"><meta charset="utf-8"><title>Bull</title>` +
      '<body style="margin:0;display:grid;place-items:center;height:100vh;background:#0e0e0f;color:#f0efec;font:15px system-ui">' +
      `${OFFLINE_TEXT[lang]}</body></html>`,
    { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
  )
}

const isAsset = (url) => url.origin === self.location.origin && url.pathname.startsWith('/assets/')

// The server answers a missing asset with the page itself, which must never be kept as a script.
const isHtml = (response) => (response.headers.get('Content-Type') ?? '').includes('text/html')

const isKept = { cacheName: SHELL_CACHE, ignoreVary: true }

/** The hashed files a page, script or stylesheet names; the entry script lists the lazy routes. */
const assetPathsOf = (text) =>
  (text.match(/assets\/[\w.-]+-[\w-]{8}\.\w+/g) ?? []).map((path) => `/${path}`)

/** Keeps every file of the build the page belongs to; throws when one is missing. */
const keepBuild = async (cache, html) => {
  const paths = new Set(assetPathsOf(html))
  // The loop also visits the files it finds on the way.
  for (const path of paths) {
    let file = await caches.match(path, isKept)
    if (!file) {
      file = await fetch(path)
      if (!file.ok || isHtml(file)) throw new Error(`${path} is not on the server`)
      await cache.put(path, file.clone())
    }
    if (/\.(js|css)$/.test(path)) assetPathsOf(await file.text()).forEach((p) => paths.add(p))
  }
  return paths
}

/**
 * Keeps the page for a start without the server, once all its files are here: until then the last
 * build stays, which is complete. Vite's dev page would not run without its server.
 */
const keepPage = async (response) => {
  if (!response.ok || response.redirected || !isHtml(response)) return
  const html = await response.clone().text()
  if (html.includes('/@vite/client')) return
  const kept = await caches.match(SHELL_URL, isKept)
  if (kept && (await kept.text()) === html) return
  const cache = await caches.open(SHELL_CACHE)
  const paths = await keepBuild(cache, html)
  await cache.put(SHELL_URL, response)
  // A window still open on the last build may yet load its routes, so not all old files go.
  const old = (await cache.keys()).filter((file) => {
    const url = new URL(file.url)
    return isAsset(url) && !paths.has(url.pathname)
  })
  await Promise.all(old.slice(0, -MAX_OLD_ASSETS).map((file) => cache.delete(file)))
}

self.addEventListener('install', (event) => {
  self.skipWaiting()
  event.waitUntil(
    // The first visit loads its files before the worker runs, so they are fetched once more here.
    // Without the copy the worker still brings pushes and the offline note.
    fetch(SHELL_URL)
      .then(keepPage)
      .catch((error) => console.warn('sw.keep_page_failed', String(error)))
  )
})

const dropOldCaches = async () => {
  const names = await caches.keys()
  await Promise.all(names.filter((name) => name !== SHELL_CACHE).map((name) => caches.delete(name)))
}

// Navigation preload starts the page request while the worker boots, so it adds no latency.
self.addEventListener('activate', (event) =>
  event.waitUntil(
    Promise.all([
      self.registration.navigationPreload?.enable(),
      dropOldCaches(),
      self.clients.claim()
    ])
  )
)

const loadPage = async (event) => (await event.preloadResponse) ?? (await fetch(event.request))

const answerPage = async (event) => {
  const loading = loadPage(event)
  // A page that comes after the timeout is still kept for the next start.
  event.waitUntil(
    loading
      .then((response) => keepPage(response.clone()))
      .catch((error) => console.warn('sw.keep_page_failed', String(error)))
  )
  const kept = await caches.match(SHELL_URL, isKept)
  if (!kept) return loading.catch(offlinePage)
  const timeout = new Promise((resolve) => setTimeout(resolve, NAVIGATION_TIMEOUT_MS, kept))
  // A proxy whose app is down answers with a 5xx: the kept app says more than its error page.
  const loaded = loading.then(
    (response) => (response.status >= 500 ? kept : response),
    () => kept
  )
  return Promise.race([loaded, timeout])
}

// Hashed names never change their content, so a kept file is always the right one, also when the
// server says `Vary: Origin` and the page asks with other headers than the install did.
const answerAsset = async (request) => (await caches.match(request, isKept)) ?? fetch(request)

self.addEventListener('fetch', (event) => {
  if (event.request.mode === 'navigate') event.respondWith(answerPage(event))
  else if (event.request.method === 'GET' && isAsset(new URL(event.request.url)))
    event.respondWith(answerAsset(event.request))
})

// Web Push from the bridge: `{ tab, title, body }`. Every push shows a notification, since iOS
// withdraws the permission after silent ones; one per chat, so a newer one replaces the older.
self.addEventListener('push', (event) => {
  const { tab, title, body } = event.data?.json() ?? {}
  if (!tab) return
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag: tab,
      // A newer push of the same chat replaces the older one and still rings.
      renotify: true,
      data: { tab },
      icon: '/icons/icon-192.png'
    })
  )
})

// A tap opens its chat: the running app is told (a reload would lose its tabs until they are
// adopted again), else a new window starts on `?tab=`. `usePushTap` handles both.
self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const url = `/?tab=${encodeURIComponent(event.notification.data.tab)}`
  event.waitUntil(
    (async () => {
      const [client] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      if (!client) return self.clients.openWindow(url)
      client.postMessage({ type: 'open_tab', tab: event.notification.data.tab })
      return client.focus()
    })()
  )
})
