import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type {
  FsEntry,
  On,
  ProcessRunResult,
  SessionUsage,
  SiteScroll,
} from 'claude-code'

import { sessionStamp } from '../hooks/notes'

// Every file and process call is answered from memory: no test reaches a real
// notes.md or a real transcript.
const HOME = '/private/tmp/claude-501/notes-test-home'
const PATH = `${HOME}/.claude/notes.md`
const PROJECTS = `${HOME}/.claude/projects`
const ROOT = '/work/shop'
const SESSION = 'sess-1'
const TRANSCRIPT = `${PROJECTS}/-work-shop/${SESSION}.jsonl`
const SURFACES = ['terminal', 'desktop'] as const
// Desktop's + carries two six-per-em spaces, to stand as wide as ✎ below it.
const plus = (surface: string): string => (surface === 'desktop' ? '\u2006+\u2006' : '+')
const WIDE = '\u2003'.repeat(400)
const areaKeys = (surface: string, key: string): string[] => (surface === 'desktop' ? [key] : [])

const BAND = {
  plugin: 'notes',
  component: 'AbovePrompt',
  requestId: 'band',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 30,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
  viewport: { columns: 85, rows: 60 },
} as const

// Earlier than the mocked clock, so a header stamped with the note's time instead fails.
const STARTED = Date.UTC(2026, 10, 24, 8, 30)
const STAMP = sessionStamp(STARTED)

type Disk = {
  text: () => string | undefined
  put: (text: string) => void
  puts: () => number
  reads: number
  args: string[]
  toasts: string[]
  logs: string[]
  sessionId: string
  transcripts: Map<string, string>
  runs: (readonly string[])[]
  copies: string[]
  stateWrites: string[]
  stateReads: number
  isWriteDenied: boolean
}

const ran = (exitCode: number, stdout = '', stderr = ''): ProcessRunResult => ({
  exitCode,
  stdout,
  stderr,
  isStdoutTruncated: false,
  isStderrTruncated: false,
})

const world = (on: On, initial?: string): { disk: Disk; clock: MockClock } => {
  const files = new Map<string, { text: string; mtimeMs: number }>()
  let tick = 1
  let puts = 0
  const disk: Disk = {
    text: () => files.get(PATH)?.text,
    put: text => {
      tick += 1
      puts += 1
      files.set(PATH, { text, mtimeMs: tick })
    },
    puts: () => puts,
    reads: 0,
    args: [],
    toasts: [],
    logs: [],
    sessionId: SESSION,
    transcripts: new Map(),
    runs: [],
    copies: [],
    stateWrites: [],
    stateReads: 0,
    isWriteDenied: false,
  }
  if (initial !== undefined) disk.put(initial)
  mock.env(on, { HOME })
  const clock = mock.clock(on, { now: Date.UTC(2026, 10, 24, 9, 5) })
  on('fs.exists', (_, e) => ({ value: files.has(e.path) || disk.transcripts.has(e.path) }))
  on('fs.stat', (_, e) => {
    const found = files.get(e.path)

    return found === undefined
      ? { deny: `ENOENT: ${e.path}` }
      : { value: { kind: 'file', size: found.text.length, mtimeMs: found.mtimeMs, isLink: false } }
  })
  on('fs.read', (_, e) => {
    const found = files.get(e.path)
    if (found === undefined) return { deny: `ENOENT: ${e.path}` }
    if (e.path === PATH) disk.reads += 1

    return { value: found.text }
  })
  on('fs.write', (_, e) => {
    if (e.path !== PATH) return { deny: `unexpected path ${e.path}` }
    if (disk.isWriteDenied) return { deny: `EACCES: ${e.path}` }
    disk.put(e.text)

    return { value: undefined }
  })
  on('fs.list', (_, e) => {
    const prefix = `${e.path}/`
    const names = new Set(
      [...disk.transcripts.keys()]
        .filter(path => path.startsWith(prefix))
        .map(path => path.slice(prefix.length).split('/')[0] ?? ''),
    )
    if (names.size === 0) return { deny: `ENOENT: ${e.path}` }

    const entries: FsEntry[] = [
      { name: '.DS_Store', kind: 'file', size: 6, mtimeMs: 1, isLink: false },
      ...[...names].map((name): FsEntry => ({ name, kind: 'dir', size: 0, mtimeMs: 0, isLink: false })),
    ]

    return { value: entries }
  })
  on('process.run', (_, e) => {
    disk.runs.push(e.argv)
    const [command, flag, pattern, path] = e.argv
    if (command !== 'grep' || flag !== '-F' || pattern === undefined || path === undefined) {
      return { value: ran(0) }
    }
    const found = disk.transcripts.get(path)
    if (found === undefined) return { value: ran(2, '', `grep: ${path}: No such file or directory`) }
    const hits = found.split('\n').filter(line => line.includes(pattern))

    return { value: ran(hits.length === 0 ? 1 : 0, hits.map(line => `${line}\n`).join('')) }
  })
  on('state.set', (_, e, next) => {
    disk.stateWrites.push(e.key)

    return next(e)
  })
  on('state.get', (_, e, next) => {
    disk.stateReads += 1

    return next(e)
  })
  // Stands for what the engine draws in the band when the mod passes.
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>engine</Text>
  })
  on('session.root', () => ({ value: ROOT }))
  on('session.usage', () => ({ value: { startedAt: STARTED } as SessionUsage }))
  on('session.id', () => ({ value: disk.sessionId }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.run', (_, e) => {
    disk.args.push(e.args)

    return { text: '' }
  })
  on('ui.toast', (_, e) => {
    disk.toasts.push(e.text)

    return { value: undefined }
  })
  on('ui.log', (_, e) => {
    disk.logs.push(e.text)

    return { value: undefined }
  })

  return { disk, clock }
}

const start = async (
  $: Engine,
  surface: (typeof SURFACES)[number],
  scroll: SiteScroll = BAND.props.scroll,
) => {
  await $.session.start({ cwd: ROOT, surface, isInteractive: true })

  return $.ui.mount({ ...BAND, surface, props: { ...BAND.props, scroll } })
}

type Mounted = Awaited<ReturnType<typeof start>>


const keyOf = async (ui: Mounted, prefix: string, index = 0): Promise<string> => {
  const keys = (await ui.findAll({ type: 'Button' }))
    .map(button => button.key ?? '')
    .filter(key => key.startsWith(prefix))
  const key = keys[index]
  if (key === undefined) throw new Error(`no Button keyed ${prefix}… at ${index}`)

  return key
}

const joined = (node: unknown): string =>
  typeof node === 'string' || typeof node === 'number'
    ? String(node)
    : ((node as { children?: unknown[] }).children ?? []).map(joined).join('')

// Only the open panel draws the mode buttons.
const label = async (ui: Mounted): Promise<string | undefined> => {
  if ((await ui.find({ key: 'toggle' })) === undefined) return undefined
  if ((await ui.find({ key: 'mode:session' })) !== undefined) return undefined
  const shown = await ui.find({ type: 'Text' })

  return shown === undefined ? undefined : joined(shown)
}

const panelOpen = async (ui: Mounted): Promise<boolean> =>
  (await ui.find({ key: 'mode:session' })) !== undefined

const texts = async (ui: Mounted): Promise<string[]> =>
  (await ui.findAll({ type: 'Text' })).map(text => text.text)

// The field and the texts in the order they are drawn, the field as `[field]`.
const rowsShown = async (ui: Mounted): Promise<string[]> =>
  (await ui.findAll({}))
    .filter(element => element.type === 'Input' || element.type === 'Text')
    .map(element => (element.type === 'Input' ? '[field]' : element.text))

const theField = async (ui: Mounted) => {
  const inputs = await ui.findAll({ type: 'Input' })
  expect(inputs.length).toBeLessThanOrEqual(1)

  return inputs[0]
}

const fieldKey = async (ui: Mounted): Promise<string> => {
  const found = await theField(ui)
  if (found?.key === undefined) throw new Error('no field drawn')

  return found.key
}

const fieldValue = async (ui: Mounted): Promise<unknown> => (await theField(ui))?.props.value

// ✕ and ✓ act whatever the text, so neither is ever drawn as idle.
const dimmedField = async (ui: Mounted): Promise<void> => {
  for (const key of ['field:reset', 'field:save']) {
    const button = await ui.find({ key })
    expect(button).toBeDefined()
    expect(button?.props.dimColor).toBe(true)
  }
}

type Drawn = { type: string; props: Record<string, unknown>; children?: unknown[] }

// The terminal draws a rule as Markdown ---, Desktop as a filled Box of the mod's own.
const DESKTOP_RULE = { marginY: 1, height: 0.02, backgroundColor: 'promptBorderShimmer' }
const isRule = (node: unknown): boolean => {
  const { type, props } = node as Drawn

  return type === 'Markdown'
    ? props.text === '---'
    : type === 'Box' && props.backgroundColor === DESKTOP_RULE.backgroundColor
}
const rulesIn = async (ui: Mounted): Promise<unknown[]> =>
  [...(await ui.findAll({ type: 'Markdown' })), ...(await ui.findAll({ type: 'Box' }))].filter(isRule)

// On Desktop the folded label shares a Box with the press area laid over it.
const foldedLabel = async (ui: Mounted): Promise<Drawn | undefined> => {
  const first = (await ui.find({ type: 'Box' }))?.children[0] as Drawn | undefined

  return first?.type === 'Box' ? (first.children?.[0] as Drawn | undefined) : first
}

