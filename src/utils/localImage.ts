import { IMAGE_EXTENSION } from '@/utils/attachments'

// `![[path]]` or `![[path|label]]`, as Obsidian writes an embed.
const EMBED = /!\[\[([^[\]|\n]+)(?:\|([^[\]\n]*))?\]\]/y
// `![label](C:\out\a.png)`: read before markdown-it does, which takes the `\` in `C:\_out` for an
// escape and drops it.
const WINDOWS_IMAGE = /!\[([^[\]\n]*)\]\(<?([a-z]:\\[^()<>\n]*)>?\)/iy
// Obsidian's `|300` or `|300x200` is a size, not a label.
const EMBED_SIZE = /^\d+(?:x\d+)?$/
// More than one letter before the colon: `C:` is a drive.
const URL_SCHEME = /^[a-z][a-z\d+.-]+:/i
// `//host/a.png` is a web address, `\\host\a.png` a network share; neither loads by itself.
const DOUBLE_SLASH = /^[\\/]{2}/

const decoded = (src: string): string => {
  try {
    return decodeURIComponent(src)
  } catch {
    // A lone `%` that is no escape: the path as written.
    return src
  }
}

/** The part of a path after its last folder. */
export const fileNameOfPath = (path: string): string => path.split(/[\\/]/).at(-1) ?? path

const isLocalImage = (path: string): boolean =>
  IMAGE_EXTENSION.test(path) && !URL_SCHEME.test(path) && !DOUBLE_SLASH.test(path)

/** The file an image's `src` names, `null` for a web address or anything but a picture. */
export const localImagePathOf = (src: string): string | null => {
  const path = decoded(src)
  return isLocalImage(path) ? path : null
}

const matchAt = (pattern: RegExp, text: string, at: number): RegExpExecArray | null => {
  pattern.lastIndex = at
  return pattern.exec(text)
}

/** The embedded picture that starts at `at`; `length` is what it takes up in `text`. */
export const embedAt = (
  text: string,
  at: number
): { path: string; label: string; length: number } | null => {
  const embed = matchAt(EMBED, text, at)
  const windowsImage = embed ? null : matchAt(WINDOWS_IMAGE, text, at)
  const match = embed ?? windowsImage
  const path = (embed?.[1] ?? decoded(windowsImage?.[2] ?? '')).trim()
  if (!match || !path || !isLocalImage(path)) return null
  const label = (embed?.[2] ?? windowsImage?.[1])?.trim() ?? ''
  return {
    path,
    label: label && !EMBED_SIZE.test(label) ? label : fileNameOfPath(path),
    length: match[0].length
  }
}
