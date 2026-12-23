import type { Page } from '@playwright/test'
import { ANSWER_TEXT } from './fixtures/agentdAnswers'
import { expect, test } from './fixtures/fakeBridge'

const STEPS = 8
/** Longer than the window a flick is measured in, so only the distance decides. */
const PAUSE_MS = 150

/** Playwright has no swipe, and WebKit cannot construct touches: plain events that carry them. */
const swipeRight = async (page: Page, distance: number) => {
  await page.getByText(ANSWER_TEXT).evaluate(
    async (el, { distance, steps, pause }) => {
      const send = (type: string, x: number) => {
        const event = new Event(type, { bubbles: true, cancelable: true })
        const touches = type === 'touchend' ? [] : [{ clientX: x, clientY: 200 }]
        el.dispatchEvent(Object.assign(event, { touches }))
      }
      send('touchstart', 20)
      for (let step = 1; step <= steps; step++) {
        send('touchmove', 20 + (distance * step) / steps)
        await new Promise((resolve) => requestAnimationFrame(resolve))
      }
      await new Promise((resolve) => setTimeout(resolve, pause))
      send('touchend', 0)
    },
    { distance, steps: STEPS, pause: PAUSE_MS }
  )
}

test.beforeEach(async ({ page, isMobile }) => {
  test.skip(!isMobile || (page.viewportSize()?.width ?? 0) >= 640, 'phones only')
  await page.goto('/?tab=t1')
  await expect(page.getByText(ANSWER_TEXT)).toBeVisible()
})

test('a long swipe to the right goes back to the list', async ({ page }) => {
  await swipeRight(page, 250)
  await expect(page).not.toHaveURL(/tab=/)
  await expect(page.getByText(ANSWER_TEXT)).toBeHidden()
})

test('a short swipe springs back and keeps the chat', async ({ page }) => {
  await swipeRight(page, 60)
  await expect
    .poll(() =>
      page.getByText(ANSWER_TEXT).evaluate((el) => Math.round(el.getBoundingClientRect().left))
    )
    .toBeLessThan(60)
  await expect(page).toHaveURL(/tab=t1/)
})
