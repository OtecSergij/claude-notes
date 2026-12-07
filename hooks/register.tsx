import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren, RenderSurface, Timer } from 'claude-code'

import type { NotesField, NotesFile, NotesMode, NotesNoteRef, NotesPending } from '../types'
import {
  addNote,
  editNote,
  linkRuns,
  normalizeNote,
  noteKey,
  oneLine,
  projectSessions,
  removeNote,
  renameSession,
  sessionStamp,
  shiftRef,
  titleOf,
  transcriptDir,
} from './notes'
import type { RefChange, SessionNotes } from './notes'

type Engine = EngineInterface

type Entry =
  | { kind: 'title'; title: string }
  | { kind: 'note'; ref: NotesNoteRef }
  | { kind: 'new' }
  | { kind: 'edit'; ref: NotesNoteRef }
  | { kind: 'done'; pending: NotesPending }

const isOpen = atom({ plugin: 'notes', key: 'isOpen' } as const, false)
const mode = atom({ plugin: 'notes', key: 'mode' } as const, 'session')
const file = atom({ plugin: 'notes', key: 'file' } as const, { mtimeMs: null, text: '' }, {
  shape: 'file-1',
})
const pending = atom({ plugin: 'notes', key: 'pending' } as const, [], { shape: 'pending-1' })
const field = atom({ plugin: 'notes', key: 'field' } as const, null, { shape: 'field-1' })
const fieldGen = atom({ plugin: 'notes', key: 'fieldGen' } as const, 0)
const fillGen = atom({ plugin: 'notes', key: 'fillGen' } as const, 0)
const title = atom({ plugin: 'notes', key: 'title' } as const, null)

const DONE_MS = 5000
const GAP = 1
const FIELD_ROWS = 3
const TITLE_MARK = '"type":"custom-title"'

// Desktop draws a Button's label as plain text and dims it by color, which an
// emoji 🗑 ignores, and no Mac font has a one-color wastebasket; so Desktop gets
// a drawn trash in its own icon colors. The colors were read off the band in
// the light theme; the dark ones are an estimate. The lines are thinner than
// the color alone asks, so the outline weighs no more than ✎ beside it.
const trashSvg = (light: string, dark: string) =>
  '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="-4 -4 32 32">' +
  `<style>path{fill:none;stroke:${light};stroke-width:1;stroke-linecap:round;stroke-linejoin:round}` +
  `@media (prefers-color-scheme: dark){path{stroke:${dark}}}</style>` +
  '<path d="M4 7h16"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>' +
  '<path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/><path d="M10 11v6M14 11v6"/>' +
  '</svg>'
const TRASH_DIM = trashSvg('#616161', '#9c9a92')
// A figure space is as wide as ≡ and + in Desktop's font, so the trash's
// buttons and their hover background come out the size of theirs.
const BLANK = '\u2007'
const TRASH_BRIGHT = trashSvg('#181818', '#f5f4ef')
// Desktop sizes a Button to its label, capped at the Box it stands in: a label
// wider than any band makes the Button as wide as that Box.
const WIDE = '\u2003'.repeat(400)
// Desktop lays a Markdown rule out with the page's own text styles, and since
// December 2026 those take its margins away and inset its ends; a filled Box
// of the mod's own keeps the gap and the full width whatever they do. A
// fiftieth of a row stays under one Retina pixel, so the rule comes out as
// thin as Desktop's own.
const RULE_HEIGHT = 0.02

const LOAD = crypto.randomUUID()
const timers = new Map<string, Timer>()
let queue: Promise<unknown> = Promise.resolve()
// $.ui.focus names the band by the id its drawing gets, which only a render
// hook sees.
let bandId: string | undefined
// The typed text stays out of $.state: a write there redraws the band, once
// per keystroke. null (a fresh load too) means the field's initial text.
let fieldText: string | null = null
// Desktop applies `value` only on mount or when the drawn value changes, so a
// different value drawn while the person types would overwrite their text: a
// mount keeps one value for its life, and a reopen mounts afresh.
let fieldValue: string | null = null

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const logError =
  ($: Engine) =>
  (error: unknown): void => {
    $.ui.log(messageOf(error), { to: 'debug' })
  }

