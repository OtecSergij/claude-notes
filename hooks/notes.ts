import type { NotesNoteRef } from '../types'

export type SessionNotes = { id: string; title: string; notes: string[] }

export type NewNote = {
  root: string
  sessionId: string
  title: string | null
  stamp: string
  text: string
}

export type RefChange = NotesNoteRef & { kind: 'add' | 'remove' }

export type LineRun = string | { href: string }

type Block = { start: number; end: number; text: string }

const SEP = ' — '
const INDENT = '  '
const NOTE = /^- \[ \] (.*)$/
const SESSION = /^### (.*) — (\S+)$/
// Desktop makes an anchor of an https: or http://localhost address alone and
// draws any other as text, logging a refusal; so the rest stay text everywhere.
const ADDRESS = /https:\/\/\S*|http:\/\/localhost\S*/g
const SCHEME_ONLY = /^https:\/\/$/
const LOCALHOST = /^http:\/\/localhost(?:[:/?#]|$)/
const TRAILING = new Set(['.', ',', ';', ':', '!', '?', "'", '"', '»', ']', '}', ')'])

const toLines = (file: string): string[] =>
  file === '' ? [] : file.replace(/\r?\n$/, '').split(/\r?\n/)

const fromLines = (lines: readonly string[]): string => {
  let end = lines.length
  while (end > 0 && isBlank(lines[end - 1] ?? '')) end -= 1

  return end === 0 ? '' : `${lines.slice(0, end).join('\n')}\n`
}

const isBlank = (line: string): boolean => line.trim() === ''
const endsProject = (line: string): boolean => /^#{1,2} /.test(line)
const endsSession = (line: string): boolean => /^#{1,3} /.test(line)
const isNote = (line: string): boolean => NOTE.test(line)
const isSessionHeader = (line: string): boolean => line.startsWith('### ')
const isContinuation = (line: string): boolean => line.startsWith(INDENT) && !isBlank(line)
const noteText = (line: string): string | undefined => NOTE.exec(line)?.[1]

const linesOf = (text: string): string[] =>
  text
    .split('\n')
    .map((line, i) => (i === 0 ? `- [ ] ${line}` : isBlank(line) ? '' : `${INDENT}${line}`))

const sessionOf = (line: string): { id: string; title: string } | undefined => {
  const match = SESSION.exec(line.trimEnd())

  return match === null ? undefined : { title: match[1] ?? '', id: match[2] ?? '' }
}

const basename = (root: string): string =>
  root.replace(/\/+$/, '').split('/').pop() || root

const sectionEnd = (
  lines: readonly string[],
  header: number,
  ends: (line: string) => boolean,
): number => {
  for (let i = header + 1; i < lines.length; i += 1) {
    if (ends(lines[i] ?? '')) return i
  }

  return lines.length
}

// A blank line is the note's only when the note goes on after it; otherwise it
// is the gap before whatever follows, and removing the note must leave it.
const blocksOf = (lines: readonly string[], from: number, to: number): Block[] => {
  const blocks: Block[] = []
  let i = from
  while (i < to) {
    const first = noteText(lines[i] ?? '')
    if (first === undefined) {
      i += 1
      continue
    }
    const parts = [first]
    let end = i + 1
    while (end < to) {
      let next = end
      while (next < to && isBlank(lines[next] ?? '')) next += 1
      if (next >= to || !isContinuation(lines[next] ?? '')) break
      for (let blank = end; blank < next; blank += 1) parts.push('')
      parts.push((lines[next] ?? '').slice(INDENT.length))
      end = next + 1
    }
    blocks.push({ start: i, end, text: parts.join('\n') })
    i = end
  }

  return blocks
}

const sessionBlocks = (lines: readonly string[], session: number): Block[] =>
  blocksOf(lines, session + 1, sectionEnd(lines, session, endsSession))

const findProject = (lines: readonly string[], root: string): number =>
  lines.findIndex(line => line.startsWith('## ') && line.trimEnd().endsWith(`${SEP}${root}`))

const findSession = (lines: readonly string[], project: number, sessionId: string): number => {
  const end = sectionEnd(lines, project, endsProject)
  for (let i = project + 1; i < end; i += 1) {
    if (sessionOf(lines[i] ?? '')?.id === sessionId) return i
  }

  return -1
}

const findNote = (
  lines: readonly string[],
  ref: NotesNoteRef,
): { project: number; session: number; block: Block; blocks: Block[] } | undefined => {
  const project = findProject(lines, ref.root)
  if (project < 0) return undefined
  const session = findSession(lines, project, ref.sessionId)
  if (session < 0) return undefined
  const blocks = sessionBlocks(lines, session)
  let seen = 0
  for (const block of blocks) {
    if (block.text !== ref.text) continue
    if (seen === ref.nth) return { project, session, block, blocks }
    seen += 1
  }

  return undefined
}

// A header goes once nothing it heads is left; lines someone else wrote under
// it (a ticked `- [x]`) are kept, so only the header and its gap go then.
const dropIfEmpty = (
  lines: string[],
  header: number,
  ends: (line: string) => boolean,
  keeps: (line: string) => boolean,
): void => {
  const end = sectionEnd(lines, header, ends)
  const body = lines.slice(header + 1, end)
  if (body.some(keeps)) return
  const gap = body.findIndex(line => !isBlank(line))
  lines.splice(header, gap < 0 ? end - header : gap + 1)
}

const occurrences = (text: string, char: string): number => text.split(char).length - 1

// Punctuation right after an address in prose belongs to the sentence, but a `)`
// closing a `(` inside the address (Wikipedia's `Foo_(bar)`) belongs to the address.
const trimAddress = (found: string): string => {
  let end = found.length
  while (end > 0) {
    const last = found[end - 1] ?? ''
    if (!TRAILING.has(last)) break
    const before = found.slice(0, end - 1)
    if (last === ')' && occurrences(before, '(') > occurrences(before, ')')) break
    end -= 1
  }

  return found.slice(0, end)
}

export const linkRuns = (line: string): LineRun[] => {
  const runs: LineRun[] = []
  let from = 0
  for (const match of line.matchAll(ADDRESS)) {
    const href = trimAddress(match[0])
    if (SCHEME_ONLY.test(href) || (href.startsWith('http:') && !LOCALHOST.test(href))) continue
    if (match.index > from) runs.push(line.slice(from, match.index))
    runs.push({ href })
    from = match.index + href.length
  }
  if (from < line.length) runs.push(line.slice(from))

  return runs
}

export const oneLine = (text: string): string => text.replace(/\r\n|\r|\n/g, ' ').trim()

export const normalizeNote = (text: string): string =>
  text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.trimEnd())
    .join('\n')
    .trim()

export const sessionStamp = (ms: number): string => {
  const date = new Date(ms)
  const two = (n: number): string => String(n).padStart(2, '0')

  return `Сессия от ${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`
}

// Claude Code names a project's transcript folder after its root this way.
export const transcriptDir = (root: string): string => root.replace(/[^A-Za-z0-9]/g, '-')

export const titleOf = (found: string, sessionId: string): string | null => {
  let last: string | undefined
  for (const line of found.split('\n')) {
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof row !== 'object' || row === null) continue
    const { type, sessionId: id, customTitle } = row as Record<string, unknown>
    if (type !== 'custom-title' || id !== sessionId) continue
    if (typeof customTitle === 'string' && customTitle !== '') last = customTitle
  }
  const title = oneLine(last ?? '')

  return title === '' ? null : title
}

