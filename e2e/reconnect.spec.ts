import type { Page } from '@playwright/test'
import type { ChatMessage } from '../src/types/agentd.type'
import { expect, test } from './fixtures/fakeBridge'
import { setHistory } from './fixtures/agentdAnswers'

const FIRST_AT = Date.parse('2026-12-01T10:00:00Z')

const said = (index: number): ChatMessage => ({
  uuid: `m${index}`,
  role: index % 2 ? 'assistant' : 'user',
  at: new Date(FIRST_AT + index * 60_000).toISOString(),
  blocks: [{ type: 'text', text: `Message ${index}. ${'A line of the talk. '.repeat(12)}` }]
})
const talk = (length: number) => Array.from({ length }, (_, index) => said(index))

/** The chat's scroller: the scrolling element around its messages. */
const scroller = (page: Page) =>
  page.getByText('Message 39.').evaluateHandle((message) => {
    let el = message.parentElement
    while (el && !/auto|scroll/.test(getComputedStyle(el).overflowY)) el = el.parentElement
    if (!el) throw new Error('no scroller around the messages')
    return el
  })

test.beforeEach(async ({ page }) => {
  setHistory(talk(40))
  await page.goto('/?tab=t1')
  await expect(page.getByText('Message 39.')).toBeInViewport()
})
test.afterEach(() => setHistory(null))

test('a lost socket keeps the chat and the reading position', async ({ page, fakeBridge }) => {
  const list = await scroller(page)
  await list.evaluate((el) => (el.scrollTop -= 1500))
  // The follow lets go of the end only once the scroll has come to rest.
  await page.waitForTimeout(500)
  const before = await list.evaluate((el) => {
    const seen = { isEmpty: false }
    const look = () => {
      if (!document.body.textContent?.includes('Message 39.')) seen.isEmpty = true
      requestAnimationFrame(look)
    }
    look()
    Object.assign(window, { seen })
    return el.scrollTop
  })

  setHistory(talk(42))
  await fakeBridge.drop()
  await expect(page.getByText('Message 41.')).toHaveCount(1, { timeout: 10_000 })
  await page.waitForTimeout(500)

  expect(await list.evaluate((el) => el.scrollTop)).toBeCloseTo(before, -1)
  expect(await page.evaluate(() => (window as unknown as { seen: object }).seen)).toEqual({
    isEmpty: false
  })
})

test('a reader at the end stays at the end', async ({ page, fakeBridge }) => {
  setHistory(talk(42))
  await fakeBridge.drop()

  await expect(page.getByText('Message 41.')).toBeInViewport({ timeout: 10_000 })
})

test('the last known chat opens while the bridge is away', async ({ page, fakeBridge }) => {
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  fakeBridge.isUp = false
  await page.reload()

  await expect(page.getByText('Message 39.')).toBeInViewport()
  await expect(page.getByText(/(No connection to|Keine Verbindung zu) e2e/)).toBeVisible()
})
