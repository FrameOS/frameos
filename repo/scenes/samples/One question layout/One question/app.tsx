// The frame asks, and you say yes or no: one scene at a time, the likeliest
// first. It counts on the frame, in a field of its own on disk, which scenes
// are opened in which part of the day, and tells nobody.
//
// The question stands in for the scene list (docs/scene-layouts.md "A home of
// its own"). There is one thing to press, so the Action key is yes; an arrow
// comes here as `forward` / `back` before it moves the keys' ring, and asks
// the next one or the one before.
const listShows = (frame) => frame.systemScene === true && String(frame.sceneId || '').startsWith('system/sceneSwitcher')

// Night, morning, day, evening.
export const partOf = (hour) => (hour < 5 || hour >= 22 ? 0 : hour < 11 ? 1 : hour < 17 ? 2 : 3)
const GREETINGS = ['Good night', 'Good morning', 'Hello', 'Good evening']
const QUESTIONS = 6 // then the whole list

// What to ask, best first: how often a scene was opened in this part of the
// day, then at any time, then the favourites, then the list's own order.
export function ranked(scenes, habits, favourites, part) {
  const score = (scene, at) => {
    const seen = (habits.seen || {})[scene.id] || []
    const all = seen.reduce((sum, n) => sum + (n || 0), 0)
    return (seen[part] || 0) * 10000 + all * 100 + ((favourites || []).includes(scene.id) ? 50 : 0) - at / 1000
  }
  return scenes.map((scene, at) => ({ scene, score: score(scene, at) }))
    .sort((a, b) => b.score - a.score).map((entry) => entry.scene)
}

// The habits with one more opening of a scene in a part of the day. Counts
// are halved now and then, so a new habit is not years behind an old one, and
// a scene the frame no longer has is forgotten.
export function learned(habits, id, part, ids) {
  const seen = {}
  let most = 0
  for (const known of Object.keys(habits.seen || {})) {
    if (ids.includes(known)) seen[known] = [0, 1, 2, 3].map((p) => habits.seen[known][p] || 0)
  }
  seen[id] = seen[id] || [0, 0, 0, 0]
  seen[id][part]++
  for (const known of Object.keys(seen)) most = Math.max(most, ...seen[known])
  if (most > 40) for (const known of Object.keys(seen)) seen[known] = seen[known].map((n) => Math.floor(n / 2))
  return { last: id, seen }
}

const move = (app, by) => frameos.setState('asked', Math.max(0, Math.min(QUESTIONS, (Number(app.state.asked) || 0) + by)))

export function onEvent(app, context) {
  if (!listShows(app.frame) || app.state.all) return false
  // A swipe in from the left has no direction: it is the way out.
  const direction = context.payload.direction
  if (context.event === 'forward') move(app, 1)
  else if (direction) move(app, -1)
  else return false
  return true
}

export function get(app, context) {
  const frame = app.frame
  const scenes = frame.scenes || []
  const part = partOf(new Date().getHours())
  const habits = app.state.habits || {}
  if (!listShows(frame) || !scenes.length) {
    if (!frame.systemScene && frame.sceneId && frame.sceneId !== habits.last && scenes.some((scene) => scene.id === frame.sceneId)) {
      frameos.setState('habits', learned(habits, frame.sceneId, part, scenes.map((scene) => scene.id)))
    }
    if (app.state.asked) frameos.setState('asked', 0)
    if (app.state.all) frameos.setState('all', false)
    return <yield />
  }
  if (app.state.all) return <yield />

  const W = context.imageWidth ?? frame.width
  const H = context.imageHeight ?? frame.height
  const u = Math.max(Math.min(W, H) / 100, 3.2)
  const wide = W > H * 1.25
  const inset = Math.ceil((context.cornerRadius || 0) * 0.35)
  const pad = Math.max(Math.round(u * 8), inset)
  const dark = !frame.paper
  // Not the scene they just came from.
  const list = ranked(scenes, habits, frame.favourites, part).filter((scene) => scene.id !== habits.last || scenes.length === 1)
  const asked = Number(app.state.asked) || 0
  const last = asked >= Math.min(QUESTIONS, list.length)
  const scene = last ? null : list[asked]
  const name = String(app.state.name || '').trim()
  const words = scene ? `${scene.name}?` : 'See everything?'
  // As big as leaves it whole: three lines at most, no word broken.
  const room = W - 2 * pad - (wide ? Math.round(u * 46) : 0)
  let size = Math.round(u * 17)
  const heights = (texts) => frameos.measureText(texts, { className: `text-[${size}px] font-bold leading-none`, width: room })
  while (size > u * 7 && (heights([words])[0] > size * 3.5 || heights(words.split(' ')).some((h) => h > size * 1.5))) size -= 2
  const yes = () => (scene ? frameos.dispatch('setCurrentScene', { sceneId: scene.id }) : frameos.setState('all', true))
  const icon = scene && scene.icon ? (
    <svg viewBox="0 0 24 24" width={Math.round(u * 22)} height={Math.round(u * 22)}><path d={scene.icon} fill={dark ? '#ffffff' : '#000000'} /></svg>
  ) : null
  const button = `flex items-center justify-center h-[${Math.round(u * 17)}px] text-[${Math.round(u * 6)}px]`
  return (
    <div className={`flex flex-col w-full h-full px-[${pad}px] pt-[${pad}px] pb-[${pad}px] ${dark ? 'bg-black text-white' : 'bg-white text-black'}`}>
      <span className={`text-[${Math.round(u * 5)}px]`}>{`${GREETINGS[part]}${name ? `, ${name}` : ''}.`}</span>
      <div className={`flex flex-1 min-h-0 ${wide ? 'flex-row items-center' : 'flex-col justify-center'} gap-[${Math.round(u * 6)}px] pb-[${Math.round(u * 6)}px]`}>
        {icon}
        <div className={`${wide ? 'flex-1 min-w-0 ' : ''}text-[${size}px] font-bold leading-tight`}>{words}</div>
      </div>
      <div className={`flex ${wide ? 'flex-row' : 'flex-col'} gap-[${Math.round(u * 2)}px]`}>
        <div className={`${button} ${wide ? 'flex-1 ' : ''}font-bold ${dark ? 'bg-white text-black' : 'bg-black text-white'}`} onClick={yes}>Yes</div>
        {/* No onClick: a second stop of the keys' ring would make Action a
            choice of two. The arrows are this. */}
        <div className={`${button} ${wide ? 'flex-1' : ''}`} onPointerUp={() => (last ? frameos.setState('asked', 0) : move(app, 1))}>
          {last ? 'Ask me again' : 'Something else'}
        </div>
      </div>
    </div>
  )
}
