import { FACES, get, onEvent, paletteOf, stepOf } from './app'
import { quiet } from './kit'

// Monday 21 December 2026, 10:09:30 in the zone the test runs in.
const AT = new Date(2026, 11, 21, 10, 9, 30).getTime()

// The Waveshare 2.06" watch: 410x502, its glass's corners 114 px round.
const WATCH = { width: 410, height: 502, fast: true, color: true, cornerRadius: 114, batteryPercent: 64, batteryCharging: false, wifiRssi: -58 }
const WIDE = { width: 800, height: 480, fast: true, color: true }
const PAPER = { width: 800, height: 480, fast: false, paper: true, color: false }

function at<T>(ms: number, run: () => T): T {
  const real = Date.now
  Date.now = () => ms
  try {
    return run()
  } finally {
    Date.now = real
  }
}

function draw(state: Record<string, unknown>, frame: Record<string, unknown>, corner = 0) {
  const app = makeApp({ state, frame })
  return at(AT, () => get(app, makeContext({ cornerRadius: corner })))
}

// Every element of a tree of the given type.
function all(node: any, type: string, out: any[] = []): any[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const each of node) all(each, type, out)
    return out
  }
  if (node.type === type) out.push(node)
  all(node.props && node.props.children, type, out)
  return out
}

function textOf(node: any): string {
  const c = node.props.children
  return Array.isArray(c) ? c.join('') : String(c)
}

// Whether (x, y) is on glass W x H whose corners are r round.
function onGlass(x: number, y: number, W: number, H: number, r: number): boolean {
  if (x < 0 || y < 0 || x > W || y > H) return false
  const cx = x < r ? r : x > W - r ? W - r : x
  const cy = y < r ? r : y > H - r ? H - r : y
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r
}

describe('the faces', () => {
  it('are two dozen, analog and digital, each with a name and at least two color schemes', () => {
    expect(FACES.length).toBeGreaterThanOrEqual(24)
    expect(new Set(FACES.map((f) => f.id)).size).toBe(FACES.length)
    expect(FACES.filter((f) => f.kind === 'analog').length).toBeGreaterThanOrEqual(10)
    expect(FACES.filter((f) => f.kind === 'digital').length).toBeGreaterThanOrEqual(10)
    for (const face of FACES) expect(face.palettes.length).toBeGreaterThanOrEqual(2)
  })

  it('each draws the whole panel, on a watch, a wide frame and e-paper, in every color scheme', () => {
    for (const face of FACES) {
      for (let colors = 0; colors < face.palettes.length; colors++) {
        for (const [frame, corner] of [[WATCH, 114], [WIDE, 0]] as const) {
          const tree = draw({ face: face.id, colors }, frame, corner)
          expect(tree.type).toBe('svg')
          expect(tree.props.width).toBe(frame.width)
          expect(tree.props.height).toBe(frame.height)
        }
      }
      expect(draw({ face: face.id }, PAPER).type).toBe('svg')
    }
  })

  it('writes nothing where the watch\'s rounded corners cut the glass', () => {
    for (const face of FACES) {
      for (let colors = 0; colors < face.palettes.length; colors++) {
        const tree = draw({ face: face.id, colors }, WATCH, 114)
        for (const text of all(tree, 'text')) {
          const { x, y, fontSize, textAnchor } = text.props
          const w = textOf(text).length * fontSize * 0.55
          const x0 = textAnchor === 'middle' ? x - w / 2 : textAnchor === 'end' ? x - w : x
          const corners = [[x0, y - fontSize * 0.4], [x0 + w, y - fontSize * 0.4], [x0, y + fontSize * 0.4], [x0 + w, y + fontSize * 0.4]]
          for (const [px, py] of corners) {
            if (!onGlass(px, py, 410, 502, 114)) throw new Error(`${face.id}: "${textOf(text)}" at ${Math.round(px)},${Math.round(py)} is off the glass`)
          }
        }
      }
    }
  })

  it('show the battery and the Wi-Fi where the frame tells them, and nothing of them where it cannot', () => {
    const told = all(draw({ face: 'classic' }, WATCH, 114), 'text').map(textOf)
    expect(told).toContain('64%')
    const silent = all(draw({ face: 'classic' }, { width: 410, height: 502, fast: true }, 114), 'text').map(textOf)
    expect(silent.some((t) => t.endsWith('%'))).toBe(false)
    const terminal = all(draw({ face: 'terminal' }, WATCH, 114), 'path').length
    const quiet = all(draw({ face: 'terminal' }, { ...WATCH, batteryPercent: undefined, wifiRssi: undefined }, 114), 'path').length
    expect(terminal).toBeGreaterThan(quiet)
  })

  it('tick every second on a fast panel, and once a minute on e-paper in black and white', () => {
    const fast = makeApp({ state: { face: 'railway' }, frame: WATCH })
    const lit = at(AT + 400, () => get(fast, makeContext({ cornerRadius: 114 })))
    expect(fast.nextSleep).toBeCloseTo(0.6, 2)
    expect(all(lit, 'line').length).toBeGreaterThan(0)
    const paper = makeApp({ state: { face: 'railway' }, frame: PAPER })
    const still = at(AT, () => get(paper, makeContext()))
    expect(paper.nextSleep).toBeCloseTo(32, 2)
    expect(all(still, 'line').length).toBe(0)
    const fills = all(still, 'rect').map((r) => r.props.fill)
    expect(fills[0]).toBe('#ffffff')
  })
})

