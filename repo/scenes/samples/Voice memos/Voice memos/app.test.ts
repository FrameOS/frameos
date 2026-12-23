import { HOLD_MS, get, limitText, missingLine, onEvent, saveTake, settingsOf } from './app'
import { byDay, cleanName, dayLabel, lengthText, listFolder, memosFrom, timeOfFile, titleOf, wavSeconds } from './memos'
import { micOf, recordMemo, speakerOf } from './sound'

// The frame's sound calls, as docs/audio.md "Recording" and "A scene's API"
// say they answer, stood in for here: a recorder and a player that keep
// what was asked of them.
const F = frameos as any
const NOW = new Date(2026, 11, 19, 18, 10, 0).getTime()
// As the runtime names a recording: recordings/<key> <date> <time>.
const FILE = (d: number, h: number, m: number, s: number) =>
  `memo 2026-12-${String(d).padStart(2, '0')} ${String(h).padStart(2, '0')}-${String(m).padStart(2, '0')}-${String(s).padStart(2, '0')}.wav`
const TODAY = FILE(19, 18, 4, 12)
const EARLIER = FILE(19, 9, 30, 0)
const YESTERDAY = FILE(18, 21, 15, 3)
const MONDAY = FILE(14, 7, 0, 0)
const FILES = [MONDAY, TODAY, YESTERDAY, EARLIER]

function at<T>(when: number, run: () => T): T {
  const real = Date.now
  Date.now = () => when
  try {
    return run()
  } finally {
    Date.now = real
  }
}

// Every text in a drawn tree, joined (function components run as it is read).
function expand(node: any): any {
  if (node && typeof node === 'object' && !Array.isArray(node) && typeof node.type === 'function') return expand(node.type(node.props || {}))
  return node
}
function textOf(node: any): string {
  node = expand(node)
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return textOf(node.props?.children)
}
// The first element whose props say so.
function find(node: any, test: (props: any) => boolean): any {
  node = expand(node)
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = find(child, test)
      if (found) return found
    }
    return null
  }
  if (node.props && test(node.props)) return node
  return find(node.props?.children, test)
}

// A frame with a microphone and a speaker, unless the test says otherwise.
const SOUND = { volume: 60, muted: false, feedback: 'speaker', media: 'speaker', record: 'usb', microphoneOff: false, sources: [] }
const PI = { width: 800, height: 480, fast: true, paper: false, color: true, video: true, embedded: false, sound: SOUND }

type Rec = { calls: any[]; stops: number; state: string; time: number; id: number; error: string; to: string; peak: number; let: boolean }
// As the runtime: an ended recording stays under its key, the same one
// whatever is asked, until stopRecord lets it go; the next call with options
// after that starts a new one.
function recorder(given: Partial<Rec> = {}) {
  const r: Rec = { calls: [], stops: 0, state: 'recording', time: 0, id: 1, error: '', to: `recordings/${TODAY}`, peak: 0.5, let: false, ...given }
  const ref = () =>
    r.id
      ? { __frameosType: 'recording', id: r.id, record: 'memo', to: r.to, format: 'wav', state: r.state, time: r.time, bytes: r.time * 32000, peak: [r.peak, r.peak] }
      : { __frameosType: 'recording', id: 0, record: 'memo', state: 'error', error: r.error }
  F.record = (key: string, options?: any) => {
    r.calls.push({ key, options })
    if (options && r.let && r.id) {
      r.let = false
      r.id++
      r.state = 'recording'
      r.time = 0
    }
    return ref()
  }
  F.stopRecord = (key: string) => {
    r.stops++
    if (r.id) r.state = 'done'
    r.let = true
    return ref()
  }
  return r
}
type Pl = { calls: any[]; seeks: number[]; releases: number; src: string; state: string; time: number; duration: number }
function player(given: Partial<Pl> = {}) {
  const p: Pl = { calls: [], seeks: [], releases: 0, src: '', state: 'stopped', time: 0, duration: 63, ...given }
  F.audio = (key: string, o?: any) => {
    p.calls.push({ key, o })
    if (o && o.src) {
      if (o.src !== p.src) {
        p.src = o.src
        p.time = 0
        p.state = o.paused ? 'paused' : 'playing'
      } else if (p.state !== 'ended' && p.state !== 'stopped') p.state = o.paused ? 'paused' : 'playing'
    }
    if (!p.src) return { __frameosType: 'audio', id: 0, state: 'stopped' }
    return { __frameosType: 'audio', id: 1, src: p.src, state: p.state, time: p.time, duration: p.duration }
  }
  F.seekVideo = (ref: any, to: number) => {
    p.seeks.push(to)
    p.time = to
    if (p.state === 'ended' || p.state === 'stopped') p.state = 'playing'
    return true
  }
  F.releaseVideo = () => {
    p.releases++
    p.src = ''
    p.state = 'stopped'
    return true
  }
  return p
}
// No sound calls at all: a FrameOS from before them.
function noSoundCalls() {
  for (const name of ['record', 'stopRecord', 'audio']) delete F[name]
}
// The recordings folder, each memo's length already known.
function folder(files: string[] = FILES) {
  const there = [...files]
  mock.listAssets(() => there.map((name) => `recordings/${name}`))
  mock.assetSize(() => 0)
  const deleted = mock.deleteAsset((path: string) => {
    const at = there.indexOf(path.slice('recordings/'.length))
    if (at >= 0) there.splice(at, 1)
    return at >= 0
  })
  return { there, deleted }
}
const known = (files: string[] = FILES, extra: Record<string, any> = {}) => {
  const infos: Record<string, any> = {}
  files.forEach((file, i) => (infos[file] = { s: 30 + i * 7, ...(extra[file] || {}) }))
  return infos
}

