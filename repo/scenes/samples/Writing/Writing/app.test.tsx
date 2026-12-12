import { get, onEvent, rowsOf, forgetAll } from './app'
import { newDoc, typed, undoStep, append, windowFor, setWindow, textOf, sumsOf } from './doc'
import { kindOf, runsOf, wordsIn } from './markdown'
import { folderOf, nameProblem, fileName, freshPath, titleOf } from './files'

// ------------------------------------------------------------------ helpers

function texts(node: any, into: string[] = []): string[] {
  if (node === null || node === undefined || node === false || node === true) return into
  if (typeof node === 'string' || typeof node === 'number') into.push(String(node))
  else if (Array.isArray(node)) node.forEach((child) => texts(child, into))
  else if (node.props) texts(node.props.children, into)
  return into
}
function find(node: any, test: (n: any) => boolean): any {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, test)
      if (hit) return hit
    }
    return null
  }
  if (test(node)) return node
  return node.props ? find(node.props.children, test) : null
}
// The tree with every component run, so its texts and handlers show.
function expand(node: any): any {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === 'function') return expand(node.type(node.props))
  if (!node.props) return node
  return { ...node, props: { ...node.props, children: expand(node.props.children) } }
}

let now = Date.UTC(2026, 10, 30, 9, 0, 0)
const realNow = Date.now
function at<T>(when: number, run: () => T): T {
  now = when
  Date.now = () => now
  try {
    return run()
  } finally {
    Date.now = realNow
  }
}
const render = (app: any) => at(now, () => expand(get(app, makeContext())))
const screen = (app: any) => texts(render(app)).join(' ')
const field = (tree: any) => find(tree, (n) => n.type === 'textarea')
function tap(app: any, label: string) {
  const tree = render(app)
  const hit = find(tree, (n) => n.props && n.props.onClick && texts(n.props.children).join('').trim() === label)
  if (!hit) throw new Error(`no ${label} in ${texts(tree).join(' | ')}`)
  at(now, () => hit.props.onClick({}))
}
// What the field would say after an edit: the window's text with `edit` done.
function type(app: any, edit: (text: string) => string) {
  const area = field(render(app))
  const value = edit(area.props.value)
  at(now, () => area.props.onChange({ value, target: { value } }))
}
const event = (app: any, name: string, payload: any = {}) => at(now, () => onEvent(app, { event: name, payload }))

// A folder of files the asset calls read and write.
function disk(files: Record<string, string>, internal: Record<string, string> = {}) {
  const of = (o: any) => (o && o.storage === 'internal' ? internal : files)
  mock.listAssets((dir: string, o: any) => {
    const prefix = dir ? dir + '/' : ''
    return Object.keys(of(o)).filter((p) => p.startsWith(prefix))
  })
  mock.readAsset((path: string, o: any) => (of(o)[path] === undefined ? null : of(o)[path]))
  mock.assetSize((path: string, o: any) => (of(o)[path] === undefined ? -1 : of(o)[path].length))
  mock.assetExists((path: string, o: any) => of(o)[path] !== undefined)
  mock.writeAsset((path: string, data: string) => {
    files[path] = data
    return true
  })
  mock.deleteAsset((path: string, o: any) => {
    const had = of(o)[path] !== undefined
    delete of(o)[path]
    return had
  })
  return files
}
const opened = (path: string, storage = 'assets') => ({ spot: { open: { storage, path }, view: 'page' } })

beforeEach(() => {
  forgetAll()
  now = Date.UTC(2026, 10, 30, 9, 0, 0)
})

// ------------------------------------------------------------------ Markdown