// Of the buttons only ↺ is shown: it is all a done row has to tell it by.
const shownIn = (node: unknown): string[] => {
  if (typeof node === 'string') return [node]
  const { type, props, children = [] } = node as Drawn
  if (type === 'Input') return ['[field]']
  if (type === 'Button') return props.label === '↺' ? ['↺'] : []

  return children.flatMap(shownIn)
}

const runsOf = (node: Drawn | undefined) =>
  (node?.children ?? [])
    .filter((child): child is Drawn => typeof child === 'object' && child !== null)
    .map(run => ({ type: run.type, dimColor: run.props.dimColor, text: joined(run) }))

const firstRow = async (ui: Mounted): Promise<Drawn | undefined> => {
  const list = (await ui.find({ type: 'Box' }))?.children[1] as Drawn | undefined

  return list?.children?.[1] as Drawn | undefined
}

// The list's children in order: a rule as its markdown, a title as `# title`,
// a childless Box as its props, any other row as what it shows.
const listRows = async (ui: Mounted): Promise<string[]> => {
  const list = (await ui.find({ type: 'Box' }))?.children[1] as Drawn | undefined

  return (list?.children ?? []).map(child => {
    const { type, props, children = [] } = child as Drawn
    if (isRule(child)) return '---'
    if (type === 'Markdown') return String(props.text)
    if (type === 'Text') return `# ${shownIn(child).join('')}`
    if (type === 'Box' && children.length === 0) {
      return `<${Object.entries(props)
        .map(([name, value]) => `${name}=${String(value)}`)
        .join(' ')}>`
    }

    return shownIn(child).join(' ')
  })
}

const SPACE = '<marginTop=1>'

const typeIn = async (ui: Mounted, text: string): Promise<void> => {
  await ui.input({ key: await fieldKey(ui), text, kind: 'change' })
}

const enter = async (ui: Mounted, text: string): Promise<void> => {
  await ui.input({ key: await fieldKey(ui), text })
}

const command = ($: Engine, args: string) =>
  $.command.run({
    command: 'notes',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })

const titled = (customTitle: string, sessionId = SESSION) =>
  JSON.stringify({ type: 'custom-title', customTitle, sessionId })

const header = (title: string, id = SESSION) => `### ${title} — ${id}`
const project = (root = ROOT) => `## ${root.split('/').pop()} — ${root}`

// Two notes of this session, one of another session here, one of another project.
const MIXED = [
  project(),
  '',
  header('Вчерашняя', 'sess-0'),
  '- [ ] Чужая заметка',
  '',
  header('Починка'),
  '- [ ] Своя первая',
  '- [ ] Своя вторая',
  '',
  project('/work/blog'),
  '',
  header('Пост', 'sess-9'),
  '- [ ] Другой проект',
  '',
].join('\n')

const OTHERS_ONLY = [project(), '', header('Вчерашняя', 'sess-0'), '- [ ] Чужая заметка', ''].join('\n')

// 17 rows of list under the 2 of the header: 19 rows, past a band of 12.
const LONG = [
  project(),
  '',
  header('Починка'),
  ...['Н1\n  а\n  б', 'Н2', 'Н3', 'Н4', 'Н5', 'Н6', 'Н7', 'Н8'].map(text => `- [ ] ${text}`),
  '',
].join('\n')

// Stands for Desktop moving the band's window to where the chain settles.
const settles = (on: On): number[] => {
  const offsets: number[] = []
  on('ui.scroll', { component: 'AbovePrompt' }, (_, e) => {
    offsets.push(e.offset)

    return {}
  })

  return offsets
}

const scroll = ($: Engine, move: { offset: number; by: number }) =>
  $.ui.scroll({
    component: 'AbovePrompt',
    requestId: 'band',
    offset: move.offset,
    by: move.by,
    bodyRows: 12,
    contentRows: 19,
    origin: { kind: 'person' },
  })