function render(app: any, context: any = {}) {
  return at(NOW, () => get(app, makeContext(context)))
}
const press = (app: any, role: string) => onEvent(app, makeContext({ event: 'button', payload: { role, action: 'press' } }))

beforeEach(() => {
  noSoundCalls()
})

describe('the memos', () => {
  test('a memo is dated by its file name, the runtime\'s and others', () => {
    expect(timeOfFile(TODAY)).toBe(new Date(2026, 11, 19, 18, 4, 12).getTime())
    expect(timeOfFile('2026-12-19-180412.wav')).toBe(new Date(2026, 11, 19, 18, 4, 12).getTime())
    expect(timeOfFile('memo 2026-12-19 18.04.12.wav')).toBe(new Date(2026, 11, 19, 18, 4, 12).getTime())
    expect(timeOfFile('memo 2026-12-19 18:04:12.m4a')).toBe(new Date(2026, 11, 19, 18, 4, 12).getTime())
    expect(timeOfFile('261219-180412.wav')).toBe(new Date(2026, 11, 19, 18, 4, 12).getTime())
    expect(timeOfFile('Interview with Ana.wav')).toBeNull()
    expect(timeOfFile('take 261219-180412.wav')).toBeNull()
    expect(timeOfFile('memo 2026-13-19 18.04.12.wav')).toBeNull()
  })

  test('the list is newest first, the undated after the rest', () => {
    const memos = memosFrom(['Interview.wav', ...FILES], {})
    expect(memos.map((memo) => memo.file)).toEqual([TODAY, EARLIER, YESTERDAY, MONDAY, 'Interview.wav'])
    expect(memos[0].path).toBe(`recordings/${TODAY}`)
  })

  test('the memos are grouped by day: today, yesterday, a weekday, a date', () => {
    const memos = memosFrom([...FILES, FILE(1, 12, 0, 0), 'memo 2025-11-30 10.00.00.wav'], {})
    const days = byDay(memos, NOW)
    expect(days.map((day) => day.label)).toEqual(['Today', 'Yesterday', 'Monday', 'Tuesday 1 December', 'Sunday 30 November 2025'])
    expect(days[0].memos.map((memo) => memo.file)).toEqual([TODAY, EARLIER])
    expect(dayLabel(null, NOW)).toBe('Undated')
  })

  test('a memo with no name is called by its time', () => {
    const [memo] = memosFrom([TODAY], {})
    expect(titleOf(memo, false)).toBe('Memo at 18:04')
    expect(titleOf(memo, true)).toBe('Memo at 6:04 pm')
    const [named] = memosFrom([TODAY], { [TODAY]: { n: 'Shopping list' } })
    expect(titleOf(named, false)).toBe('Shopping list')
  })

  test('a name is one line of 60 characters at most', () => {
    expect(cleanName('  Call\nthe   plumber \t ')).toBe('Call the plumber')
    expect(cleanName('x'.repeat(80))).toHaveLength(60)
    expect(cleanName('')).toBe('')
  })

  test('lengths are written as a clock is', () => {
    expect(lengthText(7)).toBe('0:07')
    expect(lengthText(83.6)).toBe('1:23')
    expect(lengthText(3723)).toBe('1:02:03')
    expect(lengthText(null)).toBe('–:––')
  })

  test("a WAV file's length is read from its header, a cut one by what it holds", () => {
    const header = (dataSize: number, byteRate: number) => {
      const b = new Uint8Array(44)
      const put = (at: number, text: string) => text.split('').forEach((c, i) => (b[at + i] = c.charCodeAt(0)))
      const u32 = (at: number, n: number) => [0, 1, 2, 3].forEach((i) => (b[at + i] = (n >>> (8 * i)) & 255))
      put(0, 'RIFF')
      put(8, 'WAVE')
      put(12, 'fmt ')
      u32(16, 16)
      u32(28, byteRate)
      put(36, 'data')
      u32(40, dataSize)
      return b
    }
    expect(wavSeconds(header(320000, 32000), 44 + 320000)).toBe(10)
    expect(wavSeconds(header(0, 32000), 44 + 64000)).toBe(2)
    expect(wavSeconds(header(0xffffffff, 8000), 44 + 8000)).toBe(1)
    expect(wavSeconds(new Uint8Array(44), 44)).toBeNull()
  })

  test('the folder lists audio files alone, and says when it cannot be read', () => {
    mock.listAssets(() => [`recordings/${TODAY}`, 'recordings/old/', 'recordings/.hidden.wav', 'recordings/notes.txt', 'recordings/Song.m4a'])
    expect(listFolder()).toEqual([TODAY, 'Song.m4a'])
    mock.listAssets(() => null)
    expect(listFolder()).toBeNull()
  })
})