// Several of this session's writes may be in flight at once (a press while a
// timer fires); each must read the file the previous one wrote.
function serial<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job, job)
  queue = run.catch(() => undefined)

  return run
}

const homeOf = async ($: Engine): Promise<string> => {
  const home = await $.env.get('HOME')
  if (home === undefined || home === '') throw new Error('HOME не задан')

  return home
}

const notesPath = async ($: Engine): Promise<string> => `${await homeOf($)}/.claude/notes.md`

const where = async ($: Engine): Promise<{ root: string; sessionId: string }> => ({
  root: await $.session.root(),
  sessionId: await $.session.id(),
})

const snapshotOf = async ($: Engine, path: string): Promise<NotesFile> => {
  if (!(await $.fs.exists(path))) return { mtimeMs: null, text: '' }
  const { mtimeMs } = await $.fs.stat(path)

  return { mtimeMs, text: await $.fs.read(path) }
}

const loadFile = async ($: Engine): Promise<void> => {
  const snapshot = await snapshotOf($, await notesPath($))
  await update($, file, () => snapshot)
}

// Other sessions write the same file, so every change is applied to the file
// as it is now, never to what this session last read.
const change = ($: Engine, apply: (text: string) => string | null): Promise<boolean> =>
  serial(async () => {
    try {
      const path = await notesPath($)
      const before = await snapshotOf($, path)
      const after = apply(before.text)
      if (after === null) {
        await update($, file, () => before)
        $.ui.toast('Заметка изменилась в файле — список обновлён')

        return false
      }
      if (after === before.text) {
        await update($, file, () => before)

        return true
      }
      await $.fs.write(path, after)
      const written = await snapshotOf($, path)
      await update($, file, () => written)

      return true
    } catch (error) {
      $.ui.toast(`Не удалось обновить заметки: ${messageOf(error)}`)

      return false
    }
  })

// A session whose root differs from the folder Claude Code filed it under (a
// worktree, a moved project) is looked for in every project's folder.
const transcriptOf = async ($: Engine, root: string, sessionId: string): Promise<string | null> => {
  const projects = `${await homeOf($)}/.claude/projects`
  const own = `${projects}/${transcriptDir(root)}/${sessionId}.jsonl`
  if (await $.fs.exists(own)) return own
  for (const entry of await $.fs.list(projects)) {
    if (entry.kind === 'file') continue
    const path = `${projects}/${entry.name}/${sessionId}.jsonl`
    if (await $.fs.exists(path)) return path
  }

  return null
}

// A transcript runs to tens of MB, past what $.fs.read takes, so grep picks
// out the title lines.
const findTitle = async ($: Engine): Promise<string | null> => {
  try {
    const { root, sessionId } = await where($)
    const path = await transcriptOf($, root, sessionId)
    if (path === null) throw new Error(`нет транскрипта сессии ${sessionId}`)
    const run = await $.process.run(['grep', '-F', TITLE_MARK, path])
    if (run.exitCode === 1) return null
    if (run.exitCode !== 0) throw new Error(`grep: ${run.stderr.trim() || `код ${run.exitCode}`}`)

    return titleOf(run.stdout, sessionId)
  } catch (error) {
    $.ui.log(`Название сессии не прочитано: ${messageOf(error)}`, { to: 'debug' })

    return null
  }
}

const learnTitle = async ($: Engine): Promise<string | null> => {
  const found = await findTitle($)
  if (found !== null) await update($, title, () => found)

  return found
}

const refresh = async ($: Engine): Promise<void> => {
  const known = await learnTitle($)
  if (known === null) {
    await serial(() => loadFile($))

    return
  }
  const { root, sessionId } = await where($)
  await change($, before => renameSession(before, root, sessionId, known))
}

