import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** Stands in for the browser's WebSocket; the test plays the bridge. */
class FakeSocket {
  static OPEN = 1
  static last: FakeSocket | null = null
  readyState = 0
  sent: Record<string, unknown>[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null

  readonly url: string

  constructor(url: string) {
    this.url = url
    FakeSocket.last = this
  }

  send(data: string) {
    this.sent.push(JSON.parse(data))
  }

  open() {
    this.readyState = FakeSocket.OPEN
    this.onopen?.()
  }

  receive(message: object) {
    this.onmessage?.({ data: JSON.stringify(message) })
  }

  close() {
    this.drop(1006)
  }

  drop(code: number) {
    this.readyState = 3
    this.onclose?.({ code })
  }
}

const loadService = async () => {
  vi.resetModules()
  return (await import('../bridge.service')).bridgeService
}

const signedIn = async () => {
  const service = await loadService()
  service.start()
  const socket = FakeSocket.last as FakeSocket
  socket.open()
  socket.receive({ type: 'ready', host: 'nexron-server', machines: ['main-pc'] })
  return { service, socket }
}

describe('bridgeService', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeSocket)
    localStorage.setItem('bull.bridge.token', 'device-token')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    localStorage.clear()
    FakeSocket.last = null
  })

  it('should name the bridge machine as the bridge tells it', async () => {
    const { service } = await signedIn()

    expect(service.state.host).toBe('nexron-server')
  })

  it('should still know the name of the bridge machine at the next start', async () => {
    await signedIn()

    const service = await loadService()

    expect(service.state.host).toBe('nexron-server')
  })

  it('should delete the chats kept on the device once the token is refused', async () => {
    localStorage.setItem('bull.bridge.lastKnown', '{}')
    const { socket } = await signedIn()

    socket.drop(4401)

    expect(localStorage.getItem('bull.bridge.lastKnown')).toBeNull()
  })

  it('should not count as signed in with a new token before the bridge accepts it', async () => {
    const { service, socket } = await signedIn()
    const before = service.isSignedIn()

    socket.drop(4401)
    service.signIn('any text')

    expect([before, service.isSignedIn()]).toEqual([true, false])
  })

  it('should stay signed in when the socket drops', async () => {
    const { service, socket } = await signedIn()

    socket.drop(1006)

    expect(service.isSignedIn()).toBe(true)
  })

  it('should wait for a token before it opens a socket', async () => {
    localStorage.clear()
    const service = await loadService()

    service.start()

    expect([service.state.status, FakeSocket.last]).toEqual(['needs_token', null])
  })

  it('should send the token as the first message, not in the address', async () => {
    const service = await loadService()
    service.start()
    const socket = FakeSocket.last as FakeSocket

    socket.open()

    expect(socket.url).toBe('ws://localhost:3000/ws')
    expect(socket.sent).toEqual([{ type: 'auth', token: 'device-token' }])
  })

  it('should know the machines once the bridge lets it in', async () => {
    const { service } = await signedIn()
    expect([service.state.status, service.state.machines]).toEqual(['ready', ['main-pc']])
  })

  it('should resolve a request with the connection it went out on', async () => {
    const { service, socket } = await signedIn()

    const sent = service.request('{"op":"tabs","id":1}', null)
    await vi.waitFor(() => expect(socket.sent).toHaveLength(2))
    socket.receive({ type: 'sent', seq: 1, connection: 7 })

    expect(socket.sent[1]).toEqual({
      type: 'request',
      seq: 1,
      machine: null,
      line: '{"op":"tabs","id":1}'
    })
    await expect(sent).resolves.toBe(7)
  })

  it('should end every connection of a lost socket under the ids the app knows', async () => {
    const { service, socket } = await signedIn()
    const lines: string[] = []
    service.onLine((line) => lines.push(line))
    const sent = service.request('{"op":"hello"}', 'main-pc')
    await vi.waitFor(() => expect(socket.sent).toHaveLength(2))
    socket.receive({ type: 'sent', seq: 1, connection: 3 })
    await sent

    socket.drop(1006)

    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { type: 'disconnected', machine: 'main-pc', connection: 3 }
    ])
    expect(service.state.status).toBe('offline')
  })

  it('should tell the attach every machine the bridge reaches, this one first', async () => {
    const { service } = await signedIn()
    const told: (string | null)[][] = []

    service.onReady((machines) => told.push(machines))
    await Promise.resolve()

    expect(told).toEqual([[null, 'main-pc']])
  })

  it('should forget a refused token and ask for another', async () => {
    const { service, socket } = await signedIn()

    socket.drop(4401)

    expect([service.state.status, localStorage.getItem('bull.bridge.token')]).toEqual([
      'rejected',
      null
    ])
  })
  it.each([4408, 4503])('should keep the token after close %i and try again', async (code) => {
    const { service, socket } = await signedIn()

    socket.drop(code)
    await vi.advanceTimersByTimeAsync(1000)

    expect([service.state.status, localStorage.getItem('bull.bridge.token')]).toEqual([
      'connecting',
      'device-token'
    ])
    expect(FakeSocket.last).not.toBe(socket)
  })

  it('should say the bridge is out of reach while a new token waits for it', async () => {
    const service = await loadService()
    service.signIn('new-token')

    ;(FakeSocket.last as FakeSocket).drop(1006)

    expect([service.state.status, service.state.isSigningIn]).toEqual(['offline', true])
  })

  it('should say the bridge is out of reach once it stayed silent for 5 s', async () => {
    const service = await loadService()
    service.start()

    await vi.advanceTimersByTimeAsync(4999)
    const isEarly = service.state.isUnreachable
    await vi.advanceTimersByTimeAsync(1)

    expect([isEarly, service.state.isUnreachable]).toEqual([false, true])
  })

  it('should take the notice back as soon as the bridge lets it in', async () => {
    const service = await loadService()
    service.start()
    await vi.advanceTimersByTimeAsync(5000)
    const socket = FakeSocket.last as FakeSocket

    socket.open()
    socket.receive({ type: 'ready', host: 'nexron-server', machines: [] })

    expect(service.state.isUnreachable).toBe(false)
  })

  it('should not raise the notice for a dropped socket that is back at once', async () => {
    const { service, socket } = await signedIn()

    socket.drop(1006)
    await vi.advanceTimersByTimeAsync(1000)
    const next = FakeSocket.last as FakeSocket
    next.open()
    next.receive({ type: 'ready', host: 'nexron-server', machines: [] })
    await vi.advanceTimersByTimeAsync(10_000)

    expect(service.state.isUnreachable).toBe(false)
  })

  it('should try again at once on retry instead of waiting out the backoff', async () => {
    const { service, socket } = await signedIn()
    socket.drop(1006)

    service.retry()

    expect([service.state.status, FakeSocket.last]).toEqual(['connecting', expect.any(FakeSocket)])
    expect(FakeSocket.last).not.toBe(socket)
  })

  it('should give up an attempt that hangs for 10 s and count it as offline', async () => {
    const service = await loadService()
    service.start()
    const hanging = FakeSocket.last as FakeSocket

    await vi.advanceTimersByTimeAsync(10_000)

    expect([hanging.readyState, service.state.status]).toEqual([3, 'offline'])
  })

  it('should leave out a message it does not know instead of failing', async () => {
    const { service, socket } = await signedIn()
    const lines: string[] = []
    service.onLine((line) => lines.push(line))

    socket.receive({ type: 'push_subscribed' })
    socket.receive({ type: 'event', line: 42 })
    socket.receive({ type: 'event', line: '{"type":"hello"}' })

    expect(lines).toEqual(['{"type":"hello"}'])
  })
})