describe('what the frame has', () => {
  test('a microphone: there, switched off, none, a FrameOS without it, the preview', () => {
    recorder()
    expect(micOf(makeApp({ frame: PI }))).toEqual({ ok: true, why: '' })
    expect(micOf(makeApp({ frame: { ...PI, sound: { ...SOUND, microphoneOff: true, record: '' } } })).why).toBe('off')
    expect(micOf(makeApp({ frame: { ...PI, sound: { ...SOUND, record: '' } } })).why).toBe('none')
    const { record: _r, microphoneOff: _m, ...older } = SOUND
    expect(micOf(makeApp({ frame: { ...PI, sound: older } })).why).toBe('update')
    expect(micOf(makeApp({ frame: { width: 800, height: 480, video: false, tone: true, embedded: false } })).why).toBe('preview')
    noSoundCalls()
    expect(micOf(makeApp({ frame: PI })).why).toBe('update')
  })

  test('a speaker: there, a buzzer in its place, none, muted', () => {
    player()
    expect(speakerOf(makeApp({ frame: PI }))).toEqual({ ok: true, why: '', muted: false })
    expect(speakerOf(makeApp({ frame: { ...PI, sound: { ...SOUND, media: '', feedback: 'buzzer' } } })).why).toBe('buzzer')
    // The reTerminal Sticky's buzzer plays memos.
    expect(speakerOf(makeApp({ frame: { ...PI, sound: { ...SOUND, media: 'buzzer', feedback: 'buzzer' } } })).ok).toBe(true)
    expect(speakerOf(makeApp({ frame: { ...PI, sound: { ...SOUND, media: '', feedback: '' } } })).why).toBe('none')
    expect(speakerOf(makeApp({ frame: { ...PI, sound: { ...SOUND, muted: true } } }))).toEqual({ ok: true, why: '', muted: true })
  })

  test('one plain line for each thing missing', () => {
    const ok = { ok: true, why: '' as const }
    const spkOk = { ok: true, why: '' as const, muted: false }
    expect(missingLine(ok, spkOk)).toBe('')
    expect(missingLine(ok, { ok: false, why: 'buzzer', muted: false })).toMatch('buzzer, not a speaker: it records memos but cannot play them')
    expect(missingLine({ ok: false, why: 'none' }, spkOk)).toMatch('no microphone: it plays the memos')
    expect(missingLine({ ok: false, why: 'off' }, spkOk)).toMatch("The microphone is off in the frame's settings (Sounds)")
    expect(missingLine({ ok: false, why: 'preview' }, { ok: false, why: 'preview', muted: false })).toMatch('The preview cannot record or play')
    expect(missingLine({ ok: false, why: 'update' }, { ok: false, why: 'update', muted: false })).toMatch('cannot record or play memos yet')
    expect(missingLine({ ok: false, why: 'none' }, { ok: false, why: 'none', muted: false })).toMatch('no microphone and no speaker')
  })
})

