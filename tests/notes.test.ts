import { expect, test } from 'claude-code/testing'

import {
  addNote,
  editNote,
  linkRuns,
  normalizeNote,
  projectSessions,
  removeNote,
  renameSession,
  shiftRef,
  titleOf,
  transcriptDir,
} from '../hooks/notes'

const ROOT = '/work/shop'
const lines = (...all: string[]): string => `${all.join('\n')}\n`

test('a new session goes first in its project, a new project first in the file', () => {
  const file = lines(
    '## blog — /work/blog',
    '',
    '### Пост — s9',
    '- [ ] Дописать',
    '',
    '## shop — /work/shop',
    '',
    '### Вчера — s0',
    '- [ ] Старая',
  )
  const note = { root: ROOT, sessionId: 's1', title: null, stamp: 'Сессия от 2026-11-24 10:00' }
  expect(addNote(file, { ...note, text: 'Новая' })).toBe(
    lines(
      '## blog — /work/blog',
      '',
      '### Пост — s9',
      '- [ ] Дописать',
      '',
      '## shop — /work/shop',
      '',
      '### Сессия от 2026-11-24 10:00 — s1',
      '- [ ] Новая',
      '',
      '### Вчера — s0',
      '- [ ] Старая',
    ),
  )
  expect(addNote(file, { ...note, root: '/work/cafe', text: 'Меню' })).toBe(
    lines(
      '## cafe — /work/cafe',
      '',
      '### Сессия от 2026-11-24 10:00 — s1',
      '- [ ] Меню',
      '',
      '## blog — /work/blog',
      '',
      '### Пост — s9',
      '- [ ] Дописать',
      '',
      '## shop — /work/shop',
      '',
      '### Вчера — s0',
      '- [ ] Старая',
    ),
  )
})

test('a known title renames the session header when a note is added', () => {
  const file = lines('## shop — /work/shop', '', '### Сессия от 2026-11-24 10:00 — s1', '- [ ] Одна')
  expect(
    addNote(file, { root: ROOT, sessionId: 's1', title: 'Корзина', stamp: 'x', text: 'Две' }),
  ).toBe(lines('## shop — /work/shop', '', '### Корзина — s1', '- [ ] Две', '- [ ] Одна'))
})

test('identical notes are told apart by their place', () => {
  const file = lines('## shop — /work/shop', '', '### Корзина — s1', '- [ ] Да', '- [ ] Нет', '- [ ] Да')
  const second = { root: ROOT, sessionId: 's1', text: 'Да', nth: 1 }
  expect(removeNote(file, second)).toBe(
    lines('## shop — /work/shop', '', '### Корзина — s1', '- [ ] Да', '- [ ] Нет'),
  )
  expect(removeNote(file, { ...second, nth: 2 })).toBeNull()
  expect(editNote(file, { ...second, nth: 0 }, 'Нет')).toEqual({
    file: lines('## shop — /work/shop', '', '### Корзина — s1', '- [ ] Нет', '- [ ] Нет', '- [ ] Да'),
    nth: 0,
  })
  expect(shiftRef(second, { kind: 'remove', ...second, nth: 0 }).nth).toBe(0)
  expect(shiftRef(second, { kind: 'add', ...second, nth: 0 }).nth).toBe(2)
  expect(shiftRef(second, { kind: 'add', ...second, text: 'Нет', nth: 0 }).nth).toBe(1)
})

test('only open notes of known sessions are listed', () => {
  const file = lines(
    '## shop — /work/shop',
    'заметка руками',
    '',
    '### Корзина — s1',
    '- [ ] Открытая',
    '- [x] Закрытая',
    'текст',
    '### Без id',
    '- [ ] Ничья',
  )
  expect(projectSessions(file, ROOT)).toEqual([
    { id: 's1', title: 'Корзина', notes: ['Открытая'] },
  ])
  expect(projectSessions(file, '/work')).toEqual([])
})

const MULTI = 'Купить:\n  - молоко\n\nи позвонить'

