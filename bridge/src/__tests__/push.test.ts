import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { noticeReasonList, type PushLanguage, type PushSubscriptionJson } from '../protocol.ts'
import { loadVapidKeys, openPushStore, type SendPush } from '../push.ts'

const folder = await mkdtemp(join(tmpdir(), 'bull-push-'))
after(() => rm(folder, { recursive: true, force: true }))

let fileCount = 0
const nextFile = () => join(folder, `push-${++fileCount}.json`)

const ALL = [...noticeReasonList]
const PHONE = 'a'.repeat(64)
const TABLET = 'b'.repeat(64)

const subscriptionOf = (name: string): PushSubscriptionJson => ({
  endpoint: `https://push.example.test/${name}`,
  keys: { p256dh: `key-${name}`, auth: `auth-${name}` }
})

/** Records each push; an endpoint in `refusals` answers with that status. */
const recorder = (refusals: Record<string, number> = {}) => {
  const sent: { endpoint: string; payload: unknown }[] = []
  const send: SendPush = async ({ endpoint }, payload) => {
    const status = refusals[endpoint]
    if (status) throw Object.assign(new Error('refused'), { statusCode: status })
    sent.push({ endpoint, payload: JSON.parse(payload) })
  }
  return { sent, send }
}

const payloadOf = (language: PushLanguage) => ({ tab: 't', title: 'Chat', body: language })
const stored = async (file: string) =>
  (JSON.parse(await readFile(file, 'utf8')) as { endpoint: string }[]).map(
    (entry) => entry.endpoint
  )

describe('push subscriptions', () => {
  it('should add, replace and keep subscriptions across a restart', async () => {
    const file = nextFile()
    const store = await openPushStore(file, recorder().send)
    await store.subscribe(PHONE, subscriptionOf('phone'), 'de', ALL)
    await store.subscribe(TABLET, subscriptionOf('tablet'), 'en', ALL)
    // The same browser again, now in English: still one subscription.
    await store.subscribe(PHONE, subscriptionOf('phone'), 'en', ALL)

    const { sent, send } = recorder()
    const reopened = await openPushStore(file, send)
    await reopened.send('finished', payloadOf, new Set([PHONE, TABLET]))

    assert.deepEqual(sent, [
      {
        endpoint: 'https://push.example.test/tablet',
        payload: { tab: 't', title: 'Chat', body: 'en' }
      },
      {
        endpoint: 'https://push.example.test/phone',
        payload: { tab: 't', title: 'Chat', body: 'en' }
      }
    ])
  })

  it('should remove only the asking device its own subscription', async () => {
    const file = nextFile()
    const store = await openPushStore(file, recorder().send)
    await store.subscribe(PHONE, subscriptionOf('phone'), 'de', ALL)

    await store.unsubscribe(TABLET, subscriptionOf('phone').endpoint)
    assert.deepEqual(await stored(file), ['https://push.example.test/phone'])

    await store.unsubscribe(PHONE, subscriptionOf('phone').endpoint)
    assert.deepEqual(await stored(file), [])
  })

  it('should drop a subscription the push service answers 410 or 404 for', async () => {
    const file = nextFile()
    const { sent, send } = recorder({
      'https://push.example.test/gone': 410,
      'https://push.example.test/unknown': 404,
      'https://push.example.test/busy': 503
    })
    const store = await openPushStore(file, send)
    for (const name of ['gone', 'unknown', 'busy', 'fine'])
      await store.subscribe(PHONE, subscriptionOf(name), 'de', ALL)

    await store.send('finished', payloadOf, new Set([PHONE]))

    assert.deepEqual(
      sent.map(({ endpoint }) => endpoint),
      ['https://push.example.test/fine']
    )
    // A busy service may take the next one; only the forgotten ones go.
    assert.deepEqual(await stored(file), [
      'https://push.example.test/busy',
      'https://push.example.test/fine'
    ])
  })

  it('should send nothing to a device whose token line was deleted, and forget it', async () => {
    const file = nextFile()
    const { sent, send } = recorder()
    const store = await openPushStore(file, send)
    await store.subscribe(PHONE, subscriptionOf('phone'), 'de', ALL)
    await store.subscribe(TABLET, subscriptionOf('tablet'), 'de', ALL)

    await store.send('finished', payloadOf, new Set([TABLET]))

    assert.deepEqual(
      sent.map(({ endpoint }) => endpoint),
      ['https://push.example.test/tablet']
    )
    assert.deepEqual(await stored(file), ['https://push.example.test/tablet'])
  })

  it('should push a device only the reasons it asked for', async () => {
    const { sent, send } = recorder()
    const store = await openPushStore(nextFile(), send)
    await store.subscribe(PHONE, subscriptionOf('phone'), 'de', ['approval', 'failed'])
    await store.subscribe(TABLET, subscriptionOf('tablet'), 'de', ALL)

    await store.send('finished', payloadOf, new Set([PHONE, TABLET]))

    assert.deepEqual(
      sent.map(({ endpoint }) => endpoint),
      ['https://push.example.test/tablet']
    )
  })

  it('should keep the newest ten subscriptions of a device', async () => {
    const file = nextFile()
    const store = await openPushStore(file, recorder().send)
    for (let index = 1; index <= 12; index += 1)
      await store.subscribe(PHONE, subscriptionOf(`browser-${index}`), 'de', ALL)

    const endpoints = await stored(file)
    assert.equal(endpoints.length, 10)
    assert.equal(endpoints[0], 'https://push.example.test/browser-3')
  })

  it('should refuse to start on a file that is not a list of subscriptions', async () => {
    const file = nextFile()
    await writeFile(file, '{"endpoint": "x"}')
    await assert.rejects(openPushStore(file, recorder().send), /list of push subscriptions/)
  })
})

describe('VAPID keys', () => {
  it('should make the keys once and read the same ones afterwards', async () => {
    const file = join(folder, 'vapid', 'bridge-vapid.json')
    const made = await loadVapidKeys(file)
    const read = await loadVapidKeys(file)

    assert.deepEqual(read, made)
    assert.match(made.publicKey, /^[\w-]{80,}$/)
  })
})