describe('the settings', () => {
  test('the limit, the volume and what to show, with their defaults', () => {
    const app = makeApp({ state: {} })
    expect(settingsOf(app)).toMatchObject({ show: 'list', limit: 5, volume: 100, once: '', h12: false, format: 'wav' })
    const set = makeApp({ state: { show: 'newest', limit: '0.5', volume: 35, hours: '12', format: 'm4a' } })
    expect(settingsOf(set)).toMatchObject({ show: 'newest', limit: 0.5, volume: 35, h12: true, format: 'm4a' })
    expect(limitText(0.5)).toBe('30 seconds')
    expect(limitText(1)).toBe('1 minute')
    expect(limitText(60)).toBe('1 hour')
  })

  test('a recording asks for the limit, never past the hour the runtime allows', () => {
    const r = recorder()
    recordMemo({ maxSeconds: 9000, format: 'flac', meter: true }, false)
    expect(r.calls[0]).toEqual({ key: 'memo', options: { format: 'wav', maxSeconds: 3600, wave: 32 } })
  })
})

describe('the list', () => {
  test('shows the memos newest first, by day, with their lengths and names', () => {
    folder()
    recorder()
    player()
    const app = makeApp({ frame: PI, state: { memoInfo: known(FILES, { [EARLIER]: { n: 'Groceries', f: 1 } }) } })
    const text = textOf(render(app))
    expect(text).toMatch('Voice memos')
    expect(text).toMatch('4 memos')
    const today = text.indexOf('Today')
    expect(today).toBeGreaterThan(0)
    expect(text.indexOf('18:04')).toBeGreaterThan(today)
    expect(text.indexOf('Groceries')).toBeGreaterThan(text.indexOf('18:04'))
    expect(text.indexOf('Yesterday')).toBeGreaterThan(text.indexOf('Groceries'))
    expect(text.indexOf('Monday')).toBeGreaterThan(text.indexOf('Yesterday'))
    expect(text).toMatch('0:37')
  })

  test('next and previous walk the list, Back leaves it', () => {
    folder()
    recorder()
    player()
    const app = makeApp({ frame: { ...PI, fast: false, paper: true }, state: { memoInfo: known() } })
    render(app)
    expect(press(app, 'next')).toBe(true)
    expect(press(app, 'next')).toBe(true)
    render(app)
    expect(frameos.recall('sel')).toBe(1)
    expect(press(app, 'prev')).toBe(true)
    expect(onEvent(app, makeContext({ event: 'back' }))).toBe(true)
    expect(frameos.recall('sel')).toBe(-1)
    render(app)
    expect(onEvent(app, makeContext({ event: 'back' }))).toBe(false)
  })

  test('the favorites alone, by the star', () => {
    folder()
    recorder()
    player()
    const app = makeApp({ frame: PI, state: { memoInfo: known(FILES, { [MONDAY]: { f: 1 } }) } })
    render(app)
    frameos.remember('favs', true)
    const text = textOf(render(app))
    expect(text).toMatch('Favorites')
    expect(text).toMatch('1 favorite')
    expect(text).toMatch('Monday')
    expect(text).not.toMatch('Yesterday')
  })
})

