// A drive path (`C:\me`, `D:/x`) or a home path (`~/dev`, `/Users/…`, `/home/…`). Other absolute
// POSIX paths stay text: in Claude's answers `/kalender` is more often a route than a folder.
const LOCAL_PATH = /^(?:[A-Za-z]:[\\/]|~\/|\/Users\/|\/home\/)/
// `C:\me\a.ts:12:4` points at a line; the file manager only takes the file.
const LINE_SUFFIX = /(?::\d+){1,2}$/

/** The path to show in the file manager, if `text` is a whole absolute path on a local disk. */
export const localPathOf = (text: string): string | null => {
  const path = text.trim()
  if (!LOCAL_PATH.test(path) || path.includes('\n')) return null
  return path.replace(LINE_SUFFIX, '')
}