export const projectSessions = (file: string, root: string): SessionNotes[] => {
  const lines = toLines(file)
  const project = findProject(lines, root)
  if (project < 0) return []
  const end = sectionEnd(lines, project, endsProject)
  const sessions: SessionNotes[] = []
  for (let i = project + 1; i < end; i += 1) {
    const session = sessionOf(lines[i] ?? '')
    if (session === undefined || sessions.some(one => one.id === session.id)) continue
    const notes = sessionBlocks(lines, i).map(block => block.text)
    sessions.push({ ...session, notes })
  }

  return sessions
}

export const addNote = (file: string, note: NewNote): string => {
  const lines = toLines(file)
  const body = linesOf(note.text)
  const header = `### ${note.title ?? note.stamp}${SEP}${note.sessionId}`
  const project = findProject(lines, note.root)
  if (project < 0) {
    const head = [`## ${basename(note.root)}${SEP}${note.root}`, '', header, ...body]

    return fromLines(lines.length === 0 ? head : [...head, '', ...lines])
  }
  const session = findSession(lines, project, note.sessionId)
  if (session >= 0) {
    lines.splice(session + 1, 0, ...body)
    if (note.title !== null) lines[session] = header

    return fromLines(lines)
  }
  const end = sectionEnd(lines, project, endsProject)
  let first = -1
  for (let i = project + 1; i < end && first < 0; i += 1) {
    if (isSessionHeader(lines[i] ?? '')) first = i
  }
  const at = first < 0 ? end : first
  const before = isBlank(lines[at - 1] ?? '') ? [] : ['']
  const after = at < lines.length ? [''] : []
  lines.splice(at, 0, ...before, header, ...body, ...after)

  return fromLines(lines)
}

export const removeNote = (file: string, ref: NotesNoteRef): string | null => {
  const lines = toLines(file)
  const found = findNote(lines, ref)
  if (found === undefined) return null
  lines.splice(found.block.start, found.block.end - found.block.start)
  dropIfEmpty(lines, found.session, endsSession, isNote)
  dropIfEmpty(lines, found.project, endsProject, isSessionHeader)

  return fromLines(lines)
}

export const editNote = (
  file: string,
  ref: NotesNoteRef,
  text: string,
): { file: string; nth: number } | null => {
  const lines = toLines(file)
  const found = findNote(lines, ref)
  if (found === undefined) return null
  const { block, blocks } = found
  lines.splice(block.start, block.end - block.start, ...linesOf(text))
  const nth = blocks.filter(one => one.start < block.start && one.text === text).length

  return { file: fromLines(lines), nth }
}

export const renameSession = (
  file: string,
  root: string,
  sessionId: string,
  title: string,
): string => {
  const lines = toLines(file)
  const project = findProject(lines, root)
  if (project < 0) return file
  const session = findSession(lines, project, sessionId)
  const header = `### ${title}${SEP}${sessionId}`
  if (session < 0 || lines[session] === header) return file
  lines[session] = header

  return fromLines(lines)
}

export const shiftRef = <R extends NotesNoteRef>(ref: R, change: RefChange): R => {
  const isSame =
    ref.root === change.root && ref.sessionId === change.sessionId && ref.text === change.text
  if (isSame && change.kind === 'add' && ref.nth >= change.nth) return { ...ref, nth: ref.nth + 1 }
  if (isSame && change.kind === 'remove' && ref.nth > change.nth) return { ...ref, nth: ref.nth - 1 }

  return ref
}

// A surface finds a Button again by its key after a redraw, so the key follows
// the note, not its row: a new note on top must not hand its keys down.
export const noteKey = (ref: NotesNoteRef): string => {
  let hash = 0x811c9dc5
  for (let i = 0; i < ref.text.length; i += 1) {
    hash ^= ref.text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }

  return `${ref.sessionId}:${(hash >>> 0).toString(36)}:${ref.nth}`
}
