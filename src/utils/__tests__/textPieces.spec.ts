import { describe, expect, it } from 'vitest'
import { drawnPiecesOf, textPiecesOf } from '../textPieces'

const IMAGE = { kind: 'image', n: 1, name: 'a.png', src: 'data:image/png;base64,AA' } as const

describe('textPiecesOf', () => {
  it('should cut the text into plain runs and highlights in text order', () => {
    expect(
      textPiecesOf('see @a.ts and [Bild 1]', [
        { start: 14, end: 22, ...IMAGE },
        { start: 4, end: 9, kind: 'mention' }
      ])
    ).toEqual([
      { text: 'see ', mark: null },
      { text: '@a.ts', mark: { kind: 'mention' } },
      { text: ' and ', mark: null },
      {
        text: '[Bild 1]',
        mark: { kind: 'image', n: 1, name: 'a.png', src: 'data:image/png;base64,AA' }
      }
    ])
  })

  it('should leave out a highlight overlapping an earlier one', () => {
    expect(
      textPiecesOf('abcdef', [
        { start: 0, end: 4, kind: 'mention' },
        { start: 2, end: 6, kind: 'mention' }
      ])
    ).toEqual([
      { text: 'abcd', mark: { kind: 'mention' } },
      { text: 'ef', mark: null }
    ])
  })

  it('should give back the whole text when nothing is highlighted', () => {
    expect(textPiecesOf('plain', [])).toEqual([{ text: 'plain', mark: null }])
  })
})

describe('drawnPiecesOf', () => {
  it('should move the space after an image reference under its chip', () => {
    expect(
      drawnPiecesOf([
        { text: '[Bild 1]', mark: IMAGE },
        { text: ' was ist das', mark: null }
      ])
    ).toEqual([
      { text: '[Bild 1]', mark: IMAGE, trailing: ' ' },
      { text: 'was ist das', mark: null, trailing: '' }
    ])
  })

  it('should drop a plain piece that was only the space', () => {
    expect(
      drawnPiecesOf([
        { text: '[Bild 1]', mark: IMAGE },
        { text: ' ', mark: null },
        { text: '[Bild 2]', mark: IMAGE }
      ])
    ).toEqual([
      { text: '[Bild 1]', mark: IMAGE, trailing: ' ' },
      { text: '[Bild 2]', mark: IMAGE, trailing: '' }
    ])
  })

  it('should leave a line break after an image reference in the text', () => {
    expect(
      drawnPiecesOf([
        { text: '[Bild 1]', mark: IMAGE },
        { text: '\nweiter', mark: null }
      ])
    ).toEqual([
      { text: '[Bild 1]', mark: IMAGE, trailing: '' },
      { text: '\nweiter', mark: null, trailing: '' }
    ])
  })
})