describe('Markdown on the page', () => {
  it('knows headings, quotes, list items and rules, and leaves the rest a paragraph', () => {
    expect(kindOf('# Title')).toEqual({ kind: 'h1', mark: 2 })
    expect(kindOf('## Part')).toEqual({ kind: 'h2', mark: 3 })
    expect(kindOf('#### Deeper')).toEqual({ kind: 'h3', mark: 5 })
    expect(kindOf('#hashtag').kind).toBe('p')
    expect(kindOf('> A quote')).toEqual({ kind: 'quote', mark: 2 })
    expect(kindOf('- milk')).toEqual({ kind: 'item', mark: 2 })
    expect(kindOf('12. twelfth')).toEqual({ kind: 'item', mark: 4 })
    expect(kindOf('---').kind).toBe('rule')
    expect(kindOf('* * *').kind).toBe('rule')
    expect(kindOf('-- not a rule').kind).toBe('p')
  })

  it('reads emphasis off a line and keeps every character', () => {
    const line = 'A **bold** word, an *italic* one, `code` and a snake_case_name.'
    const runs = runsOf(line, true)
    expect(runs.map((r) => r.t).join('')).toBe(line)
    expect(runs.filter((r) => r.k === 'b').map((r) => r.t)).toEqual(['bold'])
    expect(runs.filter((r) => r.k === 'i').map((r) => r.t)).toEqual(['italic'])
    expect(runs.filter((r) => r.k === 'c').map((r) => r.t)).toEqual(['code'])
    expect(runs.filter((r) => r.k === 'm').map((r) => r.t)).toEqual(['**', '**', '*', '*', '`', '`'])
    // A lone mark, or one a space follows, is text; so is a plain text file.
    expect(runsOf('2 * 3 = 6, and *nothing', true).every((r) => r.k === 'p')).toBe(true)
    expect(runsOf('# Not a heading here', false)).toEqual([{ t: '# Not a heading here', k: 'p' }])
  })

  it('counts words, not marks', () => {
    expect(wordsIn('# The harbor')).toBe(2)
    expect(wordsIn('- Buy stamps')).toBe(2)
    expect(wordsIn('It was 7 o’clock, more or less.')).toBe(7)
    expect(wordsIn('---')).toBe(0)
    expect(wordsIn('')).toBe(0)
  })
})

// --------------------------------------------------------------------- names

describe('names and folders', () => {
  it('keeps the folder inside the assets folder', () => {
    expect(folderOf('')).toBe('Writing')
    expect(folderOf('/Notes/2026/')).toBe('Notes/2026')
    expect(folderOf('../Notes')).toBe('Notes')
    expect(folderOf('.hidden/Drafts')).toBe('Drafts')
  })

  it('says what is wrong with a name, and gives it a kind', () => {
    expect(nameProblem('')).toBe('Give it a name.')
    expect(nameProblem('a/b')).toContain('cannot have')
    expect(nameProblem('.secret')).toContain('dot')
    expect(nameProblem('Letters to June')).toBe('')
    expect(fileName('Letters to June')).toBe('Letters to June.md')
    expect(fileName('list.txt')).toBe('list.txt')
    expect(titleOf('Writing/Notes.md')).toBe('Notes')
    expect(titleOf('Writing/list.txt')).toBe('list.txt')
  })

  it('names a new file after the ones there', () => {
    disk({ 'Writing/Untitled.md': 'x' })
    expect(freshPath('Writing', ['Writing/Untitled.md'])).toBe('Writing/Untitled 2.md')
    expect(freshPath('Writing', [])).toBe('Writing/Untitled 2.md')
    expect(freshPath('Drafts', [])).toBe('Drafts/Untitled.md')
  })
})

// --------------------------------------------------------------------- text