describe('a dimmed watch', () => {
  it('leaves its seconds out and asks for a little after the next minute', () => {
    const dim = makeApp({ state: { face: 'railway' }, frame: { ...WATCH, dimmed: true } })
    const quiet = at(AT + 400, () => get(dim, makeContext({ cornerRadius: 114 })))
    expect(all(quiet, 'line').length).toBe(0)
    expect(dim.nextSleep).toBeCloseTo(29.8, 2)
  })

  it('shows no seconds on any face: the same picture at :30 and at :50', () => {
    for (const face of FACES) {
      const frame = { ...WATCH, dimmed: true }
      const shot = (ms: number) =>
        JSON.stringify(at(AT + ms, () => get(makeApp({ state: { face: face.id }, frame }), makeContext({ cornerRadius: 114 }))))
      expect([face.id, shot(400) === shot(20400)]).toEqual([face.id, true])
    }
  })

  // How light a color is, 0 to 1.
  const luma = (c: string) => {
    const n = parseInt(c.slice(1), 16)
    return (((n >> 16) & 255) * 0.299 + ((n >> 8) & 255) * 0.587 + (n & 255) * 0.114) / 255
  }

  it('is drawn on black with inks to read on it, in every color scheme, high contrast asked or not', () => {
    for (const face of FACES) {
      for (let colors = 0; colors < face.palettes.length; colors++) {
        for (const contrast of ['auto', 'high']) {
          const app = makeApp({ state: { face: face.id, colors, contrast }, frame: { ...WATCH, dimmed: true } })
          const p = paletteOf(app, face, true)
          expect([face.id, colors, p.bg, p.bg2, p.flat, quiet(p)]).toEqual([face.id, colors, '#000000', undefined, false, true])
          // Bright enough to read on black: its brightest channel (a pure red
          // is as dark as grey by luma and reads well).
          const lit = Math.max(...[16, 8, 0].map((k) => (parseInt(p.ink.slice(1), 16) >> k) & 255)) / 255
          expect([face.id, colors, lit > 0.5]).toEqual([face.id, colors, true])
          expect(draw({ face: face.id, colors, contrast }, { ...WATCH, dimmed: true }, 114).type).toBe('svg')
        }
      }
    }
  })

  it('turns a light dial\'s dark inks light, and leaves a dark one\'s faint inks faint', () => {
    const classic = FACES.find((f) => f.id === 'classic')!
    const cream = classic.palettes[0]
    expect(luma(cream.bg)).toBeGreaterThan(0.5)
    const night = paletteOf(makeApp({ state: { face: 'classic', colors: 0 }, frame: WATCH }), classic, true)
    expect(luma(night.ink)).toBeGreaterThan(0.5)
    const rings = FACES.find((f) => f.id === 'rings')!
    const dark = paletteOf(makeApp({ state: { face: 'rings', colors: 0 }, frame: WATCH }), rings, true)
    expect(dark.dim).toBe(rings.palettes[0].dim)
    // Its panel is a ring's color, not a surface: kept.
    expect(dark.panel).toBe(rings.palettes[0].panel)
  })

  it('leaves out what is faint: ghost segments, glows and scan lines', () => {
    for (const id of ['lcd', 'neon', 'terminal', 'nixie']) {
      const day = all(draw({ face: id }, WATCH, 114), 'path').length
      const night = all(draw({ face: id }, { ...WATCH, dimmed: true }, 114), 'path').length
      expect([id, night < day]).toEqual([id, true])
    }
  })
})

