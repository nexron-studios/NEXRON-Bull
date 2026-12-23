// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../../../public/sw.js?raw'

const ORIGIN = 'https://bull.test'

const page = (build: string) => `<script src="/assets/index-${build}.js"></script>`
const html = (body: string) => new Response(body, { headers: { 'Content-Type': 'text/html' } })

/** Runs `public/sw.js` against a server and a cache the test can look into. */
const startWorker = () => {
  const kept = new Map<string, Response>()
  const server = new Map<string, string>()
  const net = { isUp: true }
  const pathOf = (key: string | { url: string }) =>
    new URL(typeof key === 'string' ? key : key.url, ORIGIN).pathname
  const cache = {
    put: async (key: string | { url: string }, response: Response) =>
      void kept.set(pathOf(key), response),
    keys: async () => [...kept.keys()].map((path) => ({ url: ORIGIN + path })),
    delete: async (key: { url: string }) => kept.delete(pathOf(key))
  }
  const caches = {
    open: async () => cache,
    keys: async () => ['bull-shell-v1'],
    match: async (key: string | { url: string }) => kept.get(pathOf(key))?.clone()
  }
  // Like Caddy's `try_files`: a file that is not there is answered with the page.
  const fetch = async (key: string | { url: string }) => {
    if (!net.isUp) throw new TypeError('Failed to fetch')
    const path = pathOf(key)
    const file = server.get(path)
    return path === '/' || file === undefined ? html(server.get('/') ?? '') : new Response(file)
  }
  const listeners = new Map<string, (event: object) => void>()
  const self = {
    addEventListener: (type: string, listener: (event: object) => void) =>
      listeners.set(type, listener),
    skipWaiting: () => {},
    location: { origin: ORIGIN },
    navigator: { language: 'en' }
  }
  new Function('self', 'caches', 'fetch', worker)(self, caches, fetch)

  const request = async (path: string, mode: string) => {
    let answer: Promise<Response> | undefined
    const waits: Promise<unknown>[] = []
    listeners.get('fetch')?.({
      request: { url: ORIGIN + path, mode, method: 'GET' },
      preloadResponse: Promise.resolve(undefined),
      respondWith: (response: Promise<Response>) => (answer = response),
      waitUntil: (work: Promise<unknown>) => waits.push(work)
    })
    const text = await (await answer)?.text()
    await Promise.all(waits)
    return text
  }
  return {
    kept,
    server,
    net,
    open: () => request('/', 'navigate'),
    load: (path: string) => request(path, 'cors')
  }
}

/** A build whose entry loads its settings page lazily; that page has a stylesheet. */
const publish = (server: Map<string, string>, build: string) => {
  server.clear()
  server.set('/', page(build))
  server.set(`/assets/index-${build}.js`, `import("./x");["assets/SettingsView-${build}.js"]`)
  server.set(`/assets/SettingsView-${build}.js`, `"/assets/settings-${build}.css"`)
  server.set(`/assets/settings-${build}.css`, 'body{}')
}

describe('service worker', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it('should open the app and its lazy pages without the server', async () => {
    const { server, net, open, load } = startWorker()
    publish(server, 'aaaaaaaa')
    await open()

    net.isUp = false

    expect([
      await open(),
      await load('/assets/SettingsView-aaaaaaaa.js'),
      await load('/assets/settings-aaaaaaaa.css')
    ]).toEqual([page('aaaaaaaa'), '"/assets/settings-aaaaaaaa.css"', 'body{}'])
  })

  it('should keep the last build while a file of the new one is missing', async () => {
    const { server, net, open, load } = startWorker()
    publish(server, 'aaaaaaaa')
    await open()
    publish(server, 'bbbbbbbb')
    server.delete('/assets/SettingsView-bbbbbbbb.js')
    await open()

    net.isUp = false

    expect([await open(), await load('/assets/SettingsView-aaaaaaaa.js')]).toEqual([
      page('aaaaaaaa'),
      '"/assets/settings-aaaaaaaa.css"'
    ])
  })

  it('should open the new build once all of it is kept', async () => {
    const { server, net, open } = startWorker()
    publish(server, 'aaaaaaaa')
    await open()
    publish(server, 'bbbbbbbb')
    await open()

    net.isUp = false

    expect(await open()).toBe(page('bbbbbbbb'))
  })

  it('should still have the lazy pages of the last build for a window open on it', async () => {
    const { server, open, load } = startWorker()
    publish(server, 'aaaaaaaa')
    await open()
    publish(server, 'bbbbbbbb')
    await open()

    expect(await load('/assets/SettingsView-aaaaaaaa.js')).toBe('"/assets/settings-aaaaaaaa.css"')
  })

  it('should keep nothing of the Vite dev server', async () => {
    const { server, kept, open } = startWorker()
    server.set('/', '<script src="/@vite/client"></script>')

    await open()

    expect(kept.size).toBe(0)
  })
})
