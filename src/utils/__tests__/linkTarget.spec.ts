import { describe, expect, it } from 'vitest'
import { isWebLink, linkTargetOf } from '../linkTarget'

describe('isWebLink', () => {
  it('should take absolute http, https and mailto links', () => {
    expect(isWebLink('https://a.dev/x')).toBe(true)
    expect(isWebLink('http://localhost:5173')).toBe(true)
    expect(isWebLink('mailto:jonas@example.com')).toBe(true)
  })

  it('should refuse other schemes and relative links', () => {
    expect(isWebLink('javascript:alert(1)')).toBe(false)
    expect(isWebLink('file:///etc/passwd')).toBe(false)
    expect(isWebLink('src/a.ts')).toBe(false)
    expect(isWebLink('#top')).toBe(false)
  })
})

describe('linkTargetOf', () => {
  it('should open a web link anywhere', () => {
    expect(linkTargetOf('https://a.dev', null)).toEqual({ kind: 'web', url: 'https://a.dev' })
  })

  it('should do nothing for an anchor', () => {
    expect(linkTargetOf('#setup', 'macOS', '/Users/jonas/dev')).toEqual({ kind: 'none' })
  })

  it('should do nothing for a path where no file manager can show it', () => {
    expect(linkTargetOf('src/a.ts', null, '/Users/jonas/dev')).toEqual({ kind: 'none' })
    expect(linkTargetOf('/Users/jonas/a.ts', null)).toEqual({ kind: 'none' })
  })

  it('should show an absolute path on this computer', () => {
    expect(linkTargetOf('/Users/jonas/dev/a.ts', 'macOS')).toEqual({
      kind: 'path',
      path: '/Users/jonas/dev/a.ts'
    })
    expect(linkTargetOf('C:%5Cme%5Ca.ts', 'Windows')).toEqual({
      kind: 'path',
      path: 'C:\\me\\a.ts'
    })
  })

  it('should resolve a relative path in the chat folder, without its line anchor', () => {
    expect(
      linkTargetOf('src/components/chat/ChatPane.vue#L240', 'macOS', '/Users/jonas/dev/bull')
    ).toEqual({ kind: 'path', path: '/Users/jonas/dev/bull/src/components/chat/ChatPane.vue' })
    expect(linkTargetOf('../other/a%20b.ts:12', 'Windows', 'C:\\me\\dev\\bull')).toEqual({
      kind: 'path',
      path: 'C:\\me\\dev\\other\\a b.ts'
    })
  })

  it('should read a line number after a file in the chat folder as a line, not a scheme', () => {
    expect(linkTargetOf('package.json:12', 'macOS', '/Volumes/Work/bull')).toEqual({
      kind: 'path',
      path: '/Volumes/Work/bull/package.json'
    })
  })

  it('should do nothing for a relative path without a chat folder', () => {
    expect(linkTargetOf('src/a.ts', 'macOS')).toEqual({ kind: 'none' })
  })

  it('should do nothing for other schemes and root-relative links', () => {
    expect(linkTargetOf('javascript:alert(1)', 'macOS', '/Users/jonas')).toEqual({ kind: 'none' })
    expect(linkTargetOf('/kalender', 'macOS', '/Users/jonas')).toEqual({ kind: 'none' })
  })

  it('should do nothing when the path climbs above the drive', () => {
    expect(linkTargetOf('../../x', 'Windows', 'C:\\me')).toEqual({ kind: 'none' })
  })
})