describe('the text in the field', () => {
  const lines = ['# Title', '', 'First paragraph here.', '', 'Second one.']

  it('takes an edit back into its lines, and knows where the caret went', () => {
    const doc = newDoc('k', lines.join('\n'), true)
    setWindow(doc, 0, 5)
    typed(doc, lines.join('\n').replace('here.', 'here, and more.'), 1000)
    expect(doc.lines[2]).toBe('First paragraph here, and more.')
    expect(doc.lines.length).toBe(5)
    expect(doc.caret).toEqual({ line: 2, col: 'First paragraph here, and more'.length })
    expect(doc.total).toBe(8)
    expect(doc.dirty).toBe(true)
  })

  it('undoes a run of keys in one step, and redoes it', () => {
    const doc = newDoc('k', lines.join('\n'), true)
    setWindow(doc, 0, 5)
    let text = lines.join('\n')
    // Five keys at the end of the last line, a fifth of a second apart.
    for (const [i, ch] of [...' Yes.'].entries()) {
      text += ch
      typed(doc, text, 1000 + i * 200)
    }
    expect(doc.lines[4]).toBe('Second one. Yes.')
    typed(doc, text + '\nNew line', 5000)
    expect(doc.lines.length).toBe(6)
    expect(undoStep(doc, true, 6000)).toBe(true)
    expect(doc.lines.length).toBe(5)
    expect(undoStep(doc, true, 6000)).toBe(true)
    expect(doc.lines[4]).toBe('Second one.')
    expect(undoStep(doc, false, 6000)).toBe(true)
    expect(doc.lines[4]).toBe('Second one. Yes.')
    expect(doc.caret).toEqual({ line: 4, col: 16 })
  })

  it('types at the end when the field has no keyboard', () => {
    const doc = newDoc('k', 'One', true)
    append(doc, ' two', 1)
    append(doc, '\n', 2)
    append(doc, 'x', 3)
    append(doc, '\b', 4)
    append(doc, '\b', 5)
    expect(textOf(doc)).toBe('One two')
    expect(doc.total).toBe(2)
  })

  it('holds a few screens of a long text, moving at one end at a time', () => {
    const long = Array.from({ length: 400 }, (_, i) => `Paragraph ${i} goes on for a little while.`).join('\n')
    const doc = newDoc('k', long, true)
    const type = { body: { cls: 'text-[19px] leading-[30px]', size: 19, lead: 30 }, quote: null, h1: null, h2: null, h3: null, width: 600, key: 'x' } as any
    type.quote = type.h1 = type.h2 = type.h3 = type.body
    const [a, b] = windowFor(doc, 0, 450, type)
    expect(a).toBe(0)
    expect(b).toBeLessThan(60)
    setWindow(doc, a, b)
    // Scrolled on a little: it grows at the bottom only.
    const [a2, b2] = windowFor(doc, 600, 450, type)
    expect(a2).toBe(0)
    expect(b2).toBeGreaterThan(b)
    setWindow(doc, a2, b2)
    // A jump far down: set anew around it.
    const far = sumsOf(doc, type)[300]
    const [a3, b3] = windowFor(doc, far, 450, type)
    expect(a3).toBeGreaterThan(250)
    expect(b3 - a3).toBeLessThan(80)
  })
})

// --------------------------------------------------------------------- page

