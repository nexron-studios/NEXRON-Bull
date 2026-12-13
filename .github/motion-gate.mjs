// Checks the frontend against Rules/frontend/motion.md and turns breaches into a CI gate.
// Blocking: `transition-all` / `transition: all`, a UI duration over 300 ms, no
// `prefers-reduced-motion: reduce` block. A literal duration inside the bands only
// annotates the PR: it looks right today but drifts from the motion tokens.
// A deliberate exception carries `motion-gate-ignore: <reason>` on its line or the line above.
// Usage: node motion-gate.mjs <src-dir> [<dir> ...]

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const MAX_UI_DURATION_MS = 300
// Below this a duration switches motion off (reduced-motion overrides, `duration-0`) instead of animating
const MIN_ANIMATED_MS = 10
const SOURCE_EXTENSIONS = new Set(['.vue', '.ts', '.css'])
const SKIPPED_DIRS = new Set(['node_modules', 'dist', '__tests__'])
const SKIPPED_FILES = /\.(spec|test)\.ts$|\.d\.ts$/
// The token layer defines the numbers everything else references; the vault's motion.css
// ships documented literals (springs, shake, fallbacks) that are the source, not a breach.
const TOKEN_FILES = new Set(['tokens.css', 'motion.css'])
const IGNORE_MARK = 'motion-gate-ignore'
const REDUCED_MOTION_BLOCK = /@media[^{]*prefers-reduced-motion\s*:\s*reduce/

const TAILWIND_DURATION = /(?<![\w-])duration-(\d+|\[[^\]\s]+\])/g
const TAILWIND_TRANSITION_ALL = /(?<![\w-])transition-all(?![\w-])/g
const TAILWIND_ARBITRARY = /\[(transition|animation)(-duration|-property)?:([^\]\s]+)\]/g
const TAILWIND_ARBITRARY_ANIMATION = /(?<![\w-])animate-\[([^\]\s]+)\]/g
// `[` and `.` excluded: arbitrary Tailwind properties and selectors are handled above
const CSS_DECLARATION =
  /(?<![\w\-[.])(transition|animation)(-duration|-property)?\s*:\s*([^;{}"'`]*)/g

const blankOut = (text) => text.replace(/[^\n]/g, ' ')

// Comments go before scanning (prose like "`transition: all` is banned" is not code); offsets stay intact
const stripComments = (text) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, blankOut)
    .replace(/<!--[\s\S]*?-->/g, blankOut)
    .replace(/(^|\s)\/\/.*$/gm, (match, lead) => lead + blankOut(match.slice(lead.length)))

const parseMs = (token) => {
  const match = /^(\d*\.?\d+)(ms|s)$/.exec(token)
  if (!match) return null
  return Number(match[1]) * (match[2] === 's' ? 1000 : 1)
}

// Splits on a separator outside parentheses, so `cubic-bezier(0.2, 0, 0, 1)` stays one token
const splitTopLevel = (value, isSeparator) => {
  const parts = []
  let depth = 0
  let start = 0
  for (let i = 0; i <= value.length; i++) {
    const char = value[i]
    if (char === '(') depth++
    if (char === ')') depth--
    if (i < value.length && (depth > 0 || !isSeparator(char))) continue
    if (i > start) parts.push({ text: value.slice(start, i), start })
    start = i + 1
  }
  return parts
}

const isComma = (char) => char === ','
const isSpace = (char) => /\s/.test(char)

const durationIssue = (ms, offset, { isTokenFile, isLinear }) => {
  if (isTokenFile || ms < MIN_ANIMATED_MS) return null
  if (ms > MAX_UI_DURATION_MS && !isLinear) {
    return {
      offset,
      level: 'error',
      rule: 'duration-over-300ms',
      message: `${ms} ms is longer than the 300 ms ceiling. Use a motion token, or mark a deliberate exception (hero reveal, scene transition) with ${IGNORE_MARK}: <reason>.`
    }
  }
  return {
    offset,
    level: 'warning',
    rule: 'fixed-duration',
    message: `Literal ${ms} ms instead of a motion token (var(--duration-*)).`
  }
}

const transitionAllIssue = (offset) => ({
  offset,
  level: 'error',
  rule: 'transition-all',
  message:
    'Transitions on `all` animate properties nobody chose. Name them (transform, opacity, or a colour list).'
})

// A duration is a literal time or a duration token; in a shorthand the time after it is the delay
const isDuration = (token) => parseMs(token) !== null || token.startsWith('var(--duration-')

// Returns issues with offsets relative to `value`
const checkDeclaration = (property, suffix, value, isTokenFile) => {
  const issues = []
  for (const part of splitTopLevel(value, isComma)) {
    const tokens = splitTopLevel(part.text, isSpace).filter((token) => token.text !== '!important')
    if (tokens.length === 0) continue
    const at = (token) => part.start + token.start

    if (suffix === '-property') {
      if (tokens[0].text === 'all') issues.push(transitionAllIssue(at(tokens[0])))
      continue
    }
    if (suffix === '-duration') {
      const ms = parseMs(tokens[0].text)
      const issue =
        ms === null ? null : durationIssue(ms, at(tokens[0]), { isTokenFile, isLinear: false })
      if (issue) issues.push(issue)
      continue
    }
    // Shorthand: the first time is the duration, a second one is the delay
    const isLoop = tokens.some((token) => token.text === 'infinite')
    if (isLoop) continue
    // A fill that stands for elapsed time (progress, hold to confirm) is the one linear exception
    const isLinear = tokens.some(
      (token) => token.text === 'linear' || token.text.startsWith('steps(')
    )
    const isImplicitAll = property === 'transition' && isDuration(tokens[0].text)
    const allToken = tokens.find((token) => token.text === 'all')
    if (property === 'transition' && (allToken || isImplicitAll)) {
      issues.push(transitionAllIssue(at(allToken ?? tokens[0])))
    }
    const durationToken = tokens.find((token) => isDuration(token.text))
    const ms = durationToken ? parseMs(durationToken.text) : null
    if (!durationToken || ms === null) continue
    const issue = durationIssue(ms, at(durationToken), {
      isTokenFile,
      isLinear
    })
    if (issue) issues.push(issue)
  }
  return issues
}

const lineStarts = (text) => {
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1)
  return starts
}

const lineOf = (starts, offset) => {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (starts[mid] <= offset) low = mid
    else high = mid - 1
  }
  return low + 1
}