for (const surface of SURFACES) {
  test(`the folded row is the counts, then + and ≡, in any mode (${surface})`, async ($, on) => {
    world(on, MIXED)
    const ui = await start($, surface)
    expect((await ui.find({ type: 'Box' }))?.props).toMatchObject({
      flexDirection: 'row',
      justifyContent: 'space-between',
      width: '100%',
    })
    const folded = (await ui.findAll({ type: 'Button' })).map(button => [
      button.key,
      button.props.label,
      button.props.plain,
    ])
    expect(folded).toEqual([
      ...(surface === 'desktop' ? [['fold:area', WIDE, true]] : []),
      ['fold:add', plus(surface), true],
      ['toggle', '≡', true],
    ])
    expect(await label(ui)).toBe('Заметки. В этой сессии: 2. В проекте: 3')

    await ui.press({ key: 'toggle' })
    await ui.press({ key: 'mode:project' })
    await ui.press({ key: 'toggle' })
    expect(await label(ui)).toBe('Заметки. В этой сессии: 2. В проекте: 3')
    await ui.unmount()
  })

  test(`the folded row has no session count while this session has no notes (${surface})`, async ($, on) => {
    world(on, OTHERS_ONLY)
    const ui = await start($, surface)
    expect(await label(ui)).toBe('Заметки. В проекте: 1')
    expect((await ui.find({ key: 'toggle' }))?.props.label).toBe('≡')
    expect((await ui.find({ key: 'fold:add' }))?.props.label).toBe(plus(surface))
    await ui.unmount()
  })

  test(`the folded label is Заметки while the project has no notes (${surface})`, async ($, on) => {
    world(on, [project('/work/blog'), '', header('Пост', 'sess-9'), '- [ ] Другой проект', ''].join('\n'))
    const ui = await start($, surface)
    expect(await texts(ui)).toEqual(['Заметки'])
    expect((await ui.find({ type: 'Text' }))?.props).not.toHaveProperty('dimColor')
    await ui.unmount()
  })

  test(`the folded label counts the project when only its other sessions have notes (${surface})`, async ($, on) => {
    world(on, OTHERS_ONLY)
    const ui = await start($, surface)
    expect(await label(ui)).toBe('Заметки. В проекте: 1')
    expect((await ui.find({ type: 'Text' }))?.props).not.toHaveProperty('dimColor')
    await ui.unmount()
  })

  test(`the folded label counts this session and the whole project (${surface})`, async ($, on) => {
    world(on, MIXED)
    const ui = await start($, surface)
    expect(await label(ui)).toBe('Заметки. В этой сессии: 2. В проекте: 3')
    expect((await ui.find({ type: 'Text' }))?.props).not.toHaveProperty('dimColor')
    await ui.unmount()
  })

  test(`the folded label is one Text with В этой сессии: and В проекте: dim (${surface})`, async ($, on) => {
    world(on, MIXED)
    const ui = await start($, surface)
    const row = await ui.find({ type: 'Box' })
    expect(row?.children.map(child => (child as Drawn).type)).toEqual([surface === 'desktop' ? 'Box' : 'Text', 'Box'])
    const shown = await foldedLabel(ui)
    expect(shown?.type).toBe('Text')
    expect(shown?.props).not.toHaveProperty('dimColor')
    expect(runsOf(shown)).toEqual([
      { type: 'Text', dimColor: true, text: 'В этой сессии:' },
      { type: 'Text', dimColor: true, text: 'В проекте:' },
    ])
    expect(joined(shown)).toBe('Заметки. В этой сессии: 2. В проекте: 3')
    await ui.unmount()
  })

  test(`the folded label has only В проекте: dim while this session has no notes (${surface})`, async ($, on) => {
    world(on, OTHERS_ONLY)
    const ui = await start($, surface)
    const shown = await foldedLabel(ui)
    expect(shown?.type).toBe('Text')
    expect(shown?.props).not.toHaveProperty('dimColor')
    expect(runsOf(shown)).toEqual([{ type: 'Text', dimColor: true, text: 'В проекте:' }])
    expect(joined(shown)).toBe('Заметки. В проекте: 1')
    await ui.unmount()
  })

  test(`the folded label has nothing dim while the project has no notes (${surface})`, async ($, on) => {
    world(on, [project('/work/blog'), '', header('Пост', 'sess-9'), '- [ ] Другой проект', ''].join('\n'))
    const ui = await start($, surface)
    const shown = await foldedLabel(ui)
    expect(shown?.type).toBe('Text')
    expect(shown?.props).not.toHaveProperty('dimColor')
    expect(runsOf(shown)).toEqual([])
    expect(joined(shown)).toBe('Заметки')
    await ui.unmount()
  })

  test(`the folded + and ≡ have no background and no gap, as in the header (${surface})`, async ($, on) => {
    world(on, MIXED)
    const ui = await start($, surface)
    expect((await ui.find({ type: 'Box' }))?.children[1]).toMatchObject({
      type: 'Box',
      props: { flexDirection: 'row' },
      children: [
        { type: 'Button', props: { key: 'fold:add', label: plus(surface) } },
        { type: 'Button', props: { key: 'toggle', label: '≡' } },
      ],
    })
    expect((await ui.find({ type: 'Box' }))?.children[1]).not.toHaveProperty(['props', 'gap'])
    expect((await ui.find({ key: 'fold:add' }))?.props.plain).toBe(true)
    expect((await ui.find({ key: 'toggle' }))?.props.plain).toBe(true)

    await ui.press({ key: 'toggle' })
    const head = ((await ui.find({ type: 'Box' }))?.children[0] as Drawn | undefined)?.children ?? []
    expect(head).toHaveLength(surface === 'desktop' ? 3 : 2)
    const right = head[head.length - 1]
    expect(right).toMatchObject({
      type: 'Box',
      props: { flexDirection: 'row' },
      children: [{ props: { key: 'head:add' } }, { props: { key: 'toggle' } }],
    })
    expect(right).not.toHaveProperty(['props', 'gap'])
    await ui.unmount()
  })

  test(`a press on the folded row or the header's middle does what ≡ does, on Desktop alone (${surface})`, async ($, on) => {
    world(on, MIXED)
    const ui = await start($, surface)
    if (surface === 'terminal') {
      expect(await ui.find({ key: 'fold:area' })).toBeUndefined()
      await ui.press({ key: 'toggle' })
      expect(await ui.find({ key: 'head:area' })).toBeUndefined()
    } else {
      await ui.press({ key: 'fold:area' })
      expect(await panelOpen(ui)).toBe(true)
      expect(await theField(ui)).toBeUndefined()
      await ui.press({ key: 'head:area' })
      expect(await panelOpen(ui)).toBe(false)
      expect(await label(ui)).toBe('Заметки. В этой сессии: 2. В проекте: 3')
    }
    await ui.unmount()
  })

  test(`the rule alone parts the header from the list, with no gap or padding (${surface})`, async ($, on) => {
    world(on, MIXED)
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    const panel = await ui.find({ type: 'Box' })
    expect(panel?.props.gap).toBeUndefined()
    expect(panel?.props.paddingTop).toBeUndefined()
    expect((panel?.children[1] as { children?: unknown[] } | undefined)?.children?.[0]).toMatchObject(
      surface === 'desktop' ? { type: 'Box', props: DESKTOP_RULE } : { type: 'Markdown', props: { text: '---' } },
    )
    await ui.unmount()
  })

  test(`a rule is Markdown in the terminal, and on Desktop the mod's own thin Box in the border color, half a row clear each side (${surface})`, async ($, on) => {
    world(on, [project(), '', header('Починка'), '- [ ] Одна', '- [ ] Две', ''].join('\n'))
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    const rules = (await rulesIn(ui)) as Drawn[]
    expect(rules).toHaveLength(2)
    for (const rule of rules) {
      if (surface === 'desktop') {
        expect(rule.type).toBe('Box')
        expect(rule.props).toEqual(DESKTOP_RULE)
        expect(rule.children ?? []).toHaveLength(0)
      } else {
        expect(rule).toMatchObject({ type: 'Markdown', props: { text: '---' } })
      }
    }
    await ui.unmount()
  })

  test(
    `with-notes hides the whole row while this session has no notes (${surface})`,
    { options: { showButton: 'with-notes' } },
    async ($, on) => {
      const { disk } = world(on, OTHERS_ONLY)
      const ui = await start($, surface)
      expect(await ui.find({ key: 'toggle' })).toBeUndefined()
      expect(await ui.find({ key: 'fold:add' })).toBeUndefined()
      expect(await ui.find({ type: 'Text', text: 'engine' })).toBeDefined()

      const opened = await command($, '')
      expect(opened.text).toBe('Панель заметок открыта')
      expect(await panelOpen(ui)).toBe(true)
      expect(await theField(ui)).toBeUndefined()

      await ui.press({ key: 'toggle' })
      expect(await ui.find({ key: 'toggle' })).toBeUndefined()

      await command($, 'Своя')
      expect(await label(ui)).toBe('Заметки. В этой сессии: 1. В проекте: 2')
      expect(await ui.find({ key: 'fold:add' })).toBeDefined()
      expect(disk.text()).toContain('- [ ] Своя')
      await ui.unmount()
    },
  )

  test(`the header has Сессия and Проект, + and ≡ on the right, both bare (${surface})`, async ($, on) => {
    world(on, MIXED)
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    expect(await ui.find({ key: 'mode' })).toBeUndefined()
    expect((await ui.find({ key: 'mode:session' }))?.props).toMatchObject({
      label: 'Сессия',
      dimColor: false,
    })
    expect((await ui.find({ key: 'mode:project' }))?.props).toMatchObject({
      label: 'Проект',
      dimColor: true,
    })
    const head = (await ui.find({ type: 'Box' }))?.children[0]
    expect(head).toMatchObject({ props: { justifyContent: 'space-between' } })
    const add = await ui.find({ key: 'head:add' })
    const fold = await ui.find({ key: 'toggle' })
    expect(add?.props).toMatchObject({ label: plus(surface) })
    expect(add?.props.plain).toBe(true)
    expect(fold?.props.label).toBe('≡')
    expect(fold?.props.plain).toBe(true)
    expect(fold?.props.role).toBeUndefined()
    const buttons = (await ui.findAll({ type: 'Button' })).map(button => button.key)
    expect(buttons.slice(0, surface === 'desktop' ? 5 : 4)).toEqual([
      'mode:session',
      'mode:project',
      ...areaKeys(surface, 'head:area'),
      'head:add',
      'toggle',
    ])
    expect(await ui.find({ type: 'Text', text: 'Чужая заметка' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: 'Починка' })).toBeUndefined()

    await ui.press({ key: 'mode:project' })
    expect((await ui.find({ key: 'mode:session' }))?.props.dimColor).toBe(true)
    expect((await ui.find({ key: 'mode:project' }))?.props.dimColor).toBe(false)
    const shown = await texts(ui)
    expect(shown).toEqual(['Вчерашняя', 'Чужая заметка', 'Починка', 'Своя первая', 'Своя вторая'])
    expect((await ui.find({ type: 'Text', text: 'Вчерашняя' }))?.props.dimColor).toBe(true)

    await ui.press({ key: 'mode:project' })
    expect((await ui.find({ key: 'mode:project' }))?.props.dimColor).toBe(false)
    await ui.unmount()
  })

  test(`the header's buttons read Сессия, Проект, + and ≡, with no counts (${surface})`, async ($, on) => {
    world(on, MIXED)
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    const head = async () =>
      (await ui.findAll({ type: 'Button' }))
        .filter(button => button.key !== 'head:area')
        .slice(0, 4)
        .map(button => button.props.label)
    expect(await head()).toEqual(['Сессия', 'Проект', plus(surface), '≡'])

    await ui.press({ key: 'mode:project' })
    expect(await head()).toEqual(['Сессия', 'Проект', plus(surface), '≡'])
    await ui.unmount()
  })

  test(`≡ opens the panel with no field, and with no notes only Заметок нет under the header (${surface})`, async ($, on) => {
    world(on, OTHERS_ONLY)
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    expect((await ui.find({ key: 'mode:session' }))?.props.label).toBe('Сессия')
    expect((await ui.find({ key: 'mode:project' }))?.props.label).toBe('Проект')
    expect(await texts(ui)).toEqual(['Заметок нет'])
    expect(await ui.findAll({ type: 'Input' })).toHaveLength(0)

    await ui.press({ key: 'mode:project' })
    expect(await texts(ui)).toEqual(['Вчерашняя', 'Чужая заметка'])
    expect(await ui.findAll({ type: 'Input' })).toHaveLength(0)
    await ui.unmount()
  })

  test(`+ puts an empty field first in the list, ✕ and ✓ under it dim (${surface})`, async ($, on) => {
    const { disk } = world(on, MIXED)
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    await ui.press({ key: 'mode:project' })
    await ui.press({ key: 'head:add' })
    expect(disk.toasts).toEqual([])
    expect(await rowsShown(ui)).toEqual([
      '[field]',
      'Вчерашняя',
      'Чужая заметка',
      'Починка',
      'Своя первая',
      'Своя вторая',
    ])
    const input = await theField(ui)
    expect(input?.key).toMatch(/^field:\d+$/)
    expect(input?.props).toMatchObject({
      rows: 3,
      placeholder: 'Новая заметка',
      value: '',
    })
    expect(input?.props).not.toHaveProperty('submitLabel')
    const list = (await ui.find({ type: 'Box' }))?.children[1]
    expect(list).toMatchObject({
      props: { flexDirection: 'column', flexGrow: 1 },
    })
    expect(list).not.toHaveProperty(['props', 'gap'])
    expect(list).not.toHaveProperty(['props', 'overflow'])
    const row = await ui.find({ type: 'Box', text: /^✕✓$/ })
    expect(row?.props).toMatchObject({ flexDirection: 'column', width: '100%', gap: 'xs' })
    expect(row?.children).toMatchObject([
      { type: 'Input' },
      {
        type: 'Box',
        props: { flexDirection: 'row', justifyContent: 'flex-end' },
        children: [
          { type: 'Button', props: { key: 'field:reset', label: '✕', plain: true } },
          { type: 'Button', props: { key: 'field:save', label: '✓', plain: true } },
        ],
      },
    ])
    expect(row?.children[1]).not.toHaveProperty(['props', 'gap'])
    expect((await ui.find({ key: 'field:reset' }))?.props.plain).toBe(true)
    expect((await ui.find({ key: 'field:save' }))?.props.plain).toBe(true)
    await dimmedField(ui)

    await ui.press({ key: 'mode:session' })
    expect(await rowsShown(ui)).toEqual(['[field]', 'Своя первая', 'Своя вторая'])
    await ui.unmount()
  })

  test(`typing writes no state and never redraws the field's value (${surface})`, async ($, on) => {
    const { disk } = world(on)
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    await ui.press({ key: 'head:add' })
    const key = await fieldKey(ui)

    const writes = disk.stateWrites.length
    const reads = disk.stateReads
    await typeIn(ui, 'Ч')
    await typeIn(ui, 'Черно')
    await typeIn(ui, 'Черновик\nвторая строка')
    expect(disk.stateWrites).toHaveLength(writes)
    expect(disk.stateReads).toBe(reads)

    await ui.redraw()
    expect(await fieldKey(ui)).toBe(key)
    expect(await fieldValue(ui)).toBe('')
    await ui.press({ key: 'mode:project' })
    expect(await fieldValue(ui)).toBe('')
    await dimmedField(ui)

    const shown = disk.stateWrites.length
    await typeIn(ui, '')
    expect(disk.stateWrites).toHaveLength(shown)
    expect(await fieldKey(ui)).toBe(key)
    await ui.unmount()
  })

  test(`✓ and Enter save a new note on top and close the field (${surface})`, async ($, on) => {
    const { disk } = world(on)
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })

    await ui.press({ key: 'head:add' })
    await typeIn(ui, '  Купить молоко  ')
    await ui.press({ key: 'field:save' })
    expect(disk.text()).toBe([project(), '', header(STAMP), '- [ ] Купить молоко', ''].join('\n'))
    expect(await theField(ui)).toBeUndefined()
    expect(await rowsShown(ui)).toEqual(['Купить молоко'])

    await ui.press({ key: 'head:add' })
    await enter(ui, 'Второе')
    expect(disk.text()).toBe(
      [project(), '', header(STAMP), '- [ ] Второе', '- [ ] Купить молоко', ''].join('\n'),
    )
    expect(await theField(ui)).toBeUndefined()
    expect(await rowsShown(ui)).toEqual(['Второе', 'Купить молоко'])
    expect((await ui.find({ key: 'mode:session' }))?.props.label).toBe('Сессия')

    await ui.press({ key: 'toggle' })
    expect(await label(ui)).toBe('Заметки. В этой сессии: 2. В проекте: 2')
    await ui.unmount()
  })

  test(`Enter closes an empty new field and an unchanged edit without writing (${surface})`, async ($, on) => {
    const initial = [project(), '', header('Починка'), '- [ ] Первая', '- [ ] Вторая', ''].join('\n')
    const { disk } = world(on, initial)
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    const puts = disk.puts()

    await ui.press({ key: 'head:add' })
    await enter(ui, '')
    expect(await theField(ui)).toBeUndefined()
    await ui.press({ key: 'head:add' })
    await typeIn(ui, '  \n ')
    await enter(ui, '  \n \r\n ')
    expect(await theField(ui)).toBeUndefined()

    await ui.press({ key: await keyOf(ui, 'edit:', 0) })
    await enter(ui, 'Первая')
    expect(await theField(ui)).toBeUndefined()
    await ui.press({ key: await keyOf(ui, 'edit:', 0) })
    await enter(ui, ' \n ')
    expect(await theField(ui)).toBeUndefined()
    expect(disk.puts()).toBe(puts)
    expect(disk.text()).toBe(initial)

    await ui.press({ key: await keyOf(ui, 'edit:', 1) })
    await typeIn(ui, 'Вторая,\nисправленная  ')
    await enter(ui, 'Вторая,\nисправленная  ')
    expect(await theField(ui)).toBeUndefined()
    expect(disk.text()).toBe(
      [project(), '', header('Починка'), '- [ ] Первая', '- [ ] Вторая,', '  исправленная', ''].join(
        '\n',
      ),
    )
    expect(await rowsShown(ui)).toEqual(['Первая', 'Вторая,', 'исправленная'])

    await ui.press({ key: await keyOf(ui, 'edit:', 0) })
    await typeIn(ui, 'Первая!')
    await ui.press({ key: 'field:save' })
    expect(disk.text()).toBe(
      [project(), '', header('Починка'), '- [ ] Первая!', '- [ ] Вторая,', '  исправленная', ''].join(
        '\n',
      ),
    )
    expect(await theField(ui)).toBeUndefined()
    await ui.unmount()
  })

  test(`✕ closes the field and writes nothing, typed in or not (${surface})`, async ($, on) => {
    const initial = [project(), '', header('Починка'), '- [ ] Первая', '- [ ] Вторая', ''].join('\n')
    const { disk } = world(on, initial)
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    const puts = disk.puts()

    await ui.press({ key: 'head:add' })
    await ui.press({ key: 'field:reset' })
    expect(await theField(ui)).toBeUndefined()
    expect(await rowsShown(ui)).toEqual(['Первая', 'Вторая'])

    await ui.press({ key: 'head:add' })
    await typeIn(ui, 'Черновик')
    await ui.press({ key: 'field:reset' })
    expect(await theField(ui)).toBeUndefined()
    expect(await rowsShown(ui)).toEqual(['Первая', 'Вторая'])
    await ui.press({ key: 'head:add' })
    expect(await fieldValue(ui)).toBe('')
    await ui.press({ key: 'field:reset' })

    await ui.press({ key: await keyOf(ui, 'edit:', 1) })
    await ui.press({ key: 'field:reset' })
    expect(await theField(ui)).toBeUndefined()
    expect(await rowsShown(ui)).toEqual(['Первая', 'Вторая'])

    await ui.press({ key: await keyOf(ui, 'edit:', 1) })
    await typeIn(ui, 'Вторая\nправка')
    await ui.press({ key: 'field:reset' })
    expect(await theField(ui)).toBeUndefined()
    expect(await rowsShown(ui)).toEqual(['Первая', 'Вторая'])
    await ui.press({ key: await keyOf(ui, 'edit:', 1) })
    expect(await fieldValue(ui)).toBe('Вторая')

    expect(disk.puts()).toBe(puts)
    expect(disk.text()).toBe(initial)
    expect(disk.toasts).toEqual([])
    await ui.unmount()
  })

  test(`✓ closes an unchanged field without writing and saves a changed one (${surface})`, async ($, on) => {
    const initial = [project(), '', header('Починка'), '- [ ] Первая', ''].join('\n')
    const { disk } = world(on, initial)
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    const puts = disk.puts()

    await ui.press({ key: 'head:add' })
    await ui.press({ key: 'field:save' })
    expect(await theField(ui)).toBeUndefined()

    await ui.press({ key: await keyOf(ui, 'edit:') })
    await ui.press({ key: 'field:save' })
    expect(await theField(ui)).toBeUndefined()
    await ui.press({ key: await keyOf(ui, 'edit:') })
    await typeIn(ui, 'Первая!')
    await typeIn(ui, 'Первая')
    await ui.press({ key: 'field:save' })
    expect(await theField(ui)).toBeUndefined()
    expect(await rowsShown(ui)).toEqual(['Первая'])
    expect(disk.puts()).toBe(puts)
    expect(disk.text()).toBe(initial)

    await ui.press({ key: await keyOf(ui, 'edit:') })
    await typeIn(ui, 'Первая\nправка')
    await ui.press({ key: 'field:save' })
    expect(await theField(ui)).toBeUndefined()
    expect(disk.text()).toBe([project(), '', header('Починка'), '- [ ] Первая', '  правка', ''].join('\n'))
    expect(await rowsShown(ui)).toEqual(['Первая', 'правка'])
    expect(disk.toasts).toEqual([])
    await ui.unmount()
  })

  test(`✎ turns the note into the field in place; one field at a time (${surface})`, async ($, on) => {
    const initial = [project(), '', header('Починка'), '- [ ] Первая', '- [ ] Вторая', '- [ ] Третья', ''].join('\n')
    const { disk } = world(on, initial)
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })

    await ui.press({ key: await keyOf(ui, 'edit:', 1) })
    expect(disk.toasts).toEqual([])
    expect(await rowsShown(ui)).toEqual(['Первая', '[field]', 'Третья'])
    const edit = await theField(ui)
    expect(edit?.props).toMatchObject({ rows: 3, value: 'Вторая' })
    expect(edit?.props).not.toHaveProperty('submitLabel')
    expect(edit?.props.placeholder).toBeUndefined()
    await dimmedField(ui)
    await typeIn(ui, 'Вторая правка')

    await ui.press({ key: 'head:add' })
    expect(await rowsShown(ui)).toEqual(['[field]', 'Первая', 'Вторая', 'Третья'])
    expect((await theField(ui))?.props).toMatchObject({ value: '', placeholder: 'Новая заметка' })
    await dimmedField(ui)
    expect(disk.text()).toBe(initial)

    await typeIn(ui, 'Черновик')
    await ui.press({ key: await keyOf(ui, 'edit:', 0) })
    expect(await rowsShown(ui)).toEqual(['[field]', 'Вторая', 'Третья'])
    expect(await fieldValue(ui)).toBe('Первая')
    expect((await theField(ui))?.props.placeholder).toBeUndefined()
    await dimmedField(ui)
    expect(disk.text()).toBe(initial)

    await ui.press({ key: await keyOf(ui, 'edit:', 1) })
    expect(await rowsShown(ui)).toEqual(['Первая', 'Вторая', '[field]'])
    expect(await fieldValue(ui)).toBe('Третья')
    await ui.unmount()
  })

  test(`folding keeps the field; ≡ brings it back with the text (${surface})`, async ($, on) => {
    const { disk } = world(on, [project(), '', header('Починка'), '- [ ] Первая', ''].join('\n'))
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    await ui.press({ key: 'head:add' })
    const first = await fieldKey(ui)
    await typeIn(ui, 'Не забыть')

    await ui.press({ key: 'toggle' })
    expect(await theField(ui)).toBeUndefined()
    expect(await label(ui)).toBe('Заметки. В этой сессии: 1. В проекте: 1')

    await ui.press({ key: 'toggle' })
    const back = await fieldKey(ui)
    expect(back).not.toBe(first)
    expect(await fieldValue(ui)).toBe('Не забыть')
    await dimmedField(ui)
    expect(await rowsShown(ui)).toEqual(['[field]', 'Первая'])

    await ui.press({ key: 'toggle' })
    await command($, '')
    expect(await fieldValue(ui)).toBe('Не забыть')
    expect(await fieldKey(ui)).not.toBe(back)

    await ui.press({ key: 'field:save' })
    expect(disk.text()).toBe(
      [project(), '', header('Починка'), '- [ ] Не забыть', '- [ ] Первая', ''].join('\n'),
    )
    expect(await theField(ui)).toBeUndefined()

    await ui.press({ key: await keyOf(ui, 'edit:', 1) })
    await typeIn(ui, 'Первая\nправка')
    await ui.press({ key: 'toggle' })
    await ui.press({ key: 'toggle' })
    expect(await fieldValue(ui)).toBe('Первая\nправка')
    expect(await rowsShown(ui)).toEqual(['Не забыть', '[field]'])
    await dimmedField(ui)
    await ui.unmount()
  })

  test(`+ while folded opens the panel with a new field first (${surface})`, async ($, on) => {
    const { disk } = world(on, MIXED)
    const ui = await start($, surface)
    const reads = disk.reads
    await ui.press({ key: 'fold:add' })
    expect(disk.toasts).toEqual([])
    expect(await panelOpen(ui)).toBe(true)
    expect(disk.reads).toBe(reads + 1)
    expect(await rowsShown(ui)).toEqual(['[field]', 'Своя первая', 'Своя вторая'])
    expect((await theField(ui))?.props).toMatchObject({ value: '', placeholder: 'Новая заметка' })
    await typeIn(ui, 'Старый черновик')

    await ui.press({ key: 'mode:project' })
    await ui.press({ key: 'toggle' })
    await ui.press({ key: 'fold:add' })
    expect(await rowsShown(ui)).toEqual([
      '[field]',
      'Вчерашняя',
      'Чужая заметка',
      'Починка',
      'Своя первая',
      'Своя вторая',
    ])
    expect(await fieldValue(ui)).toBe('')
    await dimmedField(ui)
    await ui.unmount()
  })

  test(`a multi-line note keeps its lines in the file, the list, → and ✎ (${surface})`, async ($, on) => {
    const { disk, clock } = world(on)
    const fills: string[] = []
    on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
    on('prompt.fill', (_, e) => {
      fills.push(e.text)

      return { isFilled: true }
    })
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })

    await ui.press({ key: 'head:add' })
    await enter(ui, '\r\n Купить:  \r\n  - молоко\n\nи позвонить \n\n')
    expect(disk.text()).toBe(
      [project(), '', header(STAMP), '- [ ] Купить:', '    - молоко', '', '  и позвонить', ''].join(
        '\n',
      ),
    )
    expect(await texts(ui)).toEqual(['Купить:', '  - молоко', ' ', 'и позвонить'])
    for (const shown of await ui.findAll({ type: 'Text' })) {
      expect(shown.props.wrap).toBe('wrap')
    }

    await ui.press({ key: await keyOf(ui, 'fill:') })
    expect(fills).toEqual(['Купить:\n  - молоко\n\nи позвонить'])

    await ui.press({ key: await keyOf(ui, 'edit:') })
    expect(await fieldValue(ui)).toBe('Купить:\n  - молоко\n\nи позвонить')
    await enter(ui, 'Купить:\n  - молоко\n  - хлеб')
    expect(disk.text()).toBe(
      [project(), '', header(STAMP), '- [ ] Купить:', '    - молоко', '    - хлеб', ''].join('\n'),
    )
    expect(await texts(ui)).toEqual(['Купить:', '  - молоко', '  - хлеб'])

    await ui.press({ key: await keyOf(ui, 'done:') })
    await clock.advance(5000)
    expect(disk.text()).toBe('')
    await ui.unmount()
  })

  test(`a note row is →, then its text, then ✎ and ✕, with no ☐ (${surface})`, async ($, on) => {
    world(on, [project(), '', header('Починка'), '- [ ] Позвонить', ''].join('\n'))
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    const row = await firstRow(ui)
    expect(row?.props).toMatchObject({ flexDirection: 'row', gap: 1 })
    const children = (row?.children ?? []) as Drawn[]
    expect(children.map(child => child.type)).toEqual(['Button', 'Box', 'Box'])
    expect(children[0]?.props.label).toBe('→')
    expect(String(children[0]?.props.key)).toStartWith('fill:')
    expect(children[1]?.props).toMatchObject({ flexDirection: 'column' })
    expect(joined(children[1])).toBe('Позвонить')
    expect(await ui.find({ text: /☐/ })).toBeUndefined()
    await ui.unmount()
  })

  test(`a note's addresses are bare Links amid its text, the rest drawn as typed (${surface})`, async ($, on) => {
    world(
      on,
      [
        project(),
        '',
        header('Починка'),
        '- [ ] Статья https://example.com/a?b=1 — прочитать',
        '  См. https://a.b/x, потом http://localhost:3000/y, http://c.d и file:///Users/me/x.txt.',
        '  https://en.wikipedia.org/wiki/Foo_(bar)',
        '  Позвонить',
        '  _foo_ *bar* [x](https://a.b)',
        '',
      ].join('\n'),
    )
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    const column = (await firstRow(ui))?.children?.[1] as Drawn | undefined
    const lines = (column?.children ?? []) as Drawn[]
    expect(lines.map(line => [line.type, line.props.wrap])).toEqual(
      Array.from({ length: 5 }, () => ['Text', 'wrap']),
    )
    const link = (href: string) => ({ type: 'Link', props: { href }, children: [] })
    const shown = lines.map(line =>
      (line.children ?? []).map(child => {
        if (typeof child === 'string') return child
        const { type, props, children = [] } = child as Drawn

        return { type, props, children }
      }),
    )
    expect(shown).toEqual([
      ['Статья ', link('https://example.com/a?b=1'), ' — прочитать'],
      [
        'См. ',
        link('https://a.b/x'),
        ', потом ',
        link('http://localhost:3000/y'),
        ', http://c.d и file:///Users/me/x.txt.',
      ],
      [link('https://en.wikipedia.org/wiki/Foo_(bar)')],
      ['Позвонить'],
      ['_foo_ *bar* [x](', link('https://a.b'), ')'],
    ])
    expect(await ui.findAll({ type: 'Markdown', text: /foo|example/ })).toHaveLength(0)
    await ui.unmount()
  })

  test(`✎ and the delete control share a row Box with no gap, delete last (${surface})`, async ($, on) => {
    world(on, [project(), '', header('Починка'), '- [ ] Позвонить', ''].join('\n'))
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    const right = (await firstRow(ui))?.children?.[2] as Drawn | undefined
    expect(right?.type).toBe('Box')
    expect(right?.props).toEqual({ flexDirection: 'row' })
    const [edit, del] = (right?.children ?? []) as Drawn[]
    expect(edit?.props.label).toBe('✎')
    if (surface === 'terminal') {
      expect(del).toMatchObject({ type: 'Button', props: { label: '✕', plain: true } })
      expect(String(del?.props.key)).toStartWith('done:')
    } else {
      expect(del?.type).toBe('Box')
      expect(String(del?.props.key)).toStartWith('trash:')
      const [size, dim, bright, top] = (del?.children ?? []) as Drawn[]
      expect(size).toMatchObject({ type: 'Button', props: { plain: true, label: '\u2007' } })
      expect(dim?.props).toMatchObject({ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0 })
      expect(String((dim?.children?.[0] as Drawn | undefined)?.props.source)).toContain('#616161')
      expect(bright?.props).toMatchObject({ position: 'absolute', left: -400, right: 400 })
      expect((bright as { hover?: unknown } | undefined)?.hover).toEqual({ left: 0, right: 0 })
      expect(bright?.props).not.toHaveProperty('display')
      expect(String((bright?.children?.[0] as Drawn | undefined)?.props.source)).toContain('#181818')
      const press = top?.children?.[0] as Drawn | undefined
      expect(press).toMatchObject({ type: 'Button', props: { plain: true, label: '\u2007' } })
      expect(String(press?.props.key)).toStartWith('done:')
    }
    await ui.unmount()
  })

  test(`→, ✎ and the delete control are dim (${surface})`, async ($, on) => {
    world(on, [project(), '', header('Починка'), '- [ ] Позвонить', ''].join('\n'))
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    for (const prefix of surface === 'terminal' ? ['fill:', 'edit:', 'done:'] : ['fill:', 'edit:']) {
      expect((await ui.find({ key: await keyOf(ui, prefix) }))?.props.dimColor).toBe(true)
    }
    if (surface === 'desktop') {
      expect(await ui.find({ type: 'Svg', props: { source: /#616161/ } })).toBeDefined()
    }
    await ui.unmount()
  })

  test(`a multi-line note row keeps its buttons at the top (${surface})`, async ($, on) => {
    world(on, [project(), '', header('Починка'), '- [ ] Позвонить', '  и купить хлеб', ''].join('\n'))
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    expect((await firstRow(ui))?.props.alignItems).toBe('flex-start')
    await ui.unmount()
  })

  test(`after ✕ the row holds only ↺, flush right where ✕ was (${surface})`, async ($, on) => {
    world(on, [project(), '', header('Починка'), '- [ ] Позвонить', ''].join('\n'))
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    await ui.press({ key: await keyOf(ui, 'done:') })
    const row = await firstRow(ui)
    expect(row).toMatchObject({
      type: 'Box',
      props: { flexDirection: 'row', justifyContent: 'flex-end' },
    })
    expect(row?.children).toHaveLength(1)
    const undo = row?.children?.[0] as Drawn | undefined
    expect(undo).toMatchObject({ type: 'Button', props: { label: '↺', plain: true } })
    expect(String(undo?.props.key)).toStartWith('undo:')
    await ui.unmount()
  })

  test(`✕ leaves only ↺ for 5 seconds, and ↺ keeps the note (${surface})`, async ($, on) => {
    const initial = [project(), '', header('Починка'), '- [ ] Позвонить', ''].join('\n')
    const { disk, clock } = world(on, initial)
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })

    await ui.press({ key: await keyOf(ui, 'done:') })
    expect(await ui.find({ type: 'Text', text: 'Позвонить' })).toBeUndefined()
    expect(await ui.findAll({ type: 'Text' })).toHaveLength(0)
    const undo = await ui.find({ key: await keyOf(ui, 'undo:') })
    expect(undo?.props.label).toBe('↺')
    expect(undo?.props.plain).toBe(true)
    const list = (await ui.find({ type: 'Box' }))?.children[1]
    expect(list).toMatchObject({
      children: [
        surface === 'desktop' ? { type: 'Box', props: DESKTOP_RULE } : { type: 'Markdown' },
        { type: 'Box', children: [{ type: 'Button' }] },
      ],
    })
    expect((await ui.find({ key: 'mode:session' }))?.props.label).toBe('Сессия')

    await clock.advance(3000)
    await ui.press({ key: await keyOf(ui, 'undo:') })
    expect(await ui.find({ type: 'Text', text: 'Позвонить' })).toBeDefined()
    expect(await ui.find({ text: '↺' })).toBeUndefined()

    await clock.advance(6000)
    expect(disk.text()).toBe(initial)
    await ui.press({ key: 'toggle' })
    expect(await label(ui)).toBe('Заметки. В этой сессии: 1. В проекте: 1')
    await ui.unmount()
  })

  test(`↺ is bare (${surface})`, async ($, on) => {
    world(on, [project(), '', header('Починка'), '- [ ] Позвонить', ''].join('\n'))
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    await ui.press({ key: await keyOf(ui, 'done:') })
    expect((await ui.find({ key: await keyOf(ui, 'undo:') }))?.props).toMatchObject({
      label: '↺',
      plain: true,
    })
    await ui.unmount()
  })

  test(`↺ is not dim (${surface})`, async ($, on) => {
    world(on, [project(), '', header('Починка'), '- [ ] Позвонить', ''].join('\n'))
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    await ui.press({ key: await keyOf(ui, 'done:') })
    expect((await ui.find({ key: await keyOf(ui, 'undo:') }))?.props).not.toHaveProperty('dimColor')
    await ui.unmount()
  })

  test(`✕ and 5 seconds delete the line and empty headers (${surface})`, async ($, on) => {
    const other = '/work/blog'
    const initial = [
      project(),
      '',
      header('Починка'),
      '- [ ] Позвонить',
      '',
      header('Вчера', 'sess-0'),
      '- [ ] Купить хлеб',
      '- [x] Отмечено руками',
      '',
      project(other),
      '',
      header('Пост', 'sess-9'),
      '- [ ] Дописать пост',
      '',
    ].join('\n')
    const { disk, clock } = world(on, initial)
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })

    await ui.press({ key: await keyOf(ui, 'done:') })
    await clock.advance(4999)
    expect(disk.text()).toBe(initial)
    await clock.advance(1)
    expect(disk.text()).toBe(
      [
        project(),
        '',
        header('Вчера', 'sess-0'),
        '- [ ] Купить хлеб',
        '- [x] Отмечено руками',
        '',
        project(other),
        '',
        header('Пост', 'sess-9'),
        '- [ ] Дописать пост',
        '',
      ].join('\n'),
    )
    expect(await ui.find({ text: '↺' })).toBeUndefined()
    expect(await texts(ui)).toEqual(['Заметок нет'])

    await ui.press({ key: 'mode:project' })
    expect(await ui.find({ type: 'Text', text: 'Отмечено руками' })).toBeUndefined()
    await ui.press({ key: await keyOf(ui, 'done:') })
    await clock.advance(5000)
    // The ticked line stays; the session and then the project are left with
    // no notes, so both headers above it go.
    expect(disk.text()).toBe(
      [
        '- [x] Отмечено руками',
        '',
        project(other),
        '',
        header('Пост', 'sess-9'),
        '- [ ] Дописать пост',
        '',
      ].join('\n'),
    )
    await ui.unmount()
  })

  test(`the last note of a project takes its headers with it (${surface})`, async ($, on) => {
    const { disk, clock } = world(on, [project(), '', header('Починка'), '- [ ] Одна', ''].join('\n'))
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    await ui.press({ key: await keyOf(ui, 'done:') })
    await clock.advance(5000)
    expect(disk.text()).toBe('')
    await ui.unmount()
  })

  test(`a note being edited follows a note added above it (${surface})`, async ($, on) => {
    const initial = [project(), '', header('Починка'), '- [ ] Дубль', '- [ ] Дубль', ''].join('\n')
    const { disk } = world(on, initial)
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    await ui.press({ key: await keyOf(ui, 'edit:', 1) })
    await typeIn(ui, 'Дубль второй')
    await command($, 'Дубль')
    expect(await rowsShown(ui)).toEqual(['Дубль', 'Дубль', '[field]'])
    await ui.press({ key: 'field:save' })
    expect(disk.text()).toBe(
      [project(), '', header('Починка'), '- [ ] Дубль', '- [ ] Дубль', '- [ ] Дубль второй', ''].join(
        '\n',
      ),
    )
    await ui.unmount()
  })

  test(`a rule parts every two rows of the list and tops the first, none last (${surface})`, async ($, on) => {
    world(on, [project(), '', header('Починка'), '- [ ] Одна', '- [ ] Две', '- [ ] Три', ''].join('\n'))
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    expect(await listRows(ui)).toEqual(['---', 'Одна', '---', 'Две', '---', 'Три'])
    expect(await rulesIn(ui)).toHaveLength(3)

    await ui.press({ key: 'head:add' })
    expect(await listRows(ui)).toEqual(['---', '[field]', '---', 'Одна', '---', 'Две', '---', 'Три'])

    await ui.press({ key: await keyOf(ui, 'edit:', 1) })
    expect(await listRows(ui)).toEqual(['---', 'Одна', '---', '[field]', '---', 'Три'])

    await ui.press({ key: 'field:reset' })
    await ui.press({ key: await keyOf(ui, 'done:', 1) })
    expect(await listRows(ui)).toEqual(['---', 'Одна', '---', '↺', '---', 'Три'])
    await ui.unmount()
  })

  test(`a rule tops the list, and with no notes and no field Заметок нет is under it (${surface})`, async ($, on) => {
    world(on, OTHERS_ONLY)
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    expect(await listRows(ui)).toEqual(['---', 'Заметок нет'])

    await ui.press({ key: 'mode:project' })
    expect(await listRows(ui)).toEqual(['---', '# Вчерашняя', SPACE, 'Чужая заметка'])

    await ui.press({ key: 'mode:session' })
    await command($, 'Своя')
    expect(await listRows(ui)).toEqual(['---', 'Своя'])
    await ui.unmount()
  })

  test(`Заметок нет stands centred and dim, a line clear of the rule and the bottom (${surface})`, async ($, on) => {
    world(on, OTHERS_ONLY)
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    const list = (await ui.find({ type: 'Box' }))?.children[1] as Drawn | undefined
    const empty = list?.children?.[1] as Drawn | undefined
    expect(empty?.props).toEqual({
      flexDirection: 'row',
      justifyContent: 'center',
      paddingY: surface === 'desktop' ? 2 : 1,
    })
    expect(runsOf(empty)).toEqual([{ type: 'Text', dimColor: true, text: 'Заметок нет' }])
    await ui.unmount()
  })

  test(`Заметок нет gives way to the field and to ↺, and comes back after (${surface})`, async ($, on) => {
    const { clock } = world(on, [project(), '', header('Починка'), '- [ ] Одна', ''].join('\n'))
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    await ui.press({ key: await keyOf(ui, 'done:') })
    expect(await listRows(ui)).toEqual(['---', '↺'])
    await clock.advance(5000)
    expect(await listRows(ui)).toEqual(['---', 'Заметок нет'])

    await ui.press({ key: 'head:add' })
    expect(await listRows(ui)).toEqual(['---', '[field]'])
    await ui.press({ key: 'field:reset' })
    expect(await listRows(ui)).toEqual(['---', 'Заметок нет'])
    await ui.unmount()
  })

  test(`in Проект an empty row, not a rule, parts a session's title from the rows next to it (${surface})`, async ($, on) => {
    world(on, MIXED)
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    await ui.press({ key: 'mode:project' })
    const sessions = ['# Вчерашняя', SPACE, 'Чужая заметка', SPACE, '# Починка', SPACE, 'Своя первая', '---', 'Своя вторая']
    expect(await listRows(ui)).toEqual(['---', ...sessions])
    expect(await rulesIn(ui)).toHaveLength(2)

    await ui.press({ key: 'head:add' })
    expect(await listRows(ui)).toEqual(['---', '[field]', SPACE, ...sessions])

    await ui.press({ key: 'mode:session' })
    expect(await listRows(ui)).toEqual(['---', '[field]', '---', 'Своя первая', '---', 'Своя вторая'])
    await ui.unmount()
  })

  test(`the folded buttons are bare, and in the open panel only the modes have a background (${surface})`, async ($, on) => {
    world(on, [project(), '', header('Починка'), '- [ ] Одна', '- [ ] Две', '- [ ] Три', ''].join('\n'))
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    const bare = async () =>
      (await ui.findAll({ type: 'Button' }))
        .filter(button => button.props.plain === true)
        .map(button => String(button.props.label))
        .sort()
    // Desktop's trash is a drawing between two bare Buttons with a blank label.
    const del = surface === 'terminal' ? ['✕'] : ['\u2007', '\u2007']
    const notes = [...del, ...del, ...del]
    // Desktop's press area over the header's middle, then over the folded row.
    const area = surface === 'desktop' ? [WIDE] : []
    expect(await bare()).toEqual([...area, plus(surface), '≡', '→', '→', '→', '✎', '✎', '✎', ...notes].sort())

    await ui.press({ key: 'head:add' })
    expect(await bare()).toEqual(
      [...area, plus(surface), '≡', '→', '→', '→', '✎', '✎', '✎', ...notes, '✕', '✓'].sort(),
    )

    await ui.press({ key: 'toggle' })
    expect(await theField(ui)).toBeUndefined()
    expect(await bare()).toEqual([...area, plus(surface), '≡'].sort())
    expect(await label(ui)).toBe('Заметки. В этой сессии: 3. В проекте: 3')
    await ui.unmount()
  })

  test(`the file is read at the start and at each open, never by a timer (${surface})`, async ($, on) => {
    const { disk, clock } = world(on, [project(), '', header('Починка'), '- [ ] Одна', ''].join('\n'))
    const ui = await start($, surface)
    expect(await label(ui)).toBe('Заметки. В этой сессии: 1. В проекте: 1')
    const atStart = disk.reads

    disk.put([project(), '', header('Починка'), '- [ ] Две', '- [ ] Одна', ''].join('\n'))
    await clock.advance(120000)
    expect(disk.reads).toBe(atStart)
    expect(await label(ui)).toBe('Заметки. В этой сессии: 1. В проекте: 1')

    await ui.press({ key: 'toggle' })
    expect(disk.reads).toBe(atStart + 1)
    expect(await ui.find({ type: 'Text', text: 'Две' })).toBeDefined()

    disk.put([project(), '', header('Починка'), '- [ ] Три', '- [ ] Две', '- [ ] Одна', ''].join('\n'))
    await clock.advance(120000)
    expect(disk.reads).toBe(atStart + 1)
    expect(await ui.find({ type: 'Text', text: 'Три' })).toBeUndefined()
    await ui.press({ key: 'toggle' })
    expect(await label(ui)).toBe('Заметки. В этой сессии: 2. В проекте: 2')
    await ui.press({ key: 'toggle' })
    expect(await ui.find({ type: 'Text', text: 'Три' })).toBeDefined()
    await ui.press({ key: 'toggle' })
    expect(await label(ui)).toBe('Заметки. В этой сессии: 3. В проекте: 3')
    await ui.unmount()
  })

  test(`a note gone from the file is not written over (${surface})`, async ($, on) => {
    const { disk, clock } = world(on, [project(), '', header('Починка'), '- [ ] Старая', ''].join('\n'))
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    await ui.press({ key: await keyOf(ui, 'done:') })
    const outside = [project(), '', header('Починка'), '- [ ] Уже другая', ''].join('\n')
    disk.put(outside)
    await clock.advance(5000)
    expect(disk.text()).toBe(outside)
    expect(disk.toasts).toContain('Заметка изменилась в файле — список обновлён')
    expect(await ui.find({ type: 'Text', text: 'Уже другая' })).toBeDefined()
    await ui.unmount()
  })

  test(`/notes with text saves it and keeps it out of the command's rows (${surface})`, async ($, on) => {
    const { disk } = world(on)
    const ui = await start($, surface)
    const out = await command($, 'Позвонить\nв банк')
    expect(out.text).toBe('Заметка записана')
    expect(disk.args).toEqual([''])
    expect(disk.text()).toBe(
      [project(), '', header(STAMP), '- [ ] Позвонить в банк', ''].join('\n'),
    )
    expect(await label(ui)).toBe('Заметки. В этой сессии: 1. В проекте: 1')

    const opened = await command($, '  ')
    expect(opened.text).toBe('Панель заметок открыта')
    expect(await panelOpen(ui)).toBe(true)
    expect(await theField(ui)).toBeUndefined()
    await ui.unmount()
  })

  test(`→ appends the note to the prompt box (${surface})`, async ($, on) => {
    world(on, [project(), '', header('Починка'), '- [ ] Проверить логи', ''].join('\n'))
    const fills: { text: string; mode: unknown }[] = []
    on('prompt.read', () => ({ value: { text: 'Посмотри', cursor: 8 } }))
    on('prompt.fill', (_, e) => {
      fills.push({ text: e.text, mode: e.mode })

      return { isFilled: true }
    })
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    await ui.press({ key: await keyOf(ui, 'fill:') })
    expect(fills).toEqual([{ text: '\nПроверить логи', mode: 'append' }])
    expect(await ui.find({ type: 'Text', text: 'Проверить логи' })).toBeDefined()
    await ui.unmount()
  })

  test(`→ takes a new key after each press, and the new → appends again (${surface})`, async ($, on) => {
    world(on, [project(), '', header('Починка'), '- [ ] Проверить логи', ''].join('\n'))
    const fills: string[] = []
    on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
    on('prompt.fill', (_, e) => {
      fills.push(e.text)

      return { isFilled: true }
    })
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    const before = await keyOf(ui, 'fill:')
    await ui.press({ key: before })
    expect(fills).toEqual(['Проверить логи'])

    const after = await keyOf(ui, 'fill:')
    expect(after).not.toBe(before)
    expect(await ui.find({ key: before })).toBeUndefined()

    await ui.press({ key: after })
    expect(fills).toEqual(['Проверить логи', 'Проверить логи'])
    await ui.unmount()
  })

  test(`→ falls back to the clipboard, then to osascript, with the whole note (${surface})`, async ($, on) => {
    const { disk } = world(
      on,
      [project(), '', header('Починка'), '- [ ] Проверить "логи"', '  и метрики', ''].join('\n'),
    )
    on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
    on('prompt.fill', () => ({ isFilled: false, refusal: 'dialog' }))
    on('ui.copy', (_, e) => {
      disk.copies.push(e.text)

      return { value: { isCopied: false, reason: 'no-clipboard' } }
    })
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    await ui.press({ key: await keyOf(ui, 'fill:') })
    expect(disk.copies).toEqual(['Проверить "логи"\nи метрики'])
    expect(disk.runs.filter(argv => argv[0] === 'osascript')).toEqual([
      [
        'osascript',
        '-e',
        'on run argv',
        '-e',
        'set the clipboard to (item 1 of argv)',
        '-e',
        'end run',
        'Проверить "логи"\nи метрики',
      ],
    ])
    expect(disk.toasts).toEqual(['Скопировано в буфер'])
    await ui.unmount()
  })

  test(`a new note takes this session's last title from the transcript (${surface})`, async ($, on) => {
    const { disk } = world(on)
    disk.transcripts.set(
      TRANSCRIPT,
      [
        JSON.stringify({ type: 'user', message: 'привет' }),
        titled('Старое название'),
        titled('Чужая сессия', 'sess-0'),
        titled('Починка  корзины\n'),
        JSON.stringify({ type: 'assistant', message: 'ок' }),
      ].join('\n'),
    )
    const ui = await start($, surface)
    expect(disk.runs).toEqual([])
    await command($, 'Одна')
    expect(disk.runs).toEqual([['grep', '-F', '"type":"custom-title"', TRANSCRIPT]])
    expect(disk.text()).toBe([project(), '', header('Починка  корзины'), '- [ ] Одна', ''].join('\n'))
    expect(disk.toasts).toEqual([])
    await ui.unmount()
  })

  test(`opening the panel renames the header once the session has a title (${surface})`, async ($, on) => {
    const initial = [project(), '', header(STAMP), '- [ ] Одна', ''].join('\n')
    const { disk } = world(on, initial)
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    expect(disk.text()).toBe(initial)

    disk.transcripts.set(TRANSCRIPT, titled('Починка корзины'))
    await ui.redraw()
    await ui.press({ key: 'toggle' })
    await ui.redraw()
    expect(disk.runs).toEqual([])
    expect(disk.text()).toBe(initial)

    await ui.press({ key: 'toggle' })
    expect(disk.runs).toHaveLength(1)
    expect(disk.text()).toBe([project(), '', header('Починка корзины'), '- [ ] Одна', ''].join('\n'))
    const puts = disk.puts()

    await ui.press({ key: 'toggle' })
    await ui.press({ key: 'toggle' })
    expect(disk.puts()).toBe(puts)
    expect(disk.toasts).toEqual([])
    await ui.unmount()
  })

  test(`with no title the header keeps the start time (${surface})`, async ($, on) => {
    const { disk } = world(on)
    const ui = await start($, surface)
    await command($, 'Без транскрипта')
    expect(disk.text()).toBe([project(), '', header(STAMP), '- [ ] Без транскрипта', ''].join('\n'))
    expect(disk.logs.some(line => line.startsWith('Название сессии не прочитано'))).toBe(true)

    disk.transcripts.set(TRANSCRIPT, [titled('Чужая', 'sess-0'), '{"type":"user"}'].join('\n'))
    await command($, 'Без названия')
    expect(disk.text()).toBe(
      [project(), '', header(STAMP), '- [ ] Без названия', '- [ ] Без транскрипта', ''].join('\n'),
    )
    expect(disk.toasts).toEqual([])
    await ui.unmount()
  })

  test(`a transcript filed under another folder is found too (${surface})`, async ($, on) => {
    const { disk } = world(on)
    const elsewhere = `${PROJECTS}/-work-shop-worktree/${SESSION}.jsonl`
    disk.transcripts.set(`${PROJECTS}/-work-blog/sess-9.jsonl`, titled('Пост', 'sess-9'))
    disk.transcripts.set(elsewhere, titled('Из ворктри'))
    const ui = await start($, surface)
    await command($, 'Одна')
    expect(disk.runs).toEqual([['grep', '-F', '"type":"custom-title"', elsewhere]])
    expect(disk.text()).toBe([project(), '', header('Из ворктри'), '- [ ] Одна', ''].join('\n'))
    await ui.unmount()
  })

  test(`/clear starts the next session folded, in Сессия, with no title or field (${surface})`, async ($, on) => {
    const { disk } = world(on)
    disk.transcripts.set(TRANSCRIPT, titled('Починка корзины'))
    on('session.end', (_, e) => ({ sessionId: e.sessionId }))
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    await ui.press({ key: 'mode:project' })
    await ui.press({ key: 'head:add' })
    await enter(ui, 'Старая сессия')
    await ui.press({ key: 'head:add' })
    await typeIn(ui, 'Черновик старой')

    await $.session.end({ reason: 'clear', sessionId: SESSION, resume: { id: SESSION } })
    disk.sessionId = 'sess-2'
    expect(await label(ui)).toBe('Заметки. В проекте: 1')
    await ui.press({ key: 'toggle' })
    expect(await theField(ui)).toBeUndefined()
    expect((await ui.find({ key: 'mode:session' }))?.props).toMatchObject({
      label: 'Сессия',
      dimColor: false,
    })
    await ui.press({ key: 'head:add' })
    await enter(ui, 'Новая сессия')
    expect(disk.text()).toBe(
      [
        project(),
        '',
        header(STAMP, 'sess-2'),
        '- [ ] Новая сессия',
        '',
        header('Починка корзины'),
        '- [ ] Старая сессия',
        '',
      ].join('\n'),
    )
    await ui.unmount()
  })

  test(`an edit's typing writes no state and ✓ saves the typed text (${surface})`, async ($, on) => {
    const { disk, clock } = world(
      on,
      [project(), '', header('Починка'), '- [ ] Первая', '- [ ] Вторая', ''].join('\n'),
    )
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })

    await ui.press({ key: await keyOf(ui, 'edit:', 0) })
    const key = await fieldKey(ui)
    const writes = disk.stateWrites.length
    const reads = disk.stateReads
    await typeIn(ui, 'П')
    await typeIn(ui, 'Перв')
    await typeIn(ui, 'Первая\nправка')
    expect(disk.stateWrites).toHaveLength(writes)
    expect(disk.stateReads).toBe(reads)

    await ui.press({ key: await keyOf(ui, 'done:') })
    await clock.advance(5000)
    expect(disk.text()).toBe([project(), '', header('Починка'), '- [ ] Первая', ''].join('\n'))
    expect(await fieldKey(ui)).toBe(key)
    expect(await fieldValue(ui)).toBe('Первая')

    await ui.press({ key: 'field:save' })
    expect(disk.text()).toBe([project(), '', header('Починка'), '- [ ] Первая', '  правка', ''].join('\n'))
    expect(await theField(ui)).toBeUndefined()
    await ui.unmount()
  })

  test(`a failed save keeps the field and its text (${surface})`, async ($, on) => {
    const { disk } = world(on)
    const ui = await start($, surface)
    await ui.press({ key: 'toggle' })
    await ui.press({ key: 'head:add' })
    const key = await fieldKey(ui)
    disk.isWriteDenied = true
    await enter(ui, 'Не сохранится\nпока')
    expect(disk.text()).toBeUndefined()
    expect(disk.toasts).toHaveLength(1)
    expect(disk.toasts[0]).toStartWith('Не удалось обновить заметки')
    expect(await fieldKey(ui)).toBe(key)
    await ui.redraw()
    expect(await fieldKey(ui)).toBe(key)

    disk.isWriteDenied = false
    await ui.press({ key: 'field:save' })
    expect(disk.text()).toBe([project(), '', header(STAMP), '- [ ] Не сохранится', '  пока', ''].join('\n'))
    expect(await theField(ui)).toBeUndefined()
    await ui.unmount()
  })

  test(`a long list is drawn whole, with no buffers and no height (${surface})`, async ($, on) => {
    world(on, LONG)
    const ui = await start($, surface, { offset: 0, bodyRows: 12 })
    await ui.press({ key: 'toggle' })
    const panel = await ui.find({ type: 'Box' })
    expect(panel?.props).toMatchObject({ flexDirection: 'column', width: '100%' })
    expect(panel?.props.gap).toBeUndefined()
    expect(panel?.props.height).toBeUndefined()
    expect(panel?.children[0]).toMatchObject({ props: { justifyContent: 'space-between' } })
    expect(await ui.find({ key: 'buffer:top' })).toBeUndefined()
    expect(await ui.find({ key: 'buffer:bottom' })).toBeUndefined()
    expect(await ui.find({ key: 'body' })).toBeUndefined()
    const all = ['Н1', 'а', 'б', 'Н2', 'Н3', 'Н4', 'Н5', 'Н6', 'Н7', 'Н8']
    expect(await texts(ui)).toEqual(all)

    await ui.redraw({ ...BAND.props, scroll: { offset: 5, bodyRows: 12 } })
    expect((await ui.find({ type: 'Box' }))?.props.height).toBeUndefined()
    expect(await texts(ui)).toEqual(all)
    await ui.unmount()
  })

  test(`a person's scroll over the band passes as it came (${surface})`, async ($, on) => {
    world(on, LONG)
    const settled = settles(on)
    const ui = await start($, surface, { offset: 0, bodyRows: 12 })
    await ui.press({ key: 'toggle' })
    expect(await scroll($, { offset: 3, by: 3 })).toEqual({})
    expect(await scroll($, { offset: 0, by: -3 })).toEqual({})
    expect(settled).toEqual([3, 0])
    expect(await texts(ui)).toEqual(['Н1', 'а', 'б', 'Н2', 'Н3', 'Н4', 'Н5', 'Н6', 'Н7', 'Н8'])
    await ui.unmount()
  })
}

