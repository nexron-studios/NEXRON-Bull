import type { Locator } from '@playwright/test'
import { ANSWER_TEXT } from './fixtures/agentdAnswers'
import { expect, test } from './fixtures/fakeBridge'

const BACK = /^(Zurück|Back)/
const MENU = /menü|menu|mehr|more/i
const STEPS = 8
/** Longer than the window a flick is measured in, so only the distance decides. */
const PAUSE_MS = 150

/** Playwright has no swipe, and WebKit cannot construct touches: plain events that carry them. */
const drag = async (on: Locator, by: { x?: number; y?: number }) => {
  await on.evaluate(
    async (el, { dx, dy, steps, pause }) => {
      const send = (type: string, share: number) => {
        const event = new Event(type, { bubbles: true, cancelable: true })
        const touches =
          type === 'touchend' ? [] : [{ clientX: 20 + dx * share, clientY: 200 + dy * share }]
        el.dispatchEvent(Object.assign(event, { touches }))
      }
      send('touchstart', 0)
      for (let step = 1; step <= steps; step++) {
        send('touchmove', step / steps)
        await new Promise((resolve) => requestAnimationFrame(resolve))
      }
      await new Promise((resolve) => setTimeout(resolve, pause))
      send('touchend', 0)
    },
    { dx: by.x ?? 0, dy: by.y ?? 0, steps: STEPS, pause: PAUSE_MS }
  )
}

test.beforeEach(async ({ page, isMobile }) => {
  test.skip(!isMobile || (page.viewportSize()?.width ?? 0) >= 640, 'phones only')
  await page.goto('/?tab=t1')
  await expect(page.getByText(ANSWER_TEXT)).toBeVisible()
})

test('a long swipe to the right goes back to the list', async ({ page }) => {
  await drag(page.getByText(ANSWER_TEXT), { x: 250 })
  await expect(page).not.toHaveURL(/tab=/)
  await expect(page.getByText(ANSWER_TEXT)).toBeHidden()
})

test('a short swipe springs back and keeps the chat', async ({ page }) => {
  await drag(page.getByText(ANSWER_TEXT), { x: 60 })
  await expect
    .poll(() =>
      page.getByText(ANSWER_TEXT).evaluate((el) => Math.round(el.getBoundingClientRect().left))
    )
    .toBeLessThan(60)
  await expect(page).toHaveURL(/tab=t1/)
})

test('a sheet dragged away opens again and stays open under a tap', async ({ page }) => {
  const menu = page.getByRole('button', { name: MENU }).last()
  const title = page.getByRole('dialog').getByRole('heading').first()
  await menu.tap()
  await drag(title, { y: 400 })
  await expect(page.getByRole('dialog')).toBeHidden()

  await menu.tap()
  await expect(title).toBeVisible()
  await drag(title, { y: 0 })
  // Longer than the way off the screen takes.
  await page.waitForTimeout(600)
  await expect(title).toBeInViewport()
})

test('leaving while the chat springs back leaves the list in place', async ({ page }) => {
  await drag(page.getByText(ANSWER_TEXT), { x: 100 })
  // Not `tap`: that waits until the screen rests.
  await page.getByRole('button', { name: BACK }).dispatchEvent('click')
  await expect(page.getByText(ANSWER_TEXT)).toBeHidden()
  await expect
    .poll(() =>
      page
        .locator('.phone-under')
        .first()
        .evaluate((el) => Math.round(el.getBoundingClientRect().left))
    )
    .toBe(0)
})
