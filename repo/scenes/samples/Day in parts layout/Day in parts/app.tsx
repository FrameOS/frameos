// The day in five parts, each with its scene: chosen once, and then the frame
// follows the day by itself. It turns to a part's scene once, when the part
// begins, so a scene opened by hand stays until the next one.
//
// The day stands in for the scene list (docs/scene-layouts.md "A home of its
// own"). What each part shows, and the part the frame last turned for, are
// kept on the frame in a field of the layout's own.
//
// A layout's clock never wakes an e-paper frame (scene_rhythm.nim): the turn
// comes with the first render in the new part, the scene's own next one.
const listShows = (frame) => frame.systemScene === true && String(frame.sceneId || '').startsWith('system/sceneSwitcher')
const on = (value) => value !== false && value !== 'false'

// The parts, when each begins, and the kinds of scene that suit it, for a
// frame nobody has set up yet.
export const PARTS = [
  { name: 'Morning', from: 6, kinds: ['Weather', 'Calendars & agendas', 'Transit'] },
  { name: 'Midday', from: 11, kinds: ['Calendars & agendas', 'Notes & tools', 'Home & dashboards'] },
  { name: 'Afternoon', from: 14, kinds: ['Notes & tools', 'Home & dashboards', 'Games'] },
  { name: 'Evening', from: 18, kinds: ['Photos', 'Games', 'Audio', 'AI sample images'] },
  { name: 'Night', from: 22, kinds: ['Clocks & time', 'Photos'] },
]
export const partAt = (hour) => {
  for (let i = PARTS.length - 1; i >= 0; i--) if (hour >= PARTS[i].from) return i
  return PARTS.length - 1 // after midnight it is still last night
}
// The day a part belongs to, so that the same part tomorrow is another one.
export const turnKey = (now) => {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (now.getHours() < PARTS[0].from ? 1 : 0))
  return `${day.getFullYear()}-${day.getMonth() + 1}-${day.getDate()} ${partAt(now.getHours())}`
}

// The scene of each part: the one picked, while the frame has it, else the
// first of a kind that suits and no other part took.
export function plan(scenes, picks) {
  const chosen = PARTS.map((_, i) => scenes.find((scene) => scene.id === (picks || [])[i]) || null)
  const taken = chosen.filter(Boolean).map((scene) => scene.id)
  return chosen.map((scene, i) => {
    if (scene) return scene
    const free = scenes.filter((s) => !taken.includes(s.id))
    const pool = free.length ? free : scenes
    const found = PARTS[i].kinds.map((kind) => pool.find((s) => s.category === kind)).find(Boolean) || pool[0] || null
    if (found) taken.push(found.id)
    return found
  })
}

const pad2 = (n) => String(n).padStart(2, '0')
let leaves = 1 // of the picker last drawn

function leafBy(app, by) {
  frameos.setState('leaf', Math.max(0, Math.min(leaves - 1, (Number(app.state.leaf) || 0) + by)))
}

export function onEvent(app, context) {
  const { direction, role } = context.payload
  // Only while a part is given its scene; an arrow pressed walks the names.
  if (!listShows(app.frame) || role || !(Number(app.state.pick) >= 0)) return false
  if (context.event === 'forward') leafBy(app, 1)
  else if (direction || Number(app.state.leaf) > 0) leafBy(app, -1)
  else frameos.setState('pick', -1)
  return true
}

const openPicker = (part) => {
  frameos.setState('leaf', 0)
  frameos.setState('pick', part)
}