describe('a tick', () => {
  it('that wakes a little before its second draws that second', () => {
    const app = makeApp({ state: { face: 'terminal' }, frame: WATCH })
    const early = all(at(AT + 880, () => get(app, makeContext({ cornerRadius: 114 }))), 'path').map((p) => p.props.d).join('')
    const onTime = all(at(AT + 1000, () => get(app, makeContext({ cornerRadius: 114 }))), 'path').map((p) => p.props.d).join('')
    expect(early).toBe(onTime)
  })

  it('asks for a whole second while it comes on its second, and for the next second when it does not', () => {
    const app = makeApp({ state: { face: 'terminal' }, frame: WATCH })
    const asked = (ms: number) => {
      at(AT + ms, () => get(app, makeContext({ cornerRadius: 114 })))
      return app.nextSleep
    }
    expect(asked(1000)).toBe(1)
    expect(asked(1080)).toBe(1)
    expect(asked(950)).toBe(1)
    expect(asked(1300)).toBeCloseTo(0.7, 3)
    expect(asked(880)).toBeCloseTo(0.12, 3)
  })
})

describe('changing the face', () => {
  it('goes to the next face on a swipe left, a swipe in from the right, the right arrow or a button', () => {
    for (const [event, payload] of [['swipe', { direction: 'left' }], ['forward', {}], ['keyDown', { code: 'ArrowRight' }], ['button', { role: 'primary', action: 'press' }]] as const) {
      const app = makeApp({ state: { face: FACES[0].id, colors: 2 }, frame: WATCH })
      expect(onEvent(app, makeContext({ event, payload }))).toBe(true)
      expect(app.state.face).toBe(FACES[1].id)
      expect(app.state.colors).toBe(0)
    }
  })

  it('goes back on a swipe right, round from the first to the last', () => {
    const app = makeApp({ state: { face: FACES[0].id }, frame: WATCH })
    onEvent(app, makeContext({ event: 'swipe', payload: { direction: 'right' } }))
    expect(app.state.face).toBe(FACES[FACES.length - 1].id)
    onEvent(app, makeContext({ event: 'back', payload: {} }))
    expect(app.state.face).toBe(FACES[FACES.length - 2].id)
  })

  it('changes the colors on a swipe up or down or a tap, round the face\'s schemes', () => {
    const app = makeApp({ state: { face: 'classic', colors: 0 }, frame: WATCH })
    onEvent(app, makeContext({ event: 'swipe', payload: { direction: 'up' } }))
    expect(app.state.colors).toBe(1)
    onEvent(app, makeContext({ event: 'tap', payload: { x: 200, y: 200 } }))
    expect(app.state.colors).toBe(2)
    onEvent(app, makeContext({ event: 'swipe', payload: { direction: 'down' } }))
    expect(app.state.colors).toBe(1)
    // Three schemes: the fourth is the first again.
    const a = JSON.stringify(draw({ face: 'classic', colors: 0 }, WATCH, 114))
    const b = JSON.stringify(draw({ face: 'classic', colors: 3 }, WATCH, 114))
    expect(a).toBe(b)
  })

  it('leaves a long press, a key held and anything else to the frame', () => {
    expect(stepOf('button', { role: 'primary', action: 'longPress' })).toEqual([0, 0])
    expect(stepOf('keyDown', { code: 'ArrowRight', repeat: true })).toEqual([0, 0])
    const app = makeApp({ state: { face: 'classic' }, frame: WATCH })
    expect(onEvent(app, makeContext({ event: 'shake', payload: {} }))).toBe(false)
  })

  it('shows the new face\'s name for a moment', () => {
    const app = makeApp({ state: { face: 'classic' }, frame: WATCH })
    at(AT, () => onEvent(app, makeContext({ event: 'swipe', payload: { direction: 'left' } })))
    const soon = all(at(AT + 1000, () => get(app, makeContext({ cornerRadius: 114 }))), 'text').map(textOf)
    expect(soon).toContain(`${FACES[1].name} \u00b7 ${FACES[1].palettes[0].name}`)
    const later = all(at(AT + 4000, () => get(app, makeContext({ cornerRadius: 114 }))), 'text').map(textOf)
    expect(later.some((t) => t.startsWith(FACES[1].name))).toBe(false)
  })
})