describe('the page', () => {
  it('opens the file it was on, with its words in the line under it', () => {
    disk({ 'Writing/Notes.md': '# Notes\n\nThe ferry left at seven.' })
    const app = makeApp({ state: opened('Writing/Notes.md') })
    const tree = render(app)
    expect(field(tree).props.value).toBe('# Notes\n\nThe ferry left at seven.')
    const words = screen(app)
    expect(words).toContain('Notes')
    expect(words).toContain('6 words')
    expect(words).toContain('Saved')
  })

  it('writes the file once the typing pauses, and not before', () => {
    const files = disk({ 'Writing/Notes.md': 'One.' })
    const app = makeApp({ state: opened('Writing/Notes.md') })
    render(app)
    type(app, (t) => t + ' Two.')
    render(app)
    expect(files['Writing/Notes.md']).toBe('One.')
    expect(app.nextSleep).toBeGreaterThan(0)
    expect(screen(app)).toContain('Edited')
    now += 3000
    render(app)
    expect(files['Writing/Notes.md']).toBe('One. Two.')
    expect(screen(app)).toContain('Saved')
  })

  it('writes at once when the frame leaves the scene', () => {
    const files = disk({ 'Writing/Notes.md': 'One.' })
    const app = makeApp({ state: opened('Writing/Notes.md') })
    render(app)
    type(app, (t) => t + ' Gone.')
    event(app, 'close')
    expect(files['Writing/Notes.md']).toBe('One. Gone.')
  })

  it('makes no file for a page nothing was written on, and an Untitled one once something is', () => {
    const files = disk({})
    const app = makeApp({ state: {} })
    expect(field(render(app)).props.placeholder).toBe('Start writing')
    event(app, 'close')
    expect(Object.keys(files)).toEqual([])
    type(app, () => 'A first line')
    event(app, 'close')
    expect(files['Writing/Untitled.md']).toBe('A first line')
    expect(app.state.spot.open).toEqual({ storage: 'assets', path: 'Writing/Untitled.md' })
  })

  it('never writes over a file it could not read: a new page instead, and why', () => {
    const files = disk({})
    const app = makeApp({ state: opened('Writing/Gone.md') })
    expect(screen(app)).toContain('Gone.md is not there any more.')
    expect(app.state.spot.open).toBe(null)
    type(app, () => 'Something')
    event(app, 'close')
    expect(files['Writing/Gone.md']).toBeUndefined()
    expect(files['Writing/Untitled.md']).toBe('Something')
  })

  it('starts a new page with Ctrl+N, the one before saved', () => {
    const files = disk({})
    const app = makeApp({ state: {} })
    type(app, () => 'First page')
    event(app, 'keyDown', { key: 'n', code: 'KeyN', ctrl: true })
    expect(files['Writing/Untitled.md']).toBe('First page')
    expect(field(render(app)).props.value).toBe('')
    type(app, () => 'Second page')
    event(app, 'close')
    expect(files['Writing/Untitled 2.md']).toBe('Second page')
  })

  it('writes a file of the internal storage as a copy in its folder', () => {
    const files = disk({}, { 'Notes/todo.txt': 'milk' })
    const app = makeApp({ state: opened('Notes/todo.txt', 'internal') })
    render(app)
    expect(screen(app)).toContain('Read only')
    type(app, (t) => t + ', bread')
    event(app, 'close')
    expect(files['Writing/todo.txt']).toBe('milk, bread')
    expect(app.state.spot.open).toEqual({ storage: 'assets', path: 'Writing/todo.txt' })
  })

  it('opens a file the Files app hands over, once', () => {
    disk({ 'Books/notes.md': 'Chapter one, notes.' })
    const app = makeApp({ state: { file: 'assets:Books/notes.md' } })
    expect(field(render(app)).props.value).toBe('Chapter one, notes.')
    expect(app.state.file).toBe('')
    expect(app.state.spot.open).toEqual({ storage: 'assets', path: 'Books/notes.md' })
  })

  it('puts back what was typed when the frame let the app go before it was saved', () => {
    const files = disk({ 'Writing/Notes.md': 'One.\n\nTwo.' })
    const app = makeApp({ state: opened('Writing/Notes.md') })
    render(app)
    type(app, (t) => t.replace('Two.', 'Two, and three.'))
    // The interpreter goes (an ESP32 short of memory): only what was remembered stays.
    forgetAll()
    expect(field(render(app)).props.value).toBe('One.\n\nTwo, and three.')
    now += 60 * 1000
    render(app)
    expect(files['Writing/Notes.md']).toBe('One.\n\nTwo, and three.')
  })

  it('types at the end for a keyboard before the field has it', () => {
    const files = disk({ 'Writing/Notes.md': 'One.' })
    const app = makeApp({ state: opened('Writing/Notes.md') })
    render(app)
    for (const ch of [' ', 'T', 'w', 'o']) event(app, 'textInput', { text: ch })
    expect(field(render(app)).props.value).toBe('One. Two')
    expect(screen(app)).toContain('Tab, or a tap, puts the caret in the text.')
    event(app, 'close')
    expect(files['Writing/Notes.md']).toBe('One. Two')
  })

  it('undoes with Ctrl+Z, saves with Ctrl+S, and opens the files with Ctrl+O', () => {
    const files = disk({ 'Writing/Notes.md': 'One.' })
    const app = makeApp({ state: opened('Writing/Notes.md') })
    render(app)
    type(app, (t) => t + ' Two.')
    expect(event(app, 'keyDown', { key: 's', code: 'KeyS', ctrl: true })).toBe(true)
    expect(files['Writing/Notes.md']).toBe('One. Two.')
    event(app, 'keyDown', { key: 'z', code: 'KeyZ', ctrl: true })
    expect(field(render(app)).props.value).toBe('One.')
    expect(files['Writing/Notes.md']).toBe('One.')
    event(app, 'keyDown', { key: 'o', code: 'KeyO', meta: true })
    expect(app.state.spot.view).toBe('files')
  })

  it('goes back from what is open: the options, the list, focus mode', () => {
    disk({ 'Writing/Notes.md': 'One.' })
    const app = makeApp({ state: { ...opened('Writing/Notes.md'), focusMode: true } })
    expect(screen(app)).not.toContain('words')
    expect(event(app, 'back')).toBe(true)
    expect(app.state.focusMode).toBe(false)
    expect(screen(app)).toContain('1 word')
    tap(app, 'Aa')
    expect(screen(app)).toContain('Typewriter')
    expect(event(app, 'back')).toBe(true)
    expect(screen(app)).not.toContain('Typewriter')
    tap(app, 'Notes')
    expect(app.state.spot.view).toBe('files')
    expect(event(app, 'back')).toBe(true)
    expect(app.state.spot.view).toBe('page')
    expect(event(app, 'back')).toBe(false)
  })

  it('sets its options as the scene settings', () => {
    disk({ 'Writing/Notes.md': 'One.' })
    const app = makeApp({ state: opened('Writing/Notes.md') })
    tap(app, 'Aa')
    tap(app, 'Large')
    tap(app, 'On')
    expect(app.state.textSize).toBe('large')
    expect(app.state.typewriter).toBe(true)
    tap(app, 'Dark')
    expect(app.state.look).toBe('night')
    expect(find(render(app), (n) => n.type === 'textarea').props.className).toContain('text-[23px]')
  })
})

