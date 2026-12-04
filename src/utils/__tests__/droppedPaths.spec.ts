import { describe, expect, it } from 'vitest'
import {
  dropTextOf,
  fileNameOf,
  imageTypeOfPath,
  quotedPathOf,
  relativePathOf
} from '../droppedPaths'

describe('fileNameOf', () => {
  it('should take the last part of a Windows or a Unix path', () => {
    expect([fileNameOf('C:\\me\\a\\bericht.pdf'), fileNameOf('/Users/jo/a.txt')]).toEqual([
      'bericht.pdf',
      'a.txt'
    ])
  })
})

describe('imageTypeOfPath', () => {
  it('should know the image types the composer takes, in any case', () => {
    expect([imageTypeOfPath('C:\\a\\Shot.PNG'), imageTypeOfPath('/a/photo.jpeg')]).toEqual([
      'image/png',
      'image/jpeg'
    ])
  })

  it('should leave every other file to be a path', () => {
    expect([imageTypeOfPath('/a/scan.pdf'), imageTypeOfPath('/a/Makefile')]).toEqual([null, null])
  })
})

describe('quotedPathOf', () => {
  it('should quote a path with a space and leave others as they are', () => {
    expect([quotedPathOf('C:\\My Files\\a.pdf'), quotedPathOf('/a/b.pdf')]).toEqual([
      '"C:\\My Files\\a.pdf"',
      '/a/b.pdf'
    ])
  })
})

describe('relativePathOf', () => {
  it('should give a Windows path below the folder with slashes, ignoring case', () => {
    expect(relativePathOf('C:\\me\\Dev\\app\\src\\main.ts', 'c:\\me\\dev\\app\\')).toBe(
      'src/main.ts'
    )
  })

  it('should not count a sibling folder that starts with the same name', () => {
    expect(relativePathOf('/home/jo/app2/a.ts', '/home/jo/app')).toBeNull()
  })
})

describe('dropTextOf', () => {
  it('should mention a file in the chat folder like the @ menu does', () => {
    expect(dropTextOf('C:\\me\\app\\docs\\plan.md', 'C:\\me\\app')).toBe('@docs/plan.md')
  })

  it('should give a file elsewhere its full path, quoted when it has a space', () => {
    expect(dropTextOf('C:\\Users\\jo\\Downloads\\My Scan.pdf', 'C:\\me\\app')).toBe(
      '"C:\\Users\\jo\\Downloads\\My Scan.pdf"'
    )
  })

  it('should quote the full path of a file in the chat folder whose name has a space', () => {
    expect(dropTextOf('/home/jo/app/a b.md', '/home/jo/app')).toBe('"/home/jo/app/a b.md"')
  })
})
