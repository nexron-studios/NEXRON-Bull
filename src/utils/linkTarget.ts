import { localPathOf, withoutLineSuffix } from '@/utils/localPath'
import type { SystemName } from '@/utils/platform'

/** What a click on a link in Claude's answer does. */
export type LinkTarget =
  { kind: 'web'; url: string } | { kind: 'path'; path: string } | { kind: 'none' }

// The schemes the opener capability allows: the system browser or the mail app takes them.
const WEB_LINK_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:', 'mailto:'])
const FRAGMENT = /#.*$/s
const SCHEME = /^[a-z][a-z\d+.-]*:/i
const ROOTED = /^[\\/]/
const SEPARATORS = /[\\/]+/
const NONE: LinkTarget = { kind: 'none' }

/** Whether `href` is an absolute web or mail link, the only kind Bull hands to another app. */
export const isWebLink = (href: string): boolean =>
  URL.canParse(href) && WEB_LINK_PROTOCOLS.has(new URL(href).protocol)

const decodedPath = (href: string): string => {
  try {
    return decodeURI(href)
  } catch {
    // A lone `%` that is no escape: the path as written is still the best guess.
    return href
  }
}

// `folder` plus a relative path, `.` and `..` resolved; `null` when `..` climbs above the root.
const joinedPath = (folder: string, relative: string, system: SystemName): string | null => {
  const segments = folder.split(SEPARATORS).filter(Boolean)
  for (const segment of relative.split(SEPARATORS)) {
    if (segment === '..') {
      if (segments.length <= 1) return null
      segments.pop()
    } else if (segment && segment !== '.') segments.push(segment)
  }
  if (system === 'Windows') return segments.join('\\')
  return `${folder.startsWith('/') ? '/' : ''}${segments.join('/')}`
}

/**
 * Where a link in Claude's answer leads, from its `href` as written (not as the browser resolved
 * it against Bull's own address). Web and mail links open outside Bull. With `system` (a chat on
 * this computer, in the app) a path opens in the file manager: an absolute one as it is, a
 * relative one inside the chat's `folder`. An anchor and everything else do nothing.
 */
export const linkTargetOf = (
  href: string,
  system: SystemName | null,
  folder: string | null = null
): LinkTarget => {
  if (isWebLink(href)) return { kind: 'web', url: href }
  if (!system) return NONE
  const path = decodedPath(href.replace(FRAGMENT, ''))
  if (!path) return NONE
  const absolute = localPathOf(path, system)
  if (absolute) return { kind: 'path', path: absolute }
  // `package.json:12` names a line, not a scheme.
  const file = withoutLineSuffix(path)
  if (!folder || SCHEME.test(file) || ROOTED.test(file)) return NONE
  // The chat's folder is a real folder on this disk, wherever it is (`/Volumes/…` too).
  const joined = joinedPath(folder, file, system)
  return joined ? { kind: 'path', path: joined } : NONE
}
