import type { ImageType } from '@/utils/content'

const IMAGE_TYPE_BY_EXTENSION: Readonly<Record<string, ImageType>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp'
}
const SEPARATOR = /[\\/]/
const WHITESPACE = /\s/
// Windows paths are compared without case, and both separators mean the same there.
const DRIVE = /^[a-z]:[\\/]/i

/** The last part of a path, `\` and `/` alike. */
export const fileNameOf = (path: string): string => path.split(SEPARATOR).at(-1) ?? path

/** The attachment type of an image the composer takes, by its name; `null` for anything else. */
export const imageTypeOfPath = (path: string): ImageType | null =>
  IMAGE_TYPE_BY_EXTENSION[fileNameOf(path).split('.').at(-1)?.toLowerCase() ?? ''] ?? null

/** A path as Claude reads it in a prompt: quoted when a space would end it. */
export const quotedPathOf = (path: string): string => (WHITESPACE.test(path) ? `"${path}"` : path)

/** `path` below `cwd`, with `/`, or `null` when it lies elsewhere. */
export const relativePathOf = (path: string, cwd: string): string | null => {
  const isWindows = DRIVE.test(path)
  const normal = (value: string) => {
    const slashed = value.replaceAll('\\', '/').replace(/\/+$/, '')
    return isWindows ? slashed.toLowerCase() : slashed
  }
  const folder = `${normal(cwd)}/`
  if (!normal(path).startsWith(folder)) return null
  return path.replaceAll('\\', '/').slice(folder.length)
}

/**
 * What a dropped file becomes in the prompt: a file in the chat's folder the same `@path` the `@`
 * menu writes, so Claude reads it along; anything else its full path, for Claude to open.
 */
export const dropTextOf = (path: string, cwd: string): string => {
  const relative = relativePathOf(path, cwd)
  if (relative && !WHITESPACE.test(relative)) return `@${relative}`
  return quotedPathOf(path)
}