// --------------------------------------------------------------------- files

describe('the list of files', () => {
  it('puts the files opened lately first, newest first, then the rest by name', () => {
    const spot = {
      recent: [
        { storage: 'assets', path: 'Writing/b.md', at: now - 120 * 1000, edited: true },
        { storage: 'assets', path: 'Writing/gone.md', at: now - 1000, edited: true },
        { storage: 'assets', path: 'Books/notes.md', at: now - 2 * 86400 * 1000, edited: false },
      ],
    }
    const rows = at(now, () => rowsOf(spot, 'Writing', ['Writing/a.md', 'Writing/b.md', 'Writing/c.txt']))
    expect(rows.map((r) => r.ref.path)).toEqual(['Writing/b.md', 'Books/notes.md', 'Writing/a.md', 'Writing/c.txt'])
    expect(rows[0].meta).toBe('Edited 2 min ago')
    expect(rows[1].meta).toContain('· Books')
  })

  it('renames and deletes a file from its menu, and starts a new one', () => {
    const files = disk({ 'Writing/Notes.md': 'One.', 'Writing/Old.md': 'Old.' })
    const app = makeApp({ state: { ...opened('Writing/Notes.md'), spot: { ...opened('Writing/Notes.md').spot, view: 'files' } } })
    const more = (name: string) => {
      const tree = render(app)
      const row = find(tree, (n) => n.props && Array.isArray(n.props.children) && texts(n.props.children).join(' ').startsWith(name) && n.props.look)
      const button = row.props.children[1]
      at(now, () => button.props.onClick({}))
    }
    more('Old')
    tap(app, 'Rename')
    const input = find(render(app), (n) => n.type === 'input')
    at(now, () => input.props.onChange({ value: 'Older', target: { value: 'Older' } }))
    tap(app, 'Rename')
    expect(files['Writing/Older.md']).toBe('Old.')
    expect(files['Writing/Old.md']).toBeUndefined()
    more('Older')
    tap(app, 'Delete')
    expect(screen(app)).toContain('Delete “Older”?')
    tap(app, 'Delete')
    expect(files['Writing/Older.md']).toBeUndefined()
    tap(app, 'New')
    expect(app.state.spot.view).toBe('page')
    expect(app.state.spot.open).toBe(null)
    expect(screen(app)).toContain('Untitled')
  })
})