describe('recording', () => {
  test('the Action key starts a recording with the limit, into the recordings folder', () => {
    folder()
    const r = recorder()
    player()
    const app = makeApp({ frame: PI, state: { memoInfo: known(), limit: '2' } })
    render(app)
    expect(press(app, 'primary')).toBe(true)
    const text = textOf(render(app))
    expect(r.calls[0]).toEqual({ key: 'memo', options: { format: 'wav', maxSeconds: 120, wave: 32 } })
    expect(app.state.taking).toMatchObject({ file: TODAY, at: NOW, max: 120 })
    expect(text).toMatch('Recording')
    expect(text).toMatch('of 2:00')
    expect(app.nextSleep).toBe(0.15)
  })

  test('on a board whose card slot is empty, the memos are in its internal storage', () => {
    const { there } = folder()
    const listed = mock.listAssets(() => there.map((name) => `recordings/${name}`))
    const r = recorder()
    const p = player()
    const board = { ...PI, embedded: true, storages: [{ id: 'internal', name: 'Internal storage' }] }
    const app = makeApp({ frame: board, state: { memoInfo: known(), limit: '2' } })
    render(app)
    expect(listed.calls[0][1]).toEqual({ shallow: true, strict: true, storage: 'internal' })
    expect(press(app, 'primary')).toBe(true)
    render(app)
    expect(r.calls[0].options).toEqual({ format: 'wav', maxSeconds: 120, wave: 32, storage: 'internal' })
    expect(p.calls.every((call) => !call.o || !call.o.src || call.o.storage === 'internal')).toBe(true)
  })

  test('with a card in, the memos are on the card, as before', () => {
    const { there } = folder()
    const listed = mock.listAssets(() => there.map((name) => `recordings/${name}`))
    recorder()
    player()
    const storages = [{ id: 'assets', name: 'TF card' }, { id: 'internal', name: 'Internal storage' }]
    render(makeApp({ frame: { ...PI, embedded: true, storages }, state: { memoInfo: known() } }))
    expect(listed.calls[0][1]).toEqual({ shallow: true, strict: true })
  })

  test('it goes on at each render, and the meter follows what it hears', () => {
    folder()
    const r = recorder({ time: 42, peak: 0.8 })
    player()
    const app = makeApp({ frame: PI, state: { memoInfo: known(), taking: { file: TODAY, at: NOW - 42000, max: 300 } } })
    const text = textOf(render(app))
    expect(r.calls.length).toBe(2)
    expect(r.calls[0].options).toBeUndefined()
    expect(r.calls[1].options).toMatchObject({ maxSeconds: 300 })
    expect(text).toMatch('0:42')
    expect(frameos.recall('levels')).toEqual([0.8])
  })

  test('on e-paper it is one still screen until the limit', () => {
    folder()
    recorder({ time: 3 })
    const app = makeApp({ frame: { ...PI, fast: false, paper: true }, state: { memoInfo: known(), taking: { file: TODAY, at: NOW - 3000, max: 300 } } })
    const text = textOf(render(app))
    expect(text).toMatch('Started at 18:09')
    expect(text).toMatch('Stops by itself at 18:14')
    expect(app.nextSleep).toBe(299)
  })

  test('stopping keeps the memo with its length and opens it', () => {
    const { there } = folder([...FILES])
    const r = recorder({ time: 42.3 })
    player()
    const app = makeApp({ frame: PI, state: { memoInfo: known(FILES.filter((f) => f !== TODAY)), taking: { file: TODAY, at: NOW - 42000, max: 300 } } })
    expect(there).toContain(TODAY)
    expect(press(app, 'primary')).toBe(true)
    const text = textOf(render(app))
    expect(r.stops).toBe(1)
    expect(app.state.taking).toBe('')
    expect(app.state.memoInfo[TODAY]).toEqual({ t: NOW - 42000, s: 42.3 })
    expect(text).toMatch('Saved: 0:42.')
    expect(frameos.recall('open')).toBe(TODAY)
  })

  test('the limit stops it, and the memo says so', () => {
    folder()
    const r = recorder({ time: 300, state: 'done' })
    player()
    const app = makeApp({ frame: PI, state: { memoInfo: known(FILES.filter((f) => f !== TODAY)), taking: { file: TODAY, at: NOW - 300000, max: 300 } } })
    const text = textOf(render(app))
    expect(text).toMatch('Saved: 5:00, stopped at the 5 minutes limit.')
    expect(app.state.taking).toBe('')
    // The frame let it go, so the next press records a new memo (the saved
    // one is open: Back closes it first).
    expect(r.stops).toBe(1)
    onEvent(app, makeContext({ event: 'back' }))
    render(app)
    press(app, 'primary')
    render(app)
    expect(app.state.taking).toMatchObject({ max: 300 })
    expect(textOf(render(app))).not.toMatch('did not start')
  })

  test('held is hold to talk; a tap keeps it going until the next tap', () => {
    folder()
    const r = recorder()
    player()
    const app = makeApp({ frame: PI, state: { memoInfo: known() } })
    const pad = () => find(render(app), (props) => typeof props.onPointerDown === 'function')
    at(NOW, () => pad().props.onPointerDown({}))
    render(app)
    expect(app.state.taking).toMatchObject({ hold: true })
    // Let go at once: a tap, so it goes on.
    const held = find(render(app), (props) => typeof props.onPointerDown === 'function')
    expect(at(NOW + 200, () => held.props.onPointerUp({ type: 'pointerUp' }))).toBe(false)
    render(app)
    expect(r.stops).toBe(0)
    // A press to stop, let go.
    const again = find(render(app), (props) => typeof props.onPointerDown === 'function')
    at(NOW + 5000, () => again.props.onPointerDown({}))
    at(NOW + 5100, () => again.props.onPointerUp({ type: 'pointerUp' }))
    render(app)
    expect(r.stops).toBe(1)
  })

  test('held longer than a tap, letting go stops it', () => {
    folder()
    const r = recorder()
    player()
    const app = makeApp({ frame: PI, state: { memoInfo: known() } })
    const pad = find(render(app), (props) => typeof props.onPointerDown === 'function')
    at(NOW, () => pad.props.onPointerDown({}))
    render(app)
    const held = find(render(app), (props) => typeof props.onPointerUp === 'function')
    at(NOW + HOLD_MS + 50, () => held.props.onPointerUp({ type: 'pointerUp' }))
    render(app)
    expect(r.stops).toBe(1)
  })

  test('a recording that cannot start says why and keeps nothing', () => {
    folder()
    recorder({ id: 0, error: 'No microphone here' })
    player()
    const app = makeApp({ frame: PI, state: { memoInfo: known() } })
    press(app, 'primary')
    const text = textOf(render(app))
    expect(text).toMatch('The recording did not start: No microphone here')
    expect(app.state.taking).toBeUndefined()
  })

  test('the scene going away stops the recording, and the memo is kept', () => {
    folder()
    const r = recorder({ time: 12 })
    const app = makeApp({ frame: PI, state: { memoInfo: {}, taking: { file: TODAY, at: NOW - 12000, max: 300 } } })
    onEvent(app, makeContext({ event: 'close' }))
    expect(r.stops).toBe(1)
    expect(app.state.taking).toBe('')
    expect(app.state.memoInfo[TODAY]).toMatchObject({ s: 12 })
    const kept = saveTake({}, { file: '', at: NOW, max: 300 }, { state: 'gone', seconds: 0, level: 0, error: '', to: '', live: false })
    expect(kept.file).toBe('')
  })
})

