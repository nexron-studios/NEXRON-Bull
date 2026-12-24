import { describe, expect, it } from 'vitest'
import { embedAt, localImagePathOf } from '../localImage'

describe('localImagePathOf', () => {
  it('should decode the path markdown-it encoded', () => {
    expect(localImagePathOf('C:%5Cme%5Cb%C3%A4r%20%231.png')).toBe('C:\\me\\bär #1.png')
    expect(localImagePathOf('out/100%.webp')).toBe('out/100%.webp')
  })

  it('should refuse web addresses, network shares and other files', () => {
    const refused = [
      'https://x.test/a.png',
      'data:image/png;base64,a.png',
      '//x.test/a.png',
      '%5C%5Chost%5Ca.png',
      'a.md'
    ]
    expect(refused.map(localImagePathOf)).toEqual([null, null, null, null, null])
  })
})

describe('embedAt', () => {
  it('should read the embed at that position and take a size for no label', () => {
    expect(embedAt('ab ![[x/a.png|300]] c', 3)).toEqual({
      path: 'x/a.png',
      label: 'a.png',
      length: 16
    })
    expect(embedAt('ab ![[a.png]]', 0)).toBeNull()
  })

  it('should keep every backslash of a Windows path', () => {
    expect(embedAt('![Shot](C:\\me\\.claude\\_out (1).png)', 0)).toBeNull()
    expect(embedAt('![Shot](C:\\me\\.claude\\_out\\a b.png) c', 0)).toEqual({
      path: 'C:\\me\\.claude\\_out\\a b.png',
      label: 'Shot',
      length: 35
    })
    expect(embedAt('![x](C:\\my%20out\\a.png)', 0)?.path).toBe('C:\\my out\\a.png')
    // No drive: the backslash is a markdown escape, which markdown-it resolves.
    expect(embedAt('![x](out/side\\_view.png)', 0)).toBeNull()
    expect(embedAt('![x](\\\\host\\a.png)', 0)).toBeNull()
  })
})
