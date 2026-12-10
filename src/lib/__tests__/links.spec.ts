import { beforeEach, describe, expect, it, vi } from 'vitest'
import { openUrl } from '@tauri-apps/plugin-opener'
import { openLink } from '../links'

vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn() }))
vi.mock('@/lib/platform', () => ({ isDesktopApp: () => true }))

describe('openLink', () => {
  beforeEach(() => vi.mocked(openUrl).mockClear())

  it('should hand a web link to the system browser', async () => {
    await openLink('https://a.dev/x')
    expect(openUrl).toHaveBeenCalledWith('https://a.dev/x')
  })

  it('should refuse a link that is no web or mail link', async () => {
    await expect(openLink('javascript:alert(1)')).rejects.toThrow(
      'Bull only opens web and mail links.'
    )
    expect(openUrl).not.toHaveBeenCalled()
  })
})
