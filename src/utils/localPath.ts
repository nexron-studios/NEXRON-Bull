import type { SystemName } from '@/utils/platform'

// Windows takes drive paths (`C:\me`, `D:/x`); elsewhere home paths (`~/dev`, `/Users/…`,
// `/home/…`). Other absolute POSIX paths stay text: `/kalender` is more often a route than a folder.
const WINDOWS_PATH = /^[A-Za-z]:[\\/]/
const POSIX_HOME_PATH = /^(?:~|\/Users|\/home)\//
// `C:\me\a.ts:12:4` points at a line; the file manager only takes the file.
const LINE_SUFFIX = /(?::\d+){1,2}$/

/** `path` without a `:line` or `:line:column` after the file. */
export const withoutLineSuffix = (path: string): string => path.replace(LINE_SUFFIX, '')

/** The path to show in the file manager, if `text` is a whole absolute path on this system's disk. */
export const localPathOf = (text: string, system: SystemName): string | null => {
  const path = text.trim()
  const pattern = system === 'Windows' ? WINDOWS_PATH : POSIX_HOME_PATH
  if (!pattern.test(path) || path.includes('\n')) return null
  return withoutLineSuffix(path)
}
