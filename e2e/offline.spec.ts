import { readdirSync } from 'node:fs'
import { expect, test } from './fixtures/fakeBridge'

test.use({ serviceWorkers: 'allow' })

// The worker reads the file names out of the build itself, so a change in how Vite writes them
// would leave pages out without anyone noticing until the server is away.
test('the service worker keeps every file of the build', async ({ page }) => {
  await page.goto('/')

  await expect
    .poll(() =>
      page.evaluate(async () => {
        const kept = await (await caches.open('bull-shell-v1')).keys()
        return kept.map(({ url }) => new URL(url).pathname).sort()
      })
    )
    .toEqual(['/', ...readdirSync('dist/assets').map((file) => `/assets/${file}`)].sort())
})