export function get(app, context) {
  const frame = app.frame
  const scenes = frame.scenes || []
  const now = new Date()
  const day = app.state.day || {}
  const parts = plan(scenes, day.picks)
  const current = partAt(now.getHours())
  if (!listShows(frame) || !scenes.length) {
    if (Number(app.state.pick) >= 0) frameos.setState('pick', -1)
    if (app.state.all) frameos.setState('all', false)
    if (scenes.length && !frame.systemScene && !frame.typing) {
      const key = turnKey(now)
      if (day.turned !== key) {
        // The first time this is on the frame it only takes note of the part:
        // a layout just put on leaves the scene that shows alone.
        const first = !day.turned
        frameos.setState('day', { ...day, turned: key })
        const next = parts[current]
        if (!first && on(app.state.turn) && next && next.id !== frame.sceneId) {
          frameos.dispatch('setCurrentScene', { sceneId: next.id })
        }
      }
    }
    return <yield />
  }
  if (app.state.all) return <yield />

  const W = context.imageWidth ?? frame.width
  const H = context.imageHeight ?? frame.height
  const u = Math.max(Math.min(W, H) / 100, 3.2)
  const inset = Math.ceil((context.cornerRadius || 0) * 0.35)
  const pad = Math.max(Math.round(u * 7), inset)
  const ink = frame.paper ? '#000000' : '#ffffff'
  const look = frame.paper ? 'bg-white text-black' : 'bg-black text-white'
  const foot = Math.round(u * 13)
  const picking = Number(app.state.pick)

  if (picking >= 0 && picking < PARTS.length) {
    const row = Math.round(u * 11)
    const head = Math.round(u * 20)
    const fit = Math.max(1, Math.floor((H - head - foot - inset) / row))
    const names = scenes.slice().sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1))
    leaves = Math.ceil(names.length / fit)
    const leaf = Math.min(leaves - 1, Number(app.state.leaf) || 0)
    const choose = (id) => {
      const picks = PARTS.map((_, i) => (i === picking ? id : (parts[i] || {}).id || ''))
      frameos.setState('day', { ...day, picks })
      frameos.setState('pick', -1)
    }
    return (
      <div className={`flex flex-col w-full h-full px-[${pad}px] ${look}`}>
        <div className={`flex items-end h-[${head}px] pb-[${Math.round(u * 4)}px] text-[${Math.round(u * 7)}px] font-bold`}>{PARTS[picking].name}</div>
        {names.slice(leaf * fit, leaf * fit + fit).map((scene) => (
          <div key={scene.id} className={`flex items-center h-[${row}px] text-[${Math.round(u * 5)}px]`} onClick={() => choose(scene.id)}>
            <span className={`truncate ${parts[picking] && parts[picking].id === scene.id ? 'font-bold' : ''}`}>{scene.name}</span>
          </div>
        ))}
        <div className="flex-1" />
        <div className={`flex items-center h-[${foot}px] mb-[${inset}px] text-[${Math.round(u * 4)}px]`}>
          <div className="flex items-center h-full" onClick={() => (leaf > 0 ? leafBy(app, -1) : frameos.setState('pick', -1))}>{leaf > 0 ? 'Earlier' : 'Back'}</div>
          <div className="flex-1" />
          {leaf < leaves - 1 ? <div className="flex items-center h-full" onClick={() => leafBy(app, 1)}>More</div> : null}
        </div>
      </div>
    )
  }

  // The day as one line down the page, now taking the room of two parts.
  const room = H - foot - inset - Math.round(u * 5) - inset
  const small = Math.floor(room / (PARTS.length + 1.2))
  const big = room - small * (PARTS.length - 1)
  const rail = Math.round(u * 10)
  const thick = Math.max(2, Math.round(u * 0.5))
  return (
    <div className={`flex flex-col w-full h-full ${look} px-[${pad}px] pt-[${Math.round(u * 5) + inset}px]`}>
      {PARTS.map((part, i) => {
        const here = i === current
        const h = here ? big : small
        const r = Math.round(u * (here ? 3 : 1.6))
        const scene = parts[i]
        const from = i === 0 ? Math.round(h / 2) : 0
        const to = i === PARTS.length - 1 ? Math.round(h / 2) : h
        return (
          <div key={part.name} className={`flex items-center h-[${h}px]`} onClick={() => scene && frameos.dispatch('setCurrentScene', { sceneId: scene.id })}
            onLongPress={() => openPicker(i)}>
            <svg width={rail} height={h} viewBox={`0 0 ${rail} ${h}`}>
              <path d={`M${r + u * 3 - r} ${from}V${to}`} stroke={ink} strokeWidth={thick} fill="none" />
              <circle cx={u * 3} cy={h / 2} r={r} fill={i < current ? (frame.paper ? '#ffffff' : '#000000') : ink} stroke={ink} strokeWidth={thick} />
            </svg>
            <div className="flex flex-col flex-1 min-w-0">
              <span className={`text-[${Math.round(u * 3.6)}px]`}>{here ? `${part.name}, now` : `${part.name}, ${pad2(part.from)}:00`}</span>
              <span className={`text-[${Math.round(u * (here ? 9 : 5.4))}px] leading-tight ${here ? 'font-bold line-clamp-2' : 'truncate'}`}>{scene ? scene.name : ''}</span>
            </div>
          </div>
        )
      })}
      <div className="flex-1" />
      <div className={`flex items-center h-[${foot}px] mb-[${inset}px] text-[${Math.round(u * 4)}px]`}>
        <div className="flex items-center h-full" onClick={() => frameos.setState('all', true)}>Everything</div>
        <div className="flex-1" />
        <span className={`text-[${Math.round(u * 3.4)}px]`}>Hold to change</span>
      </div>
    </div>
  )
}