const initialOf = (open: NotesField): string => (open.kind === 'new' ? '' : open.ref.text)

const remount = async ($: Engine): Promise<number> => {
  let gen = 0
  await update($, fieldGen, value => {
    gen = value + 1

    return gen
  })

  return gen
}

// A press, not the drawing: the focus waits for the element's drawing, which
// a render hook cannot wait on.
const focusField = async ($: Engine, gen: number): Promise<void> => {
  if (bandId === undefined) return
  try {
    const result = await $.ui.focus({ requestId: bandId, key: `field:${gen}` })
    if (result.deny !== undefined) {
      $.ui.log(`Фокус в поле не поставлен: ${result.deny}`, { to: 'debug' })
    }
  } catch (error) {
    logError($)(error)
  }
}

// One field at a time: whatever was open goes, its unsaved text with it.
const openField = async ($: Engine, next: NotesField): Promise<number> => {
  fieldText = initialOf(next)
  fieldValue = fieldText
  await update($, field, () => next)

  return remount($)
}

const closeField = async ($: Engine): Promise<void> => {
  fieldText = null
  fieldValue = null
  await update($, field, () => null)
}

const openPanel = async ($: Engine): Promise<void> => {
  const open = await read($, field)
  if (open !== null && !(await read($, isOpen))) {
    fieldValue = fieldText ?? initialOf(open)
    await remount($)
  }
  await update($, isOpen, () => true)
  await refresh($).catch(logError($))
}

const openWithField = async ($: Engine): Promise<void> => {
  const gen = await openField($, { kind: 'new' })
  await update($, isOpen, () => true)
  await focusField($, gen)
  await refresh($).catch(logError($))
}

const pickMode = async ($: Engine, picked: NotesMode): Promise<void> => {
  if ((await read($, mode)) !== picked) await update($, mode, () => picked)
}

const shiftAll = async ($: Engine, changes: readonly RefChange[]): Promise<void> => {
  const shift = <R extends NotesNoteRef>(ref: R): R =>
    changes.reduce((shifted, one) => shiftRef(shifted, one), ref)
  await update($, pending, list => list.map(shift))
  await update($, field, (open): NotesField | null =>
    open?.kind === 'edit' ? { kind: 'edit', ref: shift(open.ref) } : open,
  )
}

const add = async ($: Engine, text: string): Promise<boolean> => {
  const { root, sessionId } = await where($)
  const known = (await learnTitle($)) ?? (await read($, title))
  const { startedAt } = await $.session.usage()
  const stamp = sessionStamp(startedAt)
  const isAdded = await change($, before =>
    addNote(before, { root, sessionId, title: known, stamp, text }),
  )
  if (isAdded) await shiftAll($, [{ kind: 'add', root, sessionId, text, nth: 0 }])

  return isAdded
}

const finishDone = async ($: Engine, id: string): Promise<void> => {
  timers.delete(id)
  const target = (await read($, pending)).find(one => one.id === id)
  if (target === undefined) return
  const { root, sessionId, text, nth } = target
  const isRemoved = await change($, before => removeNote(before, target))
  await update($, pending, list => list.filter(one => one.id !== id))
  if (isRemoved) await shiftAll($, [{ kind: 'remove', root, sessionId, text, nth }])
}

const markDone = async ($: Engine, ref: NotesNoteRef): Promise<void> => {
  const id = crypto.randomUUID()
  await update($, pending, list => [
    ...list.filter(one => one.load === LOAD),
    { ...ref, id, load: LOAD },
  ])
  timers.set(
    id,
    $.clock.after(DONE_MS, () => {
      void finishDone($, id).catch(logError($))
    }),
  )
}

const undoDone = async ($: Engine, id: string): Promise<void> => {
  timers.get(id)?.cancel()
  timers.delete(id)
  await update($, pending, list => list.filter(one => one.id !== id))
}

