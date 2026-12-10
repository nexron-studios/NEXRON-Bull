/** A PowerShell literal: a quote inside is doubled, so a home folder like O'Brien stays one string. */
export const powershellStringOf = (value: string): string => `'${value.replaceAll("'", "''")}'`

/** A POSIX shell literal: a quote inside ends the string, adds an escaped quote and reopens it. */
export const posixStringOf = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
