// Every role of a desktop's theme (docs/jsx-ui.md "Themes"), each with its
// name under it. Each element gives its role with `look` and keeps its own
// classes, FrameOS's look: in a desktop window the desktop's theme takes their
// place, full screen they show. Live where they can be: the buttons press, the
// day picks, the field types, the options and tiles pick, the switch toggles,
// a key lights. What you changed is the private `gallery` field.

const STATE = 'gallery'

function stateOf(app) {
  const kept = app.state[STATE]
  if (kept && typeof kept === 'object') return kept
  if (typeof kept === 'string' && kept) {
    try {
      return JSON.parse(kept) || {}
    } catch (e) {
      return {}
    }
  }
  return {}
}

// FrameOS's own look for each role, and a high-contrast one for e-paper and
// grey panels: what an element shows where no desktop gives a theme.
function ownLook(app) {
  const ink = app.frame.paper === true || app.frame.color === false
  if (ink) {
    return {
      page: 'bg-white text-black',
      bar: 'border-b-2 border-black',
      button: 'rounded-full border-2 border-black',
      primary: 'rounded-full bg-black text-white font-bold',
      selected: 'rounded-full bg-black text-white',
      field: 'rounded-lg border-2 border-black',
      option: 'rounded-lg',
      picked: 'rounded-lg bg-black text-white',
      switch: 'rounded-full border-2 border-black',
      switchOn: 'rounded-full border-2 border-black',
      knob: 'rounded-full border-2 border-black',
      knobOn: 'rounded-full bg-black',
      muted: '',
      accent: 'bg-black',
      card: 'rounded-lg border-2 border-black',
      tile: 'rounded-xl border-2 border-black',
      tileLit: 'rounded-xl border-2 border-black bg-black text-white',
      keyboard: 'bg-white text-black border-t-2 border-black',
      key: 'rounded-md border-2 border-black',
      keyMod: 'rounded-md border-2 border-black bg-black text-white',
      keyLit: 'rounded-md bg-black text-white',
    }
  }
  return {
    page: 'bg-zinc-950 text-white',
    bar: 'border-b border-zinc-800',
    button: 'rounded-full bg-zinc-800 active:bg-zinc-600',
    primary: 'rounded-full bg-sky-600 active:bg-sky-500 font-bold',
    selected: 'rounded-full bg-sky-600',
    field: 'rounded-lg bg-zinc-800 focus:bg-zinc-700 placeholder:text-zinc-500',
    option: 'rounded-lg active:bg-zinc-600',
    picked: 'rounded-lg bg-sky-600',
    switch: 'rounded-full bg-zinc-700',
    switchOn: 'rounded-full bg-sky-500',
    knob: 'rounded-full bg-white',
    knobOn: 'rounded-full bg-white',
    muted: 'text-zinc-400',
    accent: 'bg-sky-500',
    card: 'rounded-lg bg-zinc-900',
    tile: 'rounded-xl border-2 border-zinc-800 bg-zinc-800 active:bg-zinc-700',
    tileLit: 'rounded-xl border-2 border-sky-400 bg-zinc-800',
    keyboard: 'bg-zinc-900 text-white',
    key: 'rounded-md bg-zinc-700 active:bg-zinc-500',
    keyMod: 'rounded-md bg-zinc-800 active:bg-zinc-600',
    keyLit: 'rounded-md bg-zinc-500',
  }
}

// A role's name, under or beside what shows it, in the quieter text.
let quiet = ''
// Sizes are for a window or a screen of up to about 900 px; a bigger room (a
// 13.3" e-paper at render scale 1) gets them twice as large, so its whole
// panel is used, not its corner.
let scale = 1
const p = (n) => Math.round(n * scale)
const Name = ({ children }) => (
  <span look="muted" className={`text-[${p(12)}px] leading-none font-mono whitespace-nowrap ${quiet}`}>
    {children}
  </span>
)

const Section = ({ title, children }) => (
  <div className={`flex flex-col gap-[${p(8)}px]`}>
    <span className={`text-[${p(13)}px] font-bold uppercase`}>{title}</span>
    {children}
  </div>
)

// An element and its role's name under it.
const Named = ({ name, children }) => (
  <div className={`flex flex-col items-start gap-[${p(4)}px]`}>
    {children}
    <Name>{name}</Name>
  </div>
)

// On a round panel (only the circle inside the square shows) the page is
// laid out in the square inside that circle, 12 px in from the rim, and
// scrolls there.
export function get(app, context) {
  if (!context || context.round !== true) return getPage(app, context)
  const W = context.imageWidth, H = context.imageHeight
  const side = Math.floor((Math.min(W, H) / 2 - 12) * Math.SQRT2)
  return (
    <div look="page" className={`relative w-[${W}px] h-[${H}px] ${ownLook(app).page}`}>
      <div className={`absolute left-[${(W - side) >> 1}px] top-[${(H - side) >> 1}px] w-[${side}px] h-[${side}px]`}>
        {getPage(app, { ...context, imageWidth: side, imageHeight: side })}
      </div>
    </div>
  )
}

