import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import type { IncomingMessage } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { Duplex } from 'node:stream'
import { after, before, describe, it } from 'node:test'
import { WebSocket } from 'ws'
import {
  createBridge,
  parseClientMessage,
  type AgentdProcess,
  type Machine,
  type PushDesk
} from '../relay.ts'

const ORIGIN = 'https://bull.example.test'
const TOKEN = 'right-token'

/** Stands in for `agentd connect`: answers every request that has an id with a `hello`. */
const FAKE_AGENTD = `
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, op } = JSON.parse(line)
    if (op === 'die') process.exit(0)
    if (id !== undefined) console.log(JSON.stringify({ type: 'hello', id, pid: process.pid }))
  })
`

const children: AgentdProcess[] = []
const spawnFake = (machine: Machine): AgentdProcess => {
  if (machine !== null) throw new Error(`unknown machine ${machine}`)
  const child = spawn(process.execPath, ['-e', FAKE_AGENTD], { stdio: ['pipe', 'pipe', 'inherit'] })
  children.push(child)
  return child
}

const PUSH_KEY = 'public-vapid-key'
const SUBSCRIPTION = {
  endpoint: 'https://push.example.test/send/abc',
  keys: { p256dh: 'BPublicKey_-', auth: 'secret-Auth' }
}
/** What the devices asked of push, with the token each asked with. */
const pushCalls: unknown[][] = []
const push: PushDesk = {
  publicKey: PUSH_KEY,
  subscribe: async (...args) => void pushCalls.push(['subscribe', ...args]),
  unsubscribe: async (...args) => void pushCalls.push(['unsubscribe', ...args])
}

const server = createBridge({
  origins: new Set([ORIGIN]),
  isAuthorized: async (token) => token === TOKEN,
  host: 'server-box',
  machines: () => ['other-box'],
  spawnAgentd: spawnFake,
  push
})
let url = ''

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(() => {
  server.close()
  for (const child of children) child.kill()
})

/** A device socket that collects every message it gets. */
const open = async (path = '/ws', origin = ORIGIN) => {
  const socket = new WebSocket(`${url}${path}`, { origin })
  const messages: Record<string, unknown>[] = []
  const waiters: (() => void)[] = []
  socket.on('message', (data) => {
    messages.push(JSON.parse(data.toString()))
    waiters.splice(0).forEach((wake) => wake())
  })
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve())
    socket.once('error', reject)
  })
  const next = async (type: string): Promise<Record<string, unknown>> => {
    for (;;) {
      const found = messages.findIndex((message) => message.type === type)
      if (found >= 0) return messages.splice(found, 1)[0]
      await new Promise<void>((wake) => waiters.push(wake))
    }
  }
  const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)))
  const send = (message: object) => socket.send(JSON.stringify(message))
  return { socket, next, closed, send }
}

const signedIn = async () => {
  const device = await open()
  device.send({ type: 'auth', token: TOKEN })
  return { ...device, ready: await device.next('ready') }
}

