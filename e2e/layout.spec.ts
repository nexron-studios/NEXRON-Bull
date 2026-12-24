import { test as plain, type Page } from '@playwright/test'
import { ANSWER_TEXT, OPEN_CHAT_TITLE } from './fixtures/agentdAnswers'
import { expect, OFFLINE_MACHINE, test } from './fixtures/fakeBridge'

/** Every screen of the app, each waited for by something only its data renders. */
const SCREENS: { path: string; ready: (page: Page) => ReturnType<Page['getByText']> }[] = [
  { path: '/', ready: (page) => page.getByText(OPEN_CHAT_TITLE).filter({ visible: true }).first() },
  { path: '/?tab=t1', ready: (page) => page.getByText(ANSWER_TEXT) },
  {
    path: '/overview',
    ready: (page) => page.getByText('demo-app').filter({ visible: true }).first()
  },
  { path: '/usage', ready: (page) => page.getByText('demo-app').filter({ visible: true }).first() },
  { path: '/settings', ready: (page) => page.getByRole('heading', { level: 1 }) },
  { path: '/settings/accounts', ready: (page) => page.getByText('work@example.com') },
  { path: '/settings/limits', ready: (page) => page.getByRole('switch').first() },
  { path: '/settings/notifications', ready: (page) => page.getByRole('switch').first() },
  { path: '/settings/worktrees', ready: (page) => page.getByRole('textbox') },
  { path: '/settings/appearance', ready: (page) => page.getByRole('heading', { level: 1 }) }
]

const expectLayoutHolds = async (page: Page, isMobile: boolean) => {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth
  )
  expect(overflow, 'horizontal overflow in px').toBe(0)
  if (!isMobile) return
  const zooming = await page
    .locator('input:visible, textarea:visible, select:visible')
    .evaluateAll((fields) =>
      fields
        .filter((field) => parseFloat(getComputedStyle(field).fontSize) < 16)
        .map((field) => field.outerHTML.slice(0, 80))
    )
  expect(zooming, 'inputs that make iOS zoom').toEqual([])
}

for (const { path, ready } of SCREENS) {
  test(`layout holds on ${path}`, async ({ page, isMobile }) => {
    await page.goto(path)
    await expect(ready(page)).toBeVisible()
    await expectLayoutHolds(page, isMobile)
  })
}

test.describe('with five machines', () => {
  test.use({ machines: ['mac', 'studio-pc', 'workstation-in-the-office', OFFLINE_MACHINE] })

  test('the machine tabs scroll to the picked one and say it is out of reach', async ({
    page,
    isMobile
  }, { project }) => {
    await page.goto('/')
    // The tablet keeps its sidebar in a drawer.
    if (project.name === 'tablet')
      await page.getByRole('button', { name: /Open sidebar|Seitenleiste öffnen/ }).click()
    const tab = page.getByRole('tab', { name: OFFLINE_MACHINE }).filter({ visible: true })
    await expect(tab).toContainText(/not reachable|nicht erreichbar/)
    await tab.click()
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await expect(tab).toBeInViewport({ ratio: 0.95 })
    await expect(page.getByRole('tabpanel').filter({ visible: true })).toContainText(
      new RegExp(`${OFFLINE_MACHINE} (unreachable|nicht erreichbar)`)
    )
    await expectLayoutHolds(page, isMobile)
  })

  test('the tab bar shows only the picked machine and brings its chat back', async ({ page }, {
    project
  }) => {
    test.skip(!['desktop', 'wide'].includes(project.name), 'needs sidebar and tab bar side by side')
    await page.goto('/?tab=t1')
    const bar = page.getByRole('navigation', { name: 'Bull', exact: true })
    await expect(bar.getByText(OPEN_CHAT_TITLE)).toBeVisible()
    await expect(page.getByText(ANSWER_TEXT)).toBeVisible()

    await page.getByRole('tab', { name: OFFLINE_MACHINE }).click()
    await expect(bar.getByText(OPEN_CHAT_TITLE)).toHaveCount(0)
    await expect(page.getByText(ANSWER_TEXT)).toHaveCount(0)

    // Still so after a restart: no other machine's chat fills the empty view.
    await page.goto('/')
    const offline = page.getByRole('tab', { name: OFFLINE_MACHINE })
    await expect(offline).toHaveAttribute('aria-selected', 'true')
    await expect(bar.getByText(OPEN_CHAT_TITLE)).toHaveCount(0)

    // Focus alone, as when the window comes back, picks nothing.
    await page.getByRole('tab').first().focus()
    await expect(offline).toHaveAttribute('aria-selected', 'true')

    await page.getByRole('tab').first().click()
    await expect(bar.getByText(OPEN_CHAT_TITLE)).toBeVisible()
    await expect(page.getByText(ANSWER_TEXT)).toBeVisible()
  })

  test('the picked tab is in view when the list was hidden at first', async ({ page }, {
    project
  }) => {
    test.skip(!project.name.startsWith('phone'), 'only the phone hides the list behind a page')
    await page.addInitScript(
      (machine) => localStorage.setItem('bull.sidebar.machine', machine),
      OFFLINE_MACHINE
    )
    await page.goto('/usage')
    await expect(page.getByText('demo-app').filter({ visible: true }).first()).toBeVisible()
    await page.getByRole('link', { name: 'Chats' }).click()
    const tab = page.getByRole('tab', { name: OFFLINE_MACHINE }).filter({ visible: true })
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await expect(tab).toBeInViewport({ ratio: 0.95 })
  })
})

// Without a stored token Bull asks for one; this screen needs no bridge.
plain('layout holds on the token screen', async ({ page, isMobile }) => {
  await page.goto('/')
  await expect(page.getByRole('textbox')).toBeVisible()
  await expectLayoutHolds(page, isMobile)
})
