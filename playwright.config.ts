import { defineConfig, devices } from '@playwright/test'

const PORT = 4173

// The layout at every width the house rules check (`frontend/testing.md`). WebKit stays: Tauri on
// macOS and Bull on the iPhone render with it. Serves the build, so `npm run build` comes first.
export default defineConfig({
  testDir: 'e2e',
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? 'github' : 'list',
  use: { baseURL: `http://localhost:${PORT}`, serviceWorkers: 'block' },
  projects: [
    { name: 'phone-small', use: { ...devices['Galaxy S8'] } },
    { name: 'phone', use: { ...devices['iPhone 13'] } },
    { name: 'tablet', use: { ...devices['iPad Mini'] } },
    {
      name: 'desktop',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } }
    },
    { name: 'wide', use: { ...devices['Desktop Chrome'], viewport: { width: 1800, height: 1000 } } }
  ],
  webServer: {
    command: `npx vite preview --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    // 4173 is every Vite project's preview port: never test whatever else runs there.
    reuseExistingServer: false
  }
})