const saveEdit = async ($: Engine, ref: NotesNoteRef, text: string): Promise<void> => {
  let nth = 0
  const isSaved = await change($, before => {
    const edited = editNote(before, ref, text)
    if (edited === null) return null
    nth = edited.nth

    return edited.file
  })
  await closeField($)
  if (isSaved) {
    const { root, sessionId } = ref
    await shiftAll($, [
      { kind: 'remove', ...ref },
      { kind: 'add', root, sessionId, text, nth },
    ])
  }
}

const commitField = async ($: Engine, value: string): Promise<void> => {
  const open = await read($, field)
  if (open === null) return
  const text = normalizeNote(value)
  if (open.kind === 'new') {
    // A failed write keeps the field, so the text is not lost.
    if (text === '' || (await add($, text))) await closeField($)

    return
  }
  if (text === '' || text === open.ref.text) {
    await closeField($)

    return
  }
  await saveEdit($, open.ref, text)
}

// Typing writes no state, so a keystroke draws nothing.
const typed = (value: string): void => {
  fieldText = value
}

const cancelField = async ($: Engine): Promise<void> => {
  if ((await read($, field)) === null) return
  await closeField($)
}

const confirmField = async ($: Engine): Promise<void> => {
  const open = await read($, field)
  if (open === null) return
  await commitField($, fieldText ?? initialOf(open))
}

const toPrompt = async ($: Engine, note: string, surface: RenderSurface): Promise<void> => {
  const reasons: string[] = []
  try {
    const box = await $.prompt.read()
    const filled = await $.prompt.fill({
      text: box.text === '' ? note : `\n${note}`,
      mode: 'append',
    })
    if (filled.isFilled) return
    reasons.push(`поле ввода: ${filled.refusal ?? 'не приняло текст'}`)
  } catch (error) {
    reasons.push(`поле ввода: ${messageOf(error)}`)
  }
  try {
    const copied = await $.ui.copy({ text: note, surface })
    if (copied.isCopied) {
      $.ui.toast('Скопировано в буфер')

      return
    }
    reasons.push(`буфер: ${copied.reason}`)
  } catch (error) {
    reasons.push(`буфер: ${messageOf(error)}`)
  }
  try {
    // An argument, not part of the script, so no note is ever run as AppleScript.
    const run = await $.process.run([
      'osascript',
      '-e',
      'on run argv',
      '-e',
      'set the clipboard to (item 1 of argv)',
      '-e',
      'end run',
      note,
    ])
    if (run.exitCode === 0) {
      $.ui.toast('Скопировано в буфер')

      return
    }
    reasons.push(`osascript: ${run.stderr.trim() || `код ${run.exitCode}`}`)
  } catch (error) {
    reasons.push(`osascript: ${messageOf(error)}`)
  }
  $.ui.toast(`Не удалось вставить заметку: ${reasons.join('; ')}`)
}

const entriesOf = (
  sessions: readonly SessionNotes[],
  root: string,
  waiting: readonly NotesPending[],
  edited: NotesNoteRef | null,
  hasTitles: boolean,
): Entry[] =>
  sessions.flatMap(session => {
    if (session.notes.length === 0) return []
    const seen = new Map<string, number>()
    const rows: Entry[] = session.notes.map(text => {
      const nth = seen.get(text) ?? 0
      seen.set(text, nth + 1)
      const ref: NotesNoteRef = { root, sessionId: session.id, text, nth }
      const isRef = (one: NotesNoteRef): boolean =>
        one.root === root && one.sessionId === session.id && one.text === text && one.nth === nth
      const done = waiting.find(isRef)
      if (done !== undefined) return { kind: 'done', pending: done }

      return edited !== null && isRef(edited) ? { kind: 'edit', ref } : { kind: 'note', ref }
    })

    return hasTitles ? [{ kind: 'title', title: session.title } as const, ...rows] : rows
  })

const countOf = (
  sessions: readonly SessionNotes[],
  root: string,
  waiting: readonly NotesPending[],
): number =>
  entriesOf(sessions, root, waiting, null, false).filter(entry => entry.kind === 'note').length