test('a multi-line note is written indented, a blank line inside it left empty', () => {
  const note = { root: ROOT, sessionId: 's1', title: 'Корзина', stamp: 'x', text: MULTI }
  const written = lines(
    '## shop — /work/shop',
    '',
    '### Корзина — s1',
    '- [ ] Купить:',
    '    - молоко',
    '',
    '  и позвонить',
  )
  expect(addNote('', note)).toBe(written)
  expect(addNote(written, { ...note, text: 'Вторая\nстрока' })).toBe(
    lines(
      '## shop — /work/shop',
      '',
      '### Корзина — s1',
      '- [ ] Вторая',
      '  строка',
      '- [ ] Купить:',
      '    - молоко',
      '',
      '  и позвонить',
    ),
  )
  expect(projectSessions(written, ROOT)).toEqual([{ id: 's1', title: 'Корзина', notes: [MULTI] }])
})

test('a blank line belongs to a note only when the note goes on after it', () => {
  const file = lines(
    '## shop — /work/shop',
    '',
    '### Корзина — s1',
    '- [ ] Первая',
    '  вторая строка',
    '',
    '',
    '  после двух пустых',
    '',
    'текст руками',
    '  не продолжение: перед ним не заметка',
    '- [ ] Одна строка',
    '',
    '### Вчера — s0',
    '  чужой отступ',
    '- [ ] Старая',
    '  хвост',
    '',
    '## blog — /work/blog',
    '',
    '### Пост — s9',
    '- [ ] Дописать',
  )
  expect(projectSessions(file, ROOT)).toEqual([
    {
      id: 's1',
      title: 'Корзина',
      notes: ['Первая\nвторая строка\n\n\nпосле двух пустых', 'Одна строка'],
    },
    { id: 's0', title: 'Вчера', notes: ['Старая\nхвост'] },
  ])
})

test('removing a multi-line note takes all its lines and leaves the gap after it', () => {
  const file = lines(
    '## shop — /work/shop',
    '',
    '### Корзина — s1',
    '- [ ] Купить:',
    '    - молоко',
    '',
    '  и позвонить',
    '- [ ] Остаётся',
    '',
    '### Вчера — s0',
    '- [ ] Старая',
    '  хвост',
  )
  const ref = { root: ROOT, sessionId: 's1', text: MULTI, nth: 0 }
  expect(removeNote(file, ref)).toBe(
    lines(
      '## shop — /work/shop',
      '',
      '### Корзина — s1',
      '- [ ] Остаётся',
      '',
      '### Вчера — s0',
      '- [ ] Старая',
      '  хвост',
    ),
  )
  expect(removeNote(file, { ...ref, text: 'Купить:' })).toBeNull()
  expect(removeNote(file, { root: ROOT, sessionId: 's0', text: 'Старая\nхвост', nth: 0 })).toBe(
    lines(
      '## shop — /work/shop',
      '',
      '### Корзина — s1',
      '- [ ] Купить:',
      '    - молоко',
      '',
      '  и позвонить',
      '- [ ] Остаётся',
    ),
  )
})

test('editing replaces the whole block, in either direction', () => {
  const file = lines(
    '## shop — /work/shop',
    '',
    '### Корзина — s1',
    '- [ ] Одна',
    '- [ ] Купить:',
    '    - молоко',
    '',
    '  и позвонить',
    '- [ ] Последняя',
  )
  const multi = { root: ROOT, sessionId: 's1', text: MULTI, nth: 0 }
  expect(editNote(file, multi, 'Одна')).toEqual({
    file: lines(
      '## shop — /work/shop',
      '',
      '### Корзина — s1',
      '- [ ] Одна',
      '- [ ] Одна',
      '- [ ] Последняя',
    ),
    nth: 1,
  })
  expect(editNote(file, { ...multi, text: 'Последняя' }, 'Последняя\n\n  - пункт')).toEqual({
    file: lines(
      '## shop — /work/shop',
      '',
      '### Корзина — s1',
      '- [ ] Одна',
      '- [ ] Купить:',
      '    - молоко',
      '',
      '  и позвонить',
      '- [ ] Последняя',
      '',
      '    - пункт',
    ),
    nth: 0,
  })
})

test('renaming a session leaves its multi-line notes as they are', () => {
  const file = lines('## shop — /work/shop', '', '### Сессия от 2026-11-24 10:00 — s1', '- [ ] Купить:', '    - молоко', '', '  и позвонить')
  expect(renameSession(file, ROOT, 's1', 'Корзина')).toBe(
    lines('## shop — /work/shop', '', '### Корзина — s1', '- [ ] Купить:', '    - молоко', '', '  и позвонить'),
  )
  const renamed = renameSession(file, ROOT, 's1', 'Корзина')
  expect(renameSession(renamed, ROOT, 's1', 'Корзина')).toBe(renamed)
  expect(renameSession(file, ROOT, 's2', 'Корзина')).toBe(file)
})