test(`Desktop's press area is a bare blank Button with no hover background, cut short of +`, async ($, on) => {
  world(on, MIXED)
  const ui = await start($, 'desktop')
  const area = (clip: Drawn | undefined): unknown => {
    expect(clip?.props).toEqual({ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, overflow: 'hidden' })
    const reach = clip?.children?.[0] as Drawn | undefined
    expect(reach?.props).toEqual({
      position: 'absolute',
      top: 0,
      bottom: 0,
      left: 0,
      right: -8,
      alignItems: 'center',
    })
    const press = reach?.children?.[0] as Drawn | undefined
    expect(press).toMatchObject({ type: 'Button', props: { plain: true, label: WIDE } })
    expect(press?.props).not.toHaveProperty('dimColor')
    // ui.find leaves hover out; the drawn tree keeps it.
    expect((press as { hover?: unknown } | undefined)?.hover).toEqual({
      scope: 'notes-press-area',
      backgroundColor: '#0000',
    })

    return press?.props.key
  }

  const folded = (await ui.find({ type: 'Box' }))?.children[0] as Drawn | undefined
  expect(folded?.props).toEqual({ flexGrow: 1, flexShrink: 1 })
  expect((folded?.children?.[0] as Drawn | undefined)?.type).toBe('Text')
  expect(area(folded?.children?.[1] as Drawn | undefined)).toBe('fold:area')

  await ui.press({ key: 'toggle' })
  const head = (await ui.find({ type: 'Box' }))?.children[0] as Drawn | undefined
  const middle = head?.children?.[1] as Drawn | undefined
  expect(middle?.props).toEqual({ flexGrow: 1 })
  expect(area(middle?.children?.[0] as Drawn | undefined)).toBe('head:area')
  await ui.unmount()
})