describe('a memo', () => {
  test('plays and pauses, and goes 10 seconds on and back', () => {
    folder()
    recorder()
    const p = player()
    const app = makeApp({ frame: PI, state: { memoInfo: known(), volume: 40 } })
    frameos.remember('asks', [{ a: 'open', f: TODAY }, { a: 'play', f: TODAY }])
    render(app)
    expect(p.src).toBe(`recordings/${TODAY}`)
    expect(p.calls[p.calls.length - 1].o).toEqual({ src: `recordings/${TODAY}`, paused: false, volume: 0.4 })
    p.time = 20
    expect(press(app, 'next')).toBe(true)
    render(app)
    expect(p.seeks).toEqual([30])
    expect(press(app, 'prev')).toBe(true)
    render(app)
    expect(p.seeks).toEqual([30, 20])
    expect(press(app, 'primary')).toBe(true)
    render(app)
    expect(p.state).toBe('paused')
  })

  test('deleting is asked twice', () => {
    const { deleted, there } = folder([...FILES])
    recorder()
    player()
    const app = makeApp({ frame: PI, state: { memoInfo: known(FILES, { [TODAY]: { n: 'Plumber' } }) } })
    frameos.remember('asks', [{ a: 'open', f: TODAY }, { a: 'delete', f: TODAY }])
    const text = textOf(render(app))
    expect(text).toMatch('Delete “Plumber” for good? It cannot be brought back.')
    expect(deleted.calls.length).toBe(0)
    frameos.remember('asks', [{ a: 'delete', f: TODAY }])
    const after = textOf(render(app))
    expect(deleted.calls).toEqual([[`recordings/${TODAY}`]])
    expect(there).not.toContain(TODAY)
    expect(app.state.memoInfo[TODAY]).toBeUndefined()
    expect(after).toMatch('Deleted “Plumber”.')
  })

  test('a delete asked can be taken back, by Keep it or Back', () => {
    const { deleted } = folder([...FILES])
    recorder()
    player()
    const app = makeApp({ frame: PI, state: { memoInfo: known() } })
    frameos.remember('asks', [{ a: 'open', f: TODAY }, { a: 'delete', f: TODAY }, { a: 'keep', f: TODAY }])
    render(app)
    expect(frameos.recall('confirm')).toBeUndefined()
    frameos.remember('asks', [{ a: 'delete', f: TODAY }])
    render(app)
    expect(onEvent(app, makeContext({ event: 'back' }))).toBe(true)
    frameos.remember('asks', [{ a: 'delete', f: TODAY }])
    render(app)
    expect(deleted.calls.length).toBe(0)
  })

  test('a star, and a name typed on the frame', () => {
    folder()
    recorder()
    player()
    const app = makeApp({ frame: PI, state: { memoInfo: known() } })
    frameos.remember('asks', [{ a: 'open', f: EARLIER }, { a: 'star', f: EARLIER }])
    const tree = render(app)
    expect(app.state.memoInfo[EARLIER].f).toBe(1)
    const field = find(tree, (props) => typeof props.onChange === 'function')
    field.props.onChange({ target: { value: '  Call   the plumber ' } })
    render(app)
    expect(app.state.memoInfo[EARLIER].n).toBe('Call the plumber')
    field.props.onKeyDown({ key: 'Enter' })
    render(app)
    expect(frameos.recall('draft')).toBeUndefined()
    expect(textOf(render(app))).toMatch('Call the plumber')
  })
})