function getPage(app, context) {
  const own = ownLook(app)
  quiet = own.muted
  const s = stateOf(app)
  const set = (change) => frameos.setState(STATE, { ...stateOf(app), ...change })
  const width = (context && context.imageWidth) || app.frame.width
  const height = (context && context.imageHeight) || app.frame.height
  scale = Math.min(width, height) >= 960 ? 2 : 1
  const wide = width >= (scale > 1 ? 1100 : 640)
  const presses = s.presses || 0
  const saves = s.saves || 0
  const day = s.day || 'Day'
  const picked = s.picked || 'Pears'
  const on = s.on === true
  const lit = s.tile || 'Two'
  const key = s.key || 'r'

  const button = `flex items-center h-[${p(34)}px] px-[${p(16)}px] text-[${p(14)}px]`

  const buttons = (
    <Section title="Buttons">
      <div className={`flex flex-wrap items-start gap-[${p(10)}px]`}>
        <Named name="button">
          <div look="button" className={`${button} ${own.button}`} onClick={() => set({ presses: presses + 1 })}>
            Press
          </div>
        </Named>
        <Named name="primary">
          <div look="primary" className={`${button} ${own.primary}`} onClick={() => set({ saves: saves + 1 })}>
            Save
          </div>
        </Named>
      </div>
      <span look="muted" className={`text-[${p(13)}px] ${own.muted}`}>{`Pressed ${presses}, saved ${saves}`}</span>
      <div className={`flex items-start gap-[${p(6)}px]`}>
        {['Day', 'Week', 'Month'].map((name) => (
          <Named name={name === day ? 'selected' : 'button'}>
            <div
              look={name === day ? 'selected' : 'button'}
              className={`${button} ${name === day ? own.selected : own.button}`}
              onClick={() => set({ day: name })}
            >
              {name}
            </div>
          </Named>
        ))}
      </div>
    </Section>
  )

  const field = (
    <Section title="Field">
      <Named name="field">
        <input
          look="field"
          className={`w-[${p(220)}px] h-[${p(34)}px] px-[${p(10)}px] text-[${p(14)}px] ${own.field}`}
          value={s.text || ''}
          placeholder="Type here"
          onChange={(e) => set({ text: e.target.value })}
        />
      </Named>
    </Section>
  )

  const options = (
    <Section title="Options">
      <div className={`flex flex-col gap-[${p(2)}px] w-[${p(220)}px]`}>
        {['Apples', 'Pears', 'Plums'].map((name) => (
          <div
            look={name === picked ? 'picked' : 'option'}
            className={`flex items-center justify-between h-[${p(32)}px] px-[${p(10)}px] text-[${p(14)}px] ${name === picked ? own.picked : own.option}`}
            onClick={() => set({ picked: name })}
          >
            <span>{name}</span>
            {name === picked ? (
              // The picked row's own text color: a quieter one may not show on it.
              <span className={`text-[${p(12)}px] leading-none font-mono`}>picked</span>
            ) : (
              <Name>option</Name>
            )}
          </div>
        ))}
      </div>
    </Section>
  )

  const toggle = (
    <Section title="Switch">
      <div className={`flex items-center gap-[${p(12)}px]`} onClick={() => set({ on: !on })}>
        <div
          look={on ? 'switchOn' : 'switch'}
          className={`flex w-[${p(52)}px] h-[${p(30)}px] p-[${p(3)}px] shrink-0 ${on ? 'justify-end' : ''} ${on ? own.switchOn : own.switch}`}
        >
          <div look={on ? 'knobOn' : 'knob'} className={`h-full aspect-square ${on ? own.knobOn : own.knob}`} />
        </div>
        <Name>{on ? 'switchOn, knobOn' : 'switch, knob'}</Name>
      </div>
    </Section>
  )

  const text = (
    <Section title="Text">
      <div className={`flex flex-col gap-[${p(6)}px]`}>
        <span className={`text-[${p(14)}px]`}>The page's own text</span>
        <Named name="muted">
          <span look="muted" className={`text-[${p(14)}px] ${own.muted}`}>
            Quieter text
          </span>
        </Named>
        <div className={`flex items-center gap-[${p(8)}px]`}>
          <div look="accent" className={`w-[${p(12)}px] h-[${p(12)}px] rounded-full shrink-0 ${own.accent}`} />
          <Name>accent</Name>
        </div>
      </div>
    </Section>
  )

  const card = (
    <Section title="Card">
      <Named name="card">
        <div look="card" className={`flex flex-col gap-[${p(4)}px] p-[${p(10)}px] w-[${p(240)}px] ${own.card}`}>
          <div className={`flex gap-[${p(10)}px] text-[${p(13)}px]`}>
            <span look="muted" className={own.muted}>
              Theme
            </span>
            <span>{app.frame.theme ? "The desktop's" : 'None: each element its own'}</span>
          </div>
          <div className={`flex gap-[${p(10)}px] text-[${p(13)}px]`}>
            <span look="muted" className={own.muted}>
              Roles
            </span>
            <span>{app.frame.theme ? `${Object.keys(app.frame.theme).length} given` : '21 in all'}</span>
          </div>
        </div>
      </Named>
    </Section>
  )

  const tiles = (
    <Section title="Tiles">
      <div className={`flex gap-[${p(8)}px]`}>
        {['One', 'Two', 'Three'].map((name) => (
          <div className={`flex flex-col items-center gap-[${p(4)}px]`}>
            <div
              look={name === lit ? 'tileLit' : 'tile'}
              className={`flex items-center justify-center w-[${p(64)}px] h-[${p(48)}px] text-[${p(13)}px] ${name === lit ? own.tileLit : own.tile}`}
              onClick={() => set({ tile: name })}
            >
              {name}
            </div>
            <Name>{name === lit ? 'tileLit' : 'tile'}</Name>
          </div>
        ))}
      </div>
    </Section>
  )

  const keyCap = (label, role, onTap) => (
    <div
      look={role}
      className={`flex items-center justify-center h-[${p(34)}px] ${label.length > 1 ? `w-[${p(48)}px]` : `w-[${p(32)}px]`} text-[${p(14)}px] ${own[role]}`}
      onClick={onTap}
    >
      {label}
    </div>
  )
  const keyboard = (
    <Section title="Keyboard">
      <div look="keyboard" className={`flex flex-col gap-[${p(6)}px] p-[${p(8)}px] w-[${scale > 1 ? 520 : 280}px] ${own.keyboard}`}>
        <div className={`flex gap-[${p(5)}px]`}>
          {keyCap('shift', 'keyMod')}
          {['q', 'w', 'e', 'r', 't'].map((letter) => keyCap(letter, letter === key ? 'keyLit' : 'key', () => set({ key: letter })))}
        </div>
      </div>
      <div className={`flex flex-wrap gap-x-[${p(10)}px] gap-y-[${p(4)}px]`}>
        <Name>keyboard</Name>
        <Name>keyMod: shift</Name>
        <Name>{`keyLit: ${key}`}</Name>
        <Name>key: the rest</Name>
      </div>
    </Section>
  )

  const left = [buttons, field, options, toggle]
  const right = [text, card, tiles, keyboard]
  // Clear of the glass's rounded corners (context.cornerRadius,
  // docs/scene-guide.md "Rounded corners"): the bar's ends in, and the page
  // stops short of the bottom corners.
  const r = (context && context.cornerRadius) || 0
  return (
    <div look="page" className={`flex flex-col w-full h-full ${own.page}`}>
      <div look="bar" className={`flex items-center justify-between gap-[${p(10)}px] h-[${p(48)}px] px-[${Math.max(p(16), Math.ceil(r * 0.6))}px] shrink-0 ${own.bar}`}>
        <span className={`text-[${p(17)}px] font-bold`}>Theme roles</span>
        {/* Where the bar has no room for it, the line goes over the page. */}
        {width >= 480 * scale ? (
          <span look="muted" className={`flex-1 min-w-0 truncate text-[${p(13)}px] ${own.muted}`}>
            Each role of the desktop's theme, by name
          </span>
        ) : null}
        <Name>page, bar</Name>
      </div>
      <div className={`flex-1 min-h-0 overflow-y-auto mb-[${Math.ceil(r * 0.35)}px]`}>
        {width >= 480 * scale ? null : (
          <div look="muted" className={`px-[${p(16)}px] pt-[${p(12)}px] text-[${p(13)}px] ${own.muted}`}>Each role of the desktop's theme, by name</div>
        )}
        {wide ? (
          <div className={`flex gap-[${p(28)}px] p-[${p(16)}px]`}>
            <div className={`flex flex-col gap-[${p(18)}px] flex-1 min-w-0`}>{left}</div>
            <div className={`flex flex-col gap-[${p(18)}px] flex-1 min-w-0`}>{right}</div>
          </div>
        ) : (
          <div className={`flex flex-col gap-[${p(18)}px] p-[${p(16)}px]`}>{left.concat(right)}</div>
        )}
      </div>
    </div>
  )
}