export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'notes',
      description: 'Заметка на потом: /notes текст — записать, /notes — открыть панель',
      immediate: true,
    })
    // The folded row shows the counts, so the file is read before any open.
    await serial(() => loadFile($)).catch(logError($))

    return next(e)
  })

  // After /clear or a resume the process goes on under another session id and
  // no session.start comes, so the new session would inherit the old one's
  // title, open panel and mode.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume') {
      await update($, title, () => null)
      await update($, mode, () => 'session')
      await closeField($)
      await update($, isOpen, () => false)
    }

    return next(e)
  })

  // The command's own rows go to the model, so the note's text is taken out
  // of them before they are written; the note is saved from `e.args` here.
  on('command.run', { command: 'notes' }, async ($, e, next) => {
    await next({ ...e, args: '' })
    const text = oneLine(e.args)
    if (text === '') {
      await openPanel($)

      return { text: 'Панель заметок открыта' }
    }

    return { text: (await add($, text)) ? 'Заметка записана' : 'Заметку записать не удалось' }
  }).catch(async ($, e, next) => {
    if (!next.called) await next({ ...e, args: '' })

    return { text: 'Заметку записать не удалось' }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    bandId = e.requestId
    if (e.props.hasSurvey) return next(e)
    const [open, shown, snapshot, waiting, opened, gen, fillCount, here] = await Promise.all([
      read($, isOpen),
      read($, mode),
      read($, file),
      read($, pending),
      read($, field),
      read($, fieldGen),
      read($, fillGen),
      where($),
    ])
    const isProject = shown === 'project'
    const all = projectSessions(snapshot.text, here.root)
    const own = all.filter(session => session.id === here.sessionId)
    const live = waiting.filter(one => one.load === LOAD)
    const sessionCount = countOf(own, here.root, live)
    if (!open && sessionCount === 0 && options.showButton === 'with-notes') return next(e)

    const elements = $.ui.resolve(e)
    const { Box, Button, Input, Link, Markdown, Text } = elements
    const Svg = 'Svg' in elements ? elements.Svg : undefined
    // In Desktop's font ✎ is wider than +, and both stand flush against buttons of
    // one width (≡ above the trash), so a bare + sits right of ✎'s center; two
    // six-per-em spaces bring its button to ✎'s width.
    const addLabel = e.surface === 'desktop' ? '\u2006+\u2006' : '+'
    // On Desktop a press on the folded row's text or empty space, or on the empty middle
    // of the header, does what ≡ does. Desktop ends an overlong label with an ellipsis, so
    // the Button reaches past a clipping Box that hides that end. It keeps no hover
    // background, or the whole header would flash grey each time the pointer crossed it.
    const pressArea =
      e.surface === 'desktop'
        ? (key: string, onPress: () => void) => (
            <Box position="absolute" top={0} bottom={0} left={0} right={0} overflow="hidden">
              <Box position="absolute" top={0} bottom={0} left={0} right={-8} alignItems="center">
                <Button
                  key={key}
                  plain
                  label={WIDE}
                  hover={{ scope: 'notes-press-area', backgroundColor: '#0000' }}
                  onPress={onPress}
                />
              </Box>
            </Box>
          )
        : undefined
    if (!open) {
      const projectCount = countOf(all, here.root, live)
      const label =
        projectCount === 0 ? (
          <Text>Заметки</Text>
        ) : sessionCount === 0 ? (
          <Text>
            Заметки. <Text dimColor>В проекте:</Text> {projectCount}
          </Text>
        ) : (
          <Text>
            Заметки. <Text dimColor>В этой сессии:</Text> {sessionCount}.{' '}
            <Text dimColor>В проекте:</Text> {projectCount}
          </Text>
        )

      return (
        <Box flexDirection="row" justifyContent="space-between" width="100%">
          {pressArea === undefined ? (
            label
          ) : (
            <Box flexGrow={1} flexShrink={1}>
              {label}
              {pressArea('fold:area', () => openPanel($))}
            </Box>
          )}
          <Box flexDirection="row">
            <Button key="fold:add" plain label={addLabel} onPress={() => openWithField($)} />
            {/* The header's ≡ keeps this key, so Desktop leaves the focus on it
                across the redraw and a second Enter folds the panel again. */}
            <Button key="toggle" plain label="≡" onPress={() => openPanel($)} />
          </Box>
        </Box>
      )
    }

    const edited = opened?.kind === 'edit' ? opened.ref : null
    const listed = entriesOf(isProject ? all : own, here.root, live, edited, isProject)
    const entries: Entry[] = opened?.kind === 'new' ? [{ kind: 'new' }, ...listed] : listed

    const fieldRow = (current: NotesField) => {
      const initial = initialOf(current)

      return (
        // Desktop draws a bare button's hover background taller than its row,
        // so without this gap it reaches up into the field.
        <Box flexDirection="column" width="100%" gap="xs">
          <Input
            key={`field:${gen}`}
            rows={FIELD_ROWS}
            value={fieldValue ?? initial}
            {...(current.kind === 'new' ? { placeholder: 'Новая заметка' } : {})}
            onInput={value => typed(value)}
            onSubmit={async value => {
              typed(value)
              await commitField($, value)
            }}
          />
          <Box flexDirection="row" justifyContent="flex-end">
            <Button key="field:reset" plain dimColor label="✕" onPress={() => cancelField($)} />
            <Button key="field:save" plain dimColor label="✓" onPress={() => confirmField($)} />
          </Box>
        </Box>
      )
    }

    // A bare Button in the flow gives the trash a button's size and spacing. Desktop
    // lifts a Box revealed from display:none into a floating card, so the bright
    // trash stays drawn and is parked outside the band until the slot is hovered.
    // The Button on top, the same size, takes the press, the focus and the hover
    // background.
    const over = (child: RenderChildren) => (
      <Box position="absolute" top={0} bottom={0} left={0} right={0} justifyContent="center" alignItems="center">
        {child}
      </Box>
    )
    const trash = (Picture: NonNullable<typeof Svg>, id: string, ref: NotesNoteRef) => (
      <Box key={`trash:${id}`} flexDirection="row">
        <Button key={`trash-size:${id}`} plain label={BLANK} onPress={() => markDone($, ref)} />
        {over(<Picture source={TRASH_DIM} alt="Удалить" width={22} height={22} />)}
        <Box
          position="absolute"
          top={0}
          bottom={0}
          left={-400}
          right={400}
          justifyContent="center"
          alignItems="center"
          hover={{ left: 0, right: 0 }}
        >
          <Picture source={TRASH_BRIGHT} alt="Удалить" width={22} height={22} />
        </Box>
        {over(<Button key={`done:${id}`} plain label={BLANK} onPress={() => markDone($, ref)} />)}
      </Box>
    )

    const row = (entry: Entry) => {
      if (entry.kind === 'title') {
        return (
          <Text dimColor wrap="truncate-end">
            {entry.title}
          </Text>
        )
      }
      if (entry.kind === 'done') {
        const { id } = entry.pending

        return (
          <Box flexDirection="row" justifyContent="flex-end">
            <Button key={`undo:${id}`} plain label="↺" onPress={() => undoDone($, id)} />
          </Box>
        )
      }
      if (entry.kind === 'new') return fieldRow({ kind: 'new' })
      const { ref } = entry
      if (entry.kind === 'edit') return fieldRow({ kind: 'edit', ref })
      const id = noteKey(ref)

      // One Text per line keeps the breaks whether or not a surface draws `\n`;
      // an empty Text would take no row at all.
      // Links go inline rather than through Markdown, so `*`, `_`, `#` and the
      // like stay as the person typed them.
      // Desktop centres the buttons on the row's height unless the row names
      // alignItems; ✎ and ✕ get a Box of their own so the row's gap stays off them.
      return (
        <Box flexDirection="row" gap={1} alignItems="flex-start">
          <Button
            key={`fill:${id}:${fillCount}`}
            plain
            dimColor
            label="→"
            onPress={async press => {
              await toPrompt($, ref.text, press.surface)
              // Desktop puts the focus back on the Button with the same key after a redraw;
              // a new key leaves it on nothing, so a second Enter cannot append the note again.
              await update($, fillGen, n => n + 1)
            }}
          />
          <Box flexDirection="column" flexGrow={1} flexShrink={1}>
            {ref.text.split('\n').map(line => (
              <Text wrap="wrap">
                {line === ''
                  ? ' '
                  : linkRuns(line).map(run =>
                      typeof run === 'string' ? run : <Link href={run.href} />,
                    )}
              </Text>
            ))}
          </Box>
          <Box flexDirection="row">
            <Button
              key={`edit:${id}`}
              plain
              dimColor
              label="✎"
              onPress={async () => focusField($, await openField($, { kind: 'edit', ref }))}
            />
            {e.surface === 'desktop' && Svg !== undefined ? (
              trash(Svg, id, ref)
            ) : (
              <Button key={`done:${id}`} plain dimColor label="✕" onPress={() => markDone($, ref)} />
            )}
          </Box>
        </Box>
      )
    }

    const head = (
      <Box flexDirection="row" justifyContent="space-between">
        <Box flexDirection="row" gap={1}>
          <Button
            key="mode:session"
            label="Сессия"
            dimColor={isProject}
            onPress={() => pickMode($, 'session')}
          />
          <Button
            key="mode:project"
            label="Проект"
            dimColor={!isProject}
            onPress={() => pickMode($, 'project')}
          />
        </Box>
        {pressArea !== undefined && (
          <Box flexGrow={1}>{pressArea('head:area', () => update($, isOpen, () => false))}</Box>
        )}
        {/* No gap, as in a note's row, so + stands over ✎ and ≡ over the trash;
            the folded row matches, so opening moves neither. */}
        <Box flexDirection="row">
          <Button
            key="head:add"
            plain
            label={addLabel}
            onPress={async () => focusField($, await openField($, { kind: 'new' }))}
          />
          <Button key="toggle" plain label="≡" onPress={() => update($, isOpen, () => false)} />
        </Box>
      </Box>
    )
    // promptBorderShimmer is the theme key Desktop maps to its border color, the
    // one its own rule is drawn in; half a row above and below is the gap that
    // rule used to have.
    const rule = () =>
      e.surface === 'desktop' ? (
        <Box marginY={1} height={RULE_HEIGHT} backgroundColor="promptBorderShimmer" />
      ) : (
        <Markdown text="---" />
      )
    // The list has no gap of its own, since a gap would also add a row beside
    // each rule; next to a session's title an empty Box gives that row back.
    const between = (above: Entry, below: Entry) =>
      above.kind === 'title' || below.kind === 'title' ? <Box marginTop={GAP} /> : rule()
    // Desktop draws a numeric vertical space as half a row and the terminal as a
    // whole one; the empty label wants one line above and below on both.
    const line = e.surface === 'desktop' ? 2 : 1
    // A rule over the first row too, so the top note looks the same whether the
    // field is open or not.
    const list =
      entries.length === 0 ? (
        <Box flexDirection="column" flexGrow={1}>
          {rule()}
          <Box flexDirection="row" justifyContent="center" paddingY={line}>
            <Text dimColor>Заметок нет</Text>
          </Box>
        </Box>
      ) : (
        <Box flexDirection="column" flexGrow={1}>
          {rule()}
          {entries.flatMap((entry, index) => {
            const above = entries[index - 1]

            return above === undefined ? [row(entry)] : [between(above, entry), row(entry)]
          })}
        </Box>
      )

    return (
      <Box flexDirection="column" width="100%">
        {head}
        {list}
      </Box>
    )
  })
}