test('a typed note keeps its breaks and loses only the whitespace around them', () => {
  expect(normalizeNote('\r\n  \n  Купить:  \r\n    - молоко\t\r\r и позвонить \n \n')).toBe(
    'Купить:\n    - молоко\n\n и позвонить',
  )
  expect(normalizeNote(' \n\t\r\n')).toBe('')
})

test('the transcript folder is the root with every other character a dash', () => {
  expect(transcriptDir('/Users/me/Documents/notes')).toBe(
    '-Users-me-Documents-notes',
  )
  expect(transcriptDir('/work/my shop_1.2')).toBe('-work-my-shop-1-2')
})

test("the title is this session's last custom title", () => {
  const row = (customTitle: unknown, sessionId = 's1', type = 'custom-title') =>
    JSON.stringify({ type, customTitle, sessionId })
  const found = [
    row('Первое'),
    row('Корзина\nи склад'),
    row('Чужое', 's2'),
    'не JSON "type":"custom-title"',
    row('Не заголовок', 's1', 'user'),
    row(''),
    row(7),
    '',
  ].join('\n')
  expect(titleOf(found, 's1')).toBe('Корзина и склад')
  expect(titleOf(found, 's2')).toBe('Чужое')
  expect(titleOf(found, 's3')).toBeNull()
  expect(titleOf('', 's1')).toBeNull()
  expect(titleOf(row('   '), 's1')).toBeNull()
})

test('an address runs from its scheme to the next whitespace', () => {
  expect(linkRuns('Статья https://example.com/a?b=1#c — прочитать')).toEqual([
    'Статья ',
    { href: 'https://example.com/a?b=1#c' },
    ' — прочитать',
  ])
  expect(linkRuns('https://example.com')).toEqual([{ href: 'https://example.com' }])
})

test('http://localhost is a link, any other http or file address stays text', () => {
  expect(linkRuns('http://localhost:3000/x и http://localhost.')).toEqual([
    { href: 'http://localhost:3000/x' },
    ' и ',
    { href: 'http://localhost' },
    '.',
  ])
  expect(linkRuns('http://a.b и file:///Users/me/x.txt')).toEqual(['http://a.b и file:///Users/me/x.txt'])
  expect(linkRuns('http://localhost.example.com http://localhostx')).toEqual([
    'http://localhost.example.com http://localhostx',
  ])
})

test('punctuation after an address stays text', () => {
  expect(linkRuns('См. https://a.b/x.')).toEqual(['См. ', { href: 'https://a.b/x' }, '.'])
  expect(linkRuns('https://a.b, https://c.d;')).toEqual([
    { href: 'https://a.b' },
    ', ',
    { href: 'https://c.d' },
    ';',
  ])
  expect(linkRuns('«https://a.b/?q=1»!')).toEqual(['«', { href: 'https://a.b/?q=1' }, '»!'])
  expect(linkRuns('"https://a.b" [https://c.d] {https://e.f}')).toEqual([
    '"',
    { href: 'https://a.b' },
    '" [',
    { href: 'https://c.d' },
    '] {',
    { href: 'https://e.f' },
    '}',
  ])
})

test('a ) stays in the address only while it closes a ( of the address', () => {
  expect(linkRuns('https://en.wikipedia.org/wiki/Foo_(bar)')).toEqual([
    { href: 'https://en.wikipedia.org/wiki/Foo_(bar)' },
  ])
  expect(linkRuns('(см. https://en.wikipedia.org/wiki/Foo_(bar)).')).toEqual([
    '(см. ',
    { href: 'https://en.wikipedia.org/wiki/Foo_(bar)' },
    ').',
  ])
  expect(linkRuns('(https://a.b).')).toEqual(['(', { href: 'https://a.b' }, ').'])
})

test('a scheme with nothing after it is not a link', () => {
  expect(linkRuns('https:// и https://.')).toEqual(['https:// и https://.'])
})

test('a line with no address is one run, and markdown stays as typed', () => {
  expect(linkRuns('Позвонить')).toEqual(['Позвонить'])
  expect(linkRuns('')).toEqual([])
  expect(linkRuns('_foo_ *bar* [x](https://a.b)')).toEqual([
    '_foo_ *bar* [x](',
    { href: 'https://a.b' },
    ')',
  ])
})
