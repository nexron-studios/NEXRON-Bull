import { openUrl } from '@tauri-apps/plugin-opener'
import i18n from '@/i18n'
import { isDesktopApp } from '@/lib/platform'
import { isWebLink } from '@/utils/linkTarget'

/**
 * Opens a web or mail link outside Bull: in the app through the system browser, in a browser in a
 * new tab, without handing the opened page a way back to this one.
 */
export const openLink = async (url: string): Promise<void> => {
  // Only what the opener capability allows: a `javascript:` or `file:` url never reaches `window.open`.
  if (!isWebLink(url)) throw new Error(i18n.global.t('errors.link_refused'))
  if (isDesktopApp()) return openUrl(url)
  window.open(url, '_blank', 'noopener,noreferrer')
}
