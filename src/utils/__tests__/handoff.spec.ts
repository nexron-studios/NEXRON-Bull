import { describe, expect, it } from 'vitest'
import { handoffBodyOf, isHandoffNote, isSummaryRequest } from '../handoff'

describe('handoff', () => {
  const note =
    '[Bull: Kontowechsel] Dieser Chat geht hier weiter.\n\n## Arbeitsstand\nOrdner: C:/work\n\n---\n'

  it('should recognise the note a moved chat starts with', () => {
    expect([isHandoffNote(note), isHandoffNote('Bau den Kalender')]).toEqual([true, false])
  })

  it('should recognise the request for a summary', () => {
    expect(isSummaryRequest('[Bull: Übergabe vorbereiten] Dein Konto ist fast am Limit.')).toBe(
      true
    )
  })

  it('should show the note without its marker and separator', () => {
    expect(handoffBodyOf(note)).toBe(
      'Dieser Chat geht hier weiter.\n\n## Arbeitsstand\nOrdner: C:/work'
    )
  })
})