describe('the settings, for a frame nobody touches', () => {
  test('"Play the newest memo" plays it once and empties the field', () => {
    folder()
    recorder()
    const p = player()
    const app = makeApp({ frame: PI, state: { memoInfo: known(), action: 'playNewest' } })
    const text = textOf(render(app))
    expect(p.src).toBe(`recordings/${TODAY}`)
    expect(app.state.action).toBe('')
    expect(text).toMatch('Playing Memo at 18:04, as the settings asked.')
    render(app)
    expect(p.calls.filter((call) => call.o && call.o.src).length).toBeGreaterThan(1)
    expect(p.seeks).toEqual([])
  })

  test('"Play the newest favorite" with none says so', () => {
    folder()
    recorder()
    const p = player()
    const app = makeApp({ frame: PI, state: { memoInfo: known(), action: 'playFavorite' } })
    expect(textOf(render(app))).toMatch('play a favorite: there is none')
    expect(p.src).toBe('')
    expect(app.state.action).toBe('')
  })

  test('"Stop" ends what plays and what records', () => {
    folder()
    const r = recorder({ time: 8 })
    const p = player({ src: `recordings/${TODAY}`, state: 'playing' })
    const app = makeApp({ frame: PI, state: { memoInfo: known(), action: 'stop', taking: { file: FILE(19, 18, 9, 52), at: NOW - 8000, max: 300 } } })
    frameos.remember('play', { file: TODAY, paused: false })
    render(app)
    expect(r.stops).toBe(1)
    expect(p.releases).toBe(1)
    expect(app.state.action).toBe('')
    expect(app.state.taking).toBe('')
  })

  test('"Show the newest memo" opens it, once for each change', () => {
    folder()
    recorder()
    player()
    const app = makeApp({ frame: PI, state: { memoInfo: known(), show: 'newest' } })
    const text = textOf(render(app))
    expect(text).toMatch('Saturday 19 December 2026, 18:04')
    expect(app.state.seenShow).toBe('newest')
    frameos.remember('asks', [{ a: 'close' }])
    render(app)
    expect(frameos.recall('open')).toBe('')
    render(app)
    expect(frameos.recall('open')).toBe('')
  })
})

