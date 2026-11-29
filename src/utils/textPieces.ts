/**
 * What a highlighted run of text stands for: a mentioned file, an attached image, or dictated
 * words Claude is still recognising.
 */
export type HighlightMark =
  | { kind: 'mention' }
  | { kind: 'interim' }
  | {
      kind: 'image'
      /** The image's number in the reference, from 1 */
      n: number
      /** The shortened name as the reference shows it */
      name: string
      /** Thumbnail as a data URL */
      src: string
    }

export type Highlight = HighlightMark & { start: number; end: number }

export interface TextPiece {
  text: string
  /** `null` for plain text */
  mark: HighlightMark | null
}

/** The text cut into plain runs and highlights; a highlight overlapping an earlier one is left out. */
export const textPiecesOf = (text: string, highlights: readonly Highlight[]): TextPiece[] => {
  const pieces: TextPiece[] = []
  let from = 0
  for (const { start, end, ...mark } of [...highlights].sort((a, b) => a.start - b.start)) {
    if (start < from) continue
    if (start > from) pieces.push({ text: text.slice(from, start), mark: null })
    pieces.push({ text: text.slice(start, end), mark })
    from = end
  }
  if (from < text.length) pieces.push({ text: text.slice(from), mark: null })
  return pieces
}

/** A piece as drawn: an image reference may take the space behind it into its chip. */
export interface DrawnPiece extends TextPiece {
  /** The space after an image reference, drawn under its chip; empty otherwise */
  trailing: string
}

const isSpaceAfterChip = (piece: TextPiece | undefined, next: TextPiece | undefined) =>
  piece?.mark?.kind === 'image' && next?.mark === null && next.text.startsWith(' ')

/**
 * The pieces with the space after each image reference moved under its chip, so the next word
 * starts right at the chip's edge, the way a tag ends. The text itself keeps the space.
 */
export const drawnPiecesOf = (pieces: readonly TextPiece[]): DrawnPiece[] =>
  pieces.flatMap((piece, index) => {
    const text = isSpaceAfterChip(pieces[index - 1], piece) ? piece.text.slice(1) : piece.text
    const trailing = isSpaceAfterChip(piece, pieces[index + 1]) ? ' ' : ''
    return text || trailing ? [{ ...piece, text, trailing }] : []
  })