// Lines an ignore covers: its own and the next. An ignore without a reason is itself a finding.
const readIgnores = (rawLines) => {
  const covered = new Set()
  const invalid = []
  rawLines.forEach((line, index) => {
    const at = line.indexOf(IGNORE_MARK)
    if (at === -1) return
    const reason = line
      .slice(at + IGNORE_MARK.length)
      .replace(/\*\/|-->/g, '')
      .replace(/^\s*:/, '')
      .trim()
    if (!reason) {
      invalid.push({
        line: index + 1,
        level: 'error',
        rule: 'ignore-without-reason',
        message: `${IGNORE_MARK} needs a reason: ${IGNORE_MARK}: <why this exception is deliberate>.`
      })
      return
    }
    covered.add(index + 1)
    covered.add(index + 2)
  })
  return { covered, invalid }
}

export const hasReducedMotionBlock = (text) => REDUCED_MOTION_BLOCK.test(stripComments(text))

export const scanText = (text, fileName) => {
  const isTokenFile = TOKEN_FILES.has(path.basename(fileName))
  const code = stripComments(text)
  const starts = lineStarts(text)
  const issues = []
  const addAll = (found, base) =>
    found.forEach((issue) => issues.push({ ...issue, offset: base + issue.offset }))

  for (const match of code.matchAll(TAILWIND_TRANSITION_ALL))
    issues.push(transitionAllIssue(match.index))
  for (const match of code.matchAll(TAILWIND_DURATION)) {
    const raw = match[1]
    const ms = raw.startsWith('[') ? parseMs(raw.slice(1, -1)) : Number(raw)
    if (ms === null) continue
    const line = code.slice(starts[lineOf(starts, match.index) - 1]).split('\n', 1)[0]
    const issue = durationIssue(ms, match.index, {
      isTokenFile,
      isLinear: /(?<![\w-])ease-linear\b/.test(line)
    })
    if (issue) issues.push(issue)
  }
  for (const match of code.matchAll(TAILWIND_ARBITRARY)) {
    const valueStart = match.index + match[0].indexOf(':') + 1
    addAll(
      checkDeclaration(match[1], match[2], match[3].replace(/_/g, ' '), isTokenFile),
      valueStart
    )
  }
  for (const match of code.matchAll(TAILWIND_ARBITRARY_ANIMATION)) {
    addAll(
      checkDeclaration('animation', undefined, match[1].replace(/_/g, ' '), isTokenFile),
      match.index + 'animate-['.length
    )
  }
  for (const match of code.matchAll(CSS_DECLARATION)) {
    const valueStart = match.index + match[0].length - match[3].length
    addAll(checkDeclaration(match[1], match[2], match[3], isTokenFile), valueStart)
  }

  const { covered, invalid } = readIgnores(text.split('\n'))
  const located = issues
    .map(({ offset, ...issue }) => ({ ...issue, line: lineOf(starts, offset) }))
    .filter((issue) => !covered.has(issue.line))
  return [...located, ...invalid].sort((a, b) => a.line - b.line)
}

const listSourceFiles = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : listSourceFiles(full)
    if (!SOURCE_EXTENSIONS.has(path.extname(entry.name)) || SKIPPED_FILES.test(entry.name))
      return []
    return [full]
  })

const escape = (text) => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')

const main = (dirs) => {
  if (dirs.length === 0) {
    console.error('motion-gate: pass the frontend source folder, e.g. src')
    process.exit(1)
  }
  const findings = []
  let hasReducedMotion = false
  for (const file of dirs.flatMap(listSourceFiles)) {
    const text = readFileSync(file, 'utf8')
    const relative = path.relative(process.cwd(), file).split(path.sep).join('/')
    if (!file.endsWith('.ts') && hasReducedMotionBlock(text)) hasReducedMotion = true
    for (const finding of scanText(text, file)) findings.push({ ...finding, file: relative })
  }
  if (!hasReducedMotion) {
    findings.push({
      level: 'error',
      rule: 'reduced-motion-missing',
      message: `No @media (prefers-reduced-motion: reduce) block in ${dirs.join(', ')}. Add the global block from motion.md to main.css.`
    })
  }

  for (const finding of findings) {
    const location = finding.file ? `file=${finding.file},line=${finding.line},` : ''
    console.log(
      `::${finding.level} ${location}title=${escape(`${finding.rule} (motion)`)}::${escape(finding.message)}`
    )
  }
  const blockingCount = findings.filter((finding) => finding.level === 'error').length
  console.log(`motion-gate: ${findings.length} findings, ${blockingCount} blocking`)
  if (blockingCount > 0) process.exit(1)
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))
