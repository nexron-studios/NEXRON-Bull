// The texts agentd puts into a chat around a move to another account (`agentd/src/handoff.rs`).
const NOTE_MARKER = '[Bull: Kontowechsel]'
const SUMMARY_REQUEST_MARKER = '[Bull: Übergabe vorbereiten]'
const NOTE_END = /\n---\n?$/

/** The note a long chat starts with on its new account, ahead of the first prompt there. */
export const isHandoffNote = (text: string): boolean => text.startsWith(NOTE_MARKER)

/** agentd's request for a summary once the account passed 90 %. */
export const isSummaryRequest = (text: string): boolean => text.startsWith(SUMMARY_REQUEST_MARKER)

/** The note without its marker and the separator agentd puts before the prompt. */
export const handoffBodyOf = (text: string): string =>
  text.slice(NOTE_MARKER.length).replace(NOTE_END, '').trim()
