import { describe, expect, it } from 'vitest'
import { localPathOf } from '@/utils/localPath'

describe('localPathOf', () => {
  it('should take drive and home paths', () => {
    expect(localPathOf('C:\\me')).toBe('C:\\me')
    expect(localPathOf('d:/dev/x')).toBe('d:/dev/x')
    expect(localPathOf('~/dev/uni')).toBe('~/dev/uni')
    expect(localPathOf('/Users/jonas/dev')).toBe('/Users/jonas/dev')
  })

  it('should drop a line and column after the file', () => {
    expect(localPathOf('C:\\me\\a.ts:12:4')).toBe('C:\\me\\a.ts')
  })

  it('should leave file names, commands and routes alone', () => {
    expect(localPathOf('mano_v1_2.zip')).toBeNull()
    expect(localPathOf('npm run app:dev')).toBeNull()
    expect(localPathOf('/kalender')).toBeNull()
    expect(localPathOf('src/lib/markdown.ts')).toBeNull()
  })
})