const refusalOf = (path: string, origin: string) =>
  new Promise<number>((resolve) => {
    const socket = new WebSocket(`${url}${path}`, { origin })
    socket.on('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0))
    socket.on('error', () => undefined)
  })

/** A client-to-server frame must be masked; the key is zeros, so the payload stays readable. */
const ZERO_MASK = [0, 0, 0, 0]
const BROKEN_FRAMES = {
  'an unmasked frame': Buffer.from([0x81, 0x01, 0x61]),
  'text that is not UTF-8': Buffer.from([0x81, 0x81, ...ZERO_MASK, 0xff]),
  'a message over the size limit': Buffer.from([
    0x82,
    0xff,
    ...[0, 0, 0, 0, 0x04, 0x10, 0, 0], // 65 MiB, announced only
    ...ZERO_MASK
  ])
}

/** Opens the socket by hand and sends a frame no `ws` client would; resolves once it is gone. */
const sendRawFrame = (frame: Buffer) =>
  new Promise<void>((resolve) => {
    const socket = connect(Number(new URL(url).port), '127.0.0.1', () =>
      socket.write(
        [
          'GET /ws HTTP/1.1',
          'Host: 127.0.0.1',
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          `Origin: ${ORIGIN}`,
          '',
          ''
        ].join('\r\n')
      )
    )
    socket.once('data', () => socket.write(frame))
    socket.on('error', () => undefined)
    socket.on('close', () => resolve())
  })

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('who gets in', () => {
  it('should refuse a page from another origin before the socket opens', async () => {
    assert.equal(await refusalOf('/ws', 'https://evil.example.test'), 403)
  })

  it('should refuse a socket without an origin', async () => {
    assert.equal(await refusalOf('/ws', ''), 403)
  })

  it('should know no path but the socket', async () => {
    assert.equal(await refusalOf('/other', ORIGIN), 404)
  })

  it('should close with 4401 for a wrong token', async () => {
    const device = await open()
    device.send({ type: 'auth', token: 'wrong-token' })
    assert.equal(await device.closed, 4401)
  })

  it('should close with 4401 for a request before the token', async () => {
    const device = await open()
    device.send({ type: 'request', seq: 1, machine: null, line: '{"op":"hello"}' })
    assert.equal(await device.closed, 4401)
    assert.equal(children.length, 0)
  })

  it('should close with 4503, not 4401, when it cannot check the token', async () => {
    const broken = createBridge({
      origins: new Set([ORIGIN]),
      isAuthorized: () => Promise.reject(new Error('token file half written')),
      host: 'server-box',
      machines: () => [],
      spawnAgentd: spawnFake
    })
    await new Promise<void>((resolve) => broken.listen(0, '127.0.0.1', resolve))
    const socket = new WebSocket(`ws://127.0.0.1:${(broken.address() as AddressInfo).port}/ws`, {
      origin: ORIGIN
    })
    socket.on('open', () => socket.send(JSON.stringify({ type: 'auth', token: TOKEN })))

    const code = await new Promise<number>((resolve) => socket.once('close', resolve))

    broken.close()
    assert.equal(code, 4503)
  })

  it('should close with 4408, not 4401, when no token comes in time', async () => {
    const waiting = createBridge({
      origins: new Set([ORIGIN]),
      isAuthorized: async () => true,
      host: 'server-box',
      machines: () => [],
      spawnAgentd: spawnFake,
      authTimeoutMs: 50
    })
    await new Promise<void>((resolve) => waiting.listen(0, '127.0.0.1', resolve))
    const socket = new WebSocket(`ws://127.0.0.1:${(waiting.address() as AddressInfo).port}/ws`, {
      origin: ORIGIN
    })

    const code = await new Promise<number>((resolve) => socket.once('close', resolve))

    waiting.close()
    assert.equal(code, 4408)
  })

  it('should close with 4400 for a message it does not know', async () => {
    const device = await open()
    device.socket.send('not json')
    assert.equal(await device.closed, 4400)
  })

  it('should tell a signed-in device the other machines', async () => {
    const device = await signedIn()
    assert.deepEqual(device.ready, {
      type: 'ready',
      host: 'server-box',
      machines: ['other-box'],
      pushKey: PUSH_KEY
    })
    device.socket.close()
  })

  it('should close with 4401 for a push subscription before the token', async () => {
    const device = await open()
    device.send({ type: 'push_unsubscribe', seq: 1, endpoint: SUBSCRIPTION.endpoint })
    assert.equal(await device.closed, 4401)
  })
})

describe('push subscriptions', () => {
  it('should save a subscription under the device token and say so', async () => {
    pushCalls.length = 0
    const device = await signedIn()
    device.send({
      type: 'push_subscribe',
      seq: 4,
      subscription: SUBSCRIPTION,
      language: 'de',
      reasons: ['finished']
    })

    assert.deepEqual(await device.next('push_saved'), { type: 'push_saved', seq: 4 })
    assert.deepEqual(pushCalls, [['subscribe', TOKEN, SUBSCRIPTION, 'de', ['finished']]])
    device.socket.close()
  })

  it('should remove a subscription under the device token and say so', async () => {
    pushCalls.length = 0
    const device = await signedIn()
    device.send({ type: 'push_unsubscribe', seq: 5, endpoint: SUBSCRIPTION.endpoint })

    assert.deepEqual(await device.next('push_saved'), { type: 'push_saved', seq: 5 })
    assert.deepEqual(pushCalls, [['unsubscribe', TOKEN, SUBSCRIPTION.endpoint]])
    device.socket.close()
  })
})

describe('a device that breaks the protocol', () => {
  for (const [name, frame] of Object.entries(BROKEN_FRAMES))
    it(`should drop the device and keep serving the next after ${name}`, async () => {
      await sendRawFrame(frame)

      const next = await signedIn()

      assert.deepEqual(next.ready, {
        type: 'ready',
        host: 'server-box',
        machines: ['other-box'],
        pushKey: PUSH_KEY
      })
      next.socket.close()
    })

  it('should end the agentd of a device that sent a broken frame', async () => {
    const device = await signedIn()
    device.send({ type: 'request', seq: 1, machine: null, line: '{"id":1,"op":"hello"}' })
    const { pid } = JSON.parse((await device.next('event')).line as string)
    const child = children.find((known) => known.pid === pid)
    assert.ok(child, `no agentd with pid ${pid}`)
    const ended = new Promise((resolve) => child.once('close', resolve))

    // Text that is not UTF-8; `ws` sends a Buffer as it is when told it is text.
    device.socket.send(Buffer.from([0xff]), { binary: false })
    await ended

    assert.equal(isRunning(pid), false)
  })

  it('should close a refused socket that fails while it is refused', async () => {
    const failing = new Duplex({
      read: () => undefined,
      write: (_chunk, _encoding, callback) => callback(new Error('read ECONNRESET'))
    })
    const request = { url: '/other', headers: {} } as IncomingMessage

    server.emit('upgrade', request, failing, Buffer.alloc(0))
    await new Promise((resolve) => setImmediate(resolve))

    assert.equal(failing.destroyed, true)
  })
})

describe('parseClientMessage', () => {
  it('should refuse a line that carries a second request', () => {
    const line = '{"op":"hello"}\n{"op":"run_shell"}'
    assert.equal(
      parseClientMessage(JSON.stringify({ type: 'request', seq: 1, machine: null, line })),
      null
    )
  })

  it('should refuse a machine that is not a name', () => {
    const message = { type: 'request', seq: 1, machine: 7, line: '{}' }
    assert.equal(parseClientMessage(JSON.stringify(message)), null)
  })

  it('should read a request', () => {
    const message = { type: 'request', seq: 3, machine: 'box', line: '{"op":"tabs"}' }
    assert.deepEqual(parseClientMessage(JSON.stringify(message)), message)
  })

  it('should read a push subscription and an unsubscription', () => {
    const subscribe = {
      type: 'push_subscribe',
      seq: 1,
      subscription: SUBSCRIPTION,
      language: 'en',
      reasons: ['approval', 'limit']
    }
    const unsubscribe = { type: 'push_unsubscribe', seq: 2, endpoint: SUBSCRIPTION.endpoint }

    assert.deepEqual(parseClientMessage(JSON.stringify(subscribe)), subscribe)
    assert.deepEqual(parseClientMessage(JSON.stringify(unsubscribe)), unsubscribe)
  })

  it('should keep only the fields of a subscription it uses', () => {
    const subscription = { ...SUBSCRIPTION, expirationTime: null, extra: 'x' }
    const message = { type: 'push_subscribe', seq: 1, subscription, language: 'de', reasons: [] }

    assert.deepEqual(parseClientMessage(JSON.stringify(message)), {
      type: 'push_subscribe',
      seq: 1,
      subscription: SUBSCRIPTION,
      language: 'de',
      reasons: []
    })
  })

  const refusedSubscriptions = {
    'an endpoint that is not https': { ...SUBSCRIPTION, endpoint: 'http://push.example.test/a' },
    'an endpoint that is no URL': { ...SUBSCRIPTION, endpoint: 'push' },
    'a key that is not base64url': { ...SUBSCRIPTION, keys: { p256dh: 'a b', auth: 'c' } },
    'a missing key': { endpoint: SUBSCRIPTION.endpoint, keys: { p256dh: 'abc' } }
  }
  for (const [name, subscription] of Object.entries(refusedSubscriptions))
    it(`should refuse a subscription with ${name}`, () => {
      const message = { type: 'push_subscribe', seq: 1, subscription, language: 'de', reasons: [] }
      assert.equal(parseClientMessage(JSON.stringify(message)), null)
    })

  it('should refuse a language it has no texts for', () => {
    const message = {
      type: 'push_subscribe',
      seq: 1,
      subscription: SUBSCRIPTION,
      language: 'fr',
      reasons: []
    }
    assert.equal(parseClientMessage(JSON.stringify(message)), null)
  })

  it('should refuse a reason it does not know', () => {
    const message = {
      type: 'push_subscribe',
      seq: 1,
      subscription: SUBSCRIPTION,
      language: 'de',
      reasons: ['spam']
    }
    assert.equal(parseClientMessage(JSON.stringify(message)), null)
  })

  it('should refuse a push message without a seq', () => {
    const message = { type: 'push_unsubscribe', endpoint: SUBSCRIPTION.endpoint }
    assert.equal(parseClientMessage(JSON.stringify(message)), null)
  })
})

describe('relay', () => {
  it('should send the line to agentd and its answer back', async () => {
    const device = await signedIn()
    device.send({ type: 'request', seq: 1, machine: null, line: '{"id":7,"op":"hello"}' })

    const sent = await device.next('sent')
    const event = await device.next('event')

    assert.equal(sent.seq, 1)
    assert.equal(JSON.parse(event.line as string).id, 7)
    device.socket.close()
  })

  it('should keep one agentd per machine for the device', async () => {
    const device = await signedIn()
    device.send({ type: 'request', seq: 1, machine: null, line: '{"id":1,"op":"hello"}' })
    device.send({ type: 'request', seq: 2, machine: null, line: '{"id":2,"op":"hello"}' })

    const [first, second] = [await device.next('sent'), await device.next('sent')]
    const pids = [await device.next('event'), await device.next('event')].map(
      (event) => JSON.parse(event.line as string).pid
    )

    assert.equal(first.connection, second.connection)
    assert.equal(pids[0], pids[1])
    device.socket.close()
  })

  it('should give two devices their own agentd and connection ids', async () => {
    const [phone, tablet] = [await signedIn(), await signedIn()]
    phone.send({ type: 'request', seq: 1, machine: null, line: '{"id":1,"op":"hello"}' })
    tablet.send({ type: 'request', seq: 1, machine: null, line: '{"id":1,"op":"hello"}' })

    const [onPhone, onTablet] = [await phone.next('sent'), await tablet.next('sent')]

    assert.notEqual(onPhone.connection, onTablet.connection)
    phone.socket.close()
    tablet.socket.close()
  })

  it('should count connection ids from its start time, so a restart reuses none', async () => {
    const bridgeStartedBefore = Date.now()
    const device = await signedIn()
    device.send({ type: 'request', seq: 1, machine: null, line: '{"id":1,"op":"hello"}' })

    const { connection } = await device.next('sent')

    assert.ok(Number(connection) < bridgeStartedBefore, `${connection} is not below the test start`)
    assert.ok(
      Number(connection) > bridgeStartedBefore - 60_000,
      `${connection} is not a start time`
    )
    device.socket.close()
  })

  it('should fail a request for a machine it cannot start', async () => {
    const device = await signedIn()
    device.send({ type: 'request', seq: 4, machine: 'nowhere', line: '{"op":"hello"}' })
    assert.deepEqual(await device.next('failed'), {
      type: 'failed',
      seq: 4,
      message: 'unknown machine nowhere'
    })
    device.socket.close()
  })

  it('should report an agentd that died, with the connection it was', async () => {
    const device = await signedIn()
    device.send({ type: 'request', seq: 1, machine: null, line: '{"op":"die"}' })
    const { connection } = await device.next('sent')

    const lost = await device.next('disconnected')

    assert.deepEqual(lost, { type: 'disconnected', machine: null, connection })
    device.socket.close()
  })

  it('should end the device agentd once its socket closes', async () => {
    const device = await signedIn()
    device.send({ type: 'request', seq: 1, machine: null, line: '{"id":1,"op":"hello"}' })
    const { pid } = JSON.parse((await device.next('event')).line as string)

    device.socket.close()
    await device.closed
    const child = children.find((known) => known.pid === pid)
    if (child && child.exitCode === null && child.signalCode === null)
      await new Promise((resolve) => child.once('close', resolve))

    assert.equal(isRunning(pid), false)
  })
})
