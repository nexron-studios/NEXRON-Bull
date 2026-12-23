import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/fakeBridge'

const drag = async (page: Page, from: [number, number], to: [number, number]) => {
  await page.mouse.move(...from)
  await page.mouse.down()
  await page.mouse.move(...to, { steps: 5 })
  await page.mouse.up()
}

test('only a pin or a frame asks for a note, and no mark resizes the image', async ({
  page,
  isMobile
}) => {
  test.skip(isMobile, 'the phone sheet has no list under the image')
  await page.goto('/?tab=t1')
  await expect(page.getByRole('combobox', { name: 'Message to Claude' })).toBeVisible()
  // As large as the window, so the preview has to scale it down and would show a lost pixel.
  const buffer = await page.screenshot()
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer })
  await page.getByRole('button', { name: 'View shot.png' }).first().click()

  const canvas = page.getByRole('dialog').locator('canvas')
  const note = page.getByRole('textbox', { name: 'Note on this spot', exact: true })
  await expect(canvas).toBeVisible()
  await page.waitForTimeout(400)
  const before = await canvas.boundingBox()
  if (!before) throw new Error('the canvas has no box')
  const at = (x: number, y: number): [number, number] => [
    before.x + before.width * x,
    before.y + before.height * y
  ]

  await drag(page, at(0.1, 0.1), at(0.3, 0.3))
  await expect(note).toHaveCount(0)

  await page.getByRole('button', { name: 'Frame' }).click()
  await drag(page, at(0.4, 0.2), at(0.6, 0.4))
  await expect(note).toBeFocused()
  await page.keyboard.press('Enter')

  await page.getByRole('button', { name: 'Pin' }).click()
  for (const [index, x] of [0.15, 0.35, 0.55].entries()) {
    await page.mouse.click(...at(x, 0.7))
    await expect(note).toBeFocused()
    await page.keyboard.type(`note ${index + 1}`)
    await page.keyboard.press('Enter')
  }
  expect(await canvas.boundingBox()).toEqual(before)

  const list = page.getByRole('button', { name: 'Notes 3' })
  await list.click()
  const listed = page.getByRole('listitem').getByRole('textbox')
  await expect(listed).toHaveCount(3)
  // Undo brings a removed mark back from inside the list too.
  await page.getByRole('button', { name: 'Remove mark 1' }).click()
  await expect(listed).toHaveCount(2)
  await page.keyboard.press('ControlOrMeta+z')
  await expect(listed).toHaveCount(3)
  await page.getByRole('button', { name: 'Remove mark 1' }).click()
  await expect(listed).toHaveCount(2)
  await page.keyboard.press('Escape')
  await expect(listed).toHaveCount(0)
  await expect(canvas).toBeVisible()

  // Leaving works the first time, and the marks are still there afterwards.
  await page.keyboard.press('Escape')
  await expect(canvas).toHaveCount(0)
  await page.getByRole('button', { name: 'View shot.png' }).first().click()
  await expect(page.getByRole('button', { name: 'Notes 2' })).toBeVisible()

  // The first hint fades out once the preview is open again.
  const addThem = page.getByRole('button', { name: 'Add them' })
  await expect(addThem).toHaveCount(0)
  await page.keyboard.press('Escape')
  await addThem.click()
  await expect(page.getByRole('button', { name: 'View shot.png, marked' }).first()).toBeVisible()
})

test('the phone shows kept marks again', async ({ page, isMobile }, { project }) => {
  test.skip(!isMobile || project.name === 'tablet', 'only the phone switches to marking')
  await page.goto('/?tab=t1')
  await expect(page.getByRole('combobox', { name: 'Message to Claude' })).toBeVisible()
  const buffer = await page.screenshot()
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer })
  await page.getByRole('button', { name: 'View shot.png' }).first().click()
  const canvas = page.getByRole('dialog').locator('canvas')
  await expect(canvas).toBeVisible()
  await page.getByRole('button', { name: 'Pin' }).click()
  await canvas.click()
  await page.keyboard.press('Enter')

  await page.keyboard.press('Escape')
  await expect(canvas).toHaveCount(0)
  await page.getByRole('button', { name: 'View shot.png' }).first().click()
  await expect(canvas).toBeVisible()
  await expect(page.getByRole('button', { name: 'Send', exact: true }).last()).toBeEnabled()
})
