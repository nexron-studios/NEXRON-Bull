import { describe, expect, it } from 'vitest'
import { localPathOf } from '../localPath'

describe('localPathOf', () => {
  it('should take drive paths on Windows', () => {
    expect(localPathOf('C:\\me', 'Windows')).toBe('C:\\me')
    expect(localPathOf('d:/dev/x', 'Windows')).toBe('d:/dev/x')
    expect(localPathOf('/Users/jonas/dev', 'Windows')).toBeNull()
  })

  it('should take home paths on macOS and Linux', () => {
    expect(localPathOf('~/dev/uni', 'macOS')).toBe('~/dev/uni')
    expect(localPathOf('/home/jonas/dev', 'Linux')).toBe('/home/jonas/dev')
    expect(localPathOf('C:\\me', 'macOS')).toBeNull()
  })

  it('should drop a line and column after the file', () => {
    expect(localPathOf('C:\\me\\a.ts:12:4', 'Windows')).toBe('C:\\me\\a.ts')
  })

  it('should leave file names, commands and routes alone', () => {
    expect(localPathOf('mano_v1_2.zip', 'Windows')).toBeNull()
    expect(localPathOf('npm run app:dev', 'Windows')).toBeNull()
    expect(localPathOf('/kalender', 'macOS')).toBeNull()
    expect(localPathOf('src/lib/markdown.ts', 'Linux')).toBeNull()
  })
})