describe('what is missing', () => {
  test('a buzzer in place of a speaker: it records and lists, the Action key opens a memo', () => {
    folder()
    const r = recorder()
    const p = player()
    const beeper = { ...PI, width: 296, height: 152, fast: false, paper: true, color: false, embedded: true, sound: { ...SOUND, media: '', feedback: 'buzzer', record: 'pdm' } }
    const app = makeApp({ frame: beeper, state: { memoInfo: known() } })
    expect(textOf(render(app))).toMatch('buzzer, not a speaker')
    press(app, 'next')
    press(app, 'primary')
    render(app)
    expect(frameos.recall('open')).toBe(TODAY)
    expect(p.calls.filter((call) => call.o && call.o.src).length).toBe(0)
    // On a memo's page the Action key is the keys' ring's.
    expect(press(app, 'primary')).toBe(false)
    expect(onEvent(app, makeContext({ event: 'back' }))).toBe(true)
    render(app)
    press(app, 'prev')
    press(app, 'primary')
    render(app)
    expect(r.calls.length).toBe(1)
  })

  test('no microphone: the memos play, a press to record only says why', () => {
    folder()
    const r = recorder()
    player()
    const app = makeApp({ frame: { ...PI, sound: { ...SOUND, record: '' } }, state: { memoInfo: known() } })
    press(app, 'primary')
    const text = textOf(render(app))
    expect(r.calls.length).toBe(0)
    expect(text).toMatch('This frame has no microphone')
  })

  test("the microphone off in the frame's settings", () => {
    folder()
    const r = recorder()
    player()
    const app = makeApp({ frame: { ...PI, sound: { ...SOUND, microphoneOff: true, record: '' } }, state: { memoInfo: known() } })
    press(app, 'primary')
    expect(textOf(render(app))).toMatch("The microphone is off in the frame's settings (Sounds): turn it on to record.")
    expect(r.calls.length).toBe(0)
  })

  test('nothing plays sound: it records, the memos are not played', () => {
    folder()
    recorder()
    const p = player()
    const app = makeApp({ frame: { ...PI, sound: { ...SOUND, media: '', feedback: '' } }, state: { memoInfo: known(), action: 'playNewest' } })
    const text = textOf(render(app))
    expect(text).toMatch('Nothing on this frame plays sound')
    expect(text).toMatch('this frame cannot play one')
    expect(p.src).toBe('')
  })

  test('the preview: one line, the list as it is, nothing called', () => {
    folder()
    const app = makeApp({ frame: { width: 800, height: 480, video: false, tone: true, embedded: false, fast: true }, state: { memoInfo: known() } })
    press(app, 'primary')
    const text = textOf(render(app))
    expect(text).toMatch('The preview cannot record or play')
    expect(text).toMatch('4 memos')
  })

  test("a FrameOS from before recording: it says so and lists what is there", () => {
    folder()
    const { record: _r, microphoneOff: _m, ...older } = SOUND
    player()
    const app = makeApp({ frame: { ...PI, sound: older }, state: { memoInfo: known() } })
    const text = textOf(render(app))
    expect(text).toMatch("This frame's FrameOS cannot record yet")
  })

  test('a card that cannot be read is not an empty folder', () => {
    mock.listAssets(() => null)
    recorder()
    player()
    const app = makeApp({ frame: PI, state: {} })
    expect(textOf(render(app))).toMatch("The frame's storage cannot be read")
  })
})
