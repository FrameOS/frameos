// A few of the frame's scenes as big words, and nothing else: the home of
// somebody who uses five scenes, whatever else the frame holds. They are the
// scene list's favourites (`app.frame.favourites`), so picking them is what it
// is there: hold a tile. A scene gets the whole glass.
//
// The home stands in for the scene list (docs/scene-layouts.md "A home of its
// own"): no `<yield />`, so the keys walk these words. "Everything" is the list
// itself, whole, whose Close and Back go to the scene as they always do.
const listShows = (frame) => frame.systemScene === true && String(frame.sceneId || '').startsWith('system/sceneSwitcher')

// The words: the favourites the frame still has, in the order they were
// picked, else the first of its scenes.
export function shortlist(scenes, favourites, count) {
  const picked = (favourites || []).map((id) => scenes.find((scene) => scene.id === id)).filter(Boolean)
  return (picked.length ? picked : scenes).slice(0, count)
}

// The biggest size a name keeps to one line of its row at.
function sizeFor(name, room, tallest, smallest) {
  let size = tallest
  while (size > smallest && frameos.measureText([name], { className: `text-[${size}px] font-bold leading-none`, width: room })[0] > size * 1.5) size -= 2
  return size
}

export function get(app, context) {
  const frame = app.frame
  if (!listShows(frame) || !frame.scenes) {
    // The home starts at its words the next time.
    if (app.state.page) frameos.setState('page', '')
    return <yield />
  }
  if (app.state.page === 'all') return <yield />
  const W = context.imageWidth ?? frame.width
  const H = context.imageHeight ?? frame.height
  const u = Math.max(Math.min(W, H) / 100, 3.2)
  const inset = Math.ceil((context.cornerRadius || 0) * 0.35)
  const pad = Math.max(Math.round(u * 7), inset)
  const dark = !frame.paper
  const words = shortlist(frame.scenes, frame.favourites, Number(app.state.count) || 5)
  const foot = Math.round(u * 13)
  const row = Math.floor((H - foot - Math.round(u * 4) - inset) / Math.max(1, words.length))
  const tallest = Math.min(Math.round(row * 0.62), Math.round(u * 17))
  const low = typeof frame.batteryPercent === 'number' && frame.batteryPercent <= 15 && frame.batteryCharging !== true
  return (
    <div className={`flex flex-col w-full h-full pt-[${Math.round(u * 4) + inset}px] ${dark ? 'bg-black text-white' : 'bg-white text-black'}`}>
      {words.map((scene) => (
        <div key={scene.id} className={`flex items-center h-[${row}px] px-[${pad}px]`}
          onClick={() => frameos.dispatch('setCurrentScene', { sceneId: scene.id })}>
          <span className={`text-[${sizeFor(scene.name, W - 2 * pad, tallest, Math.round(u * 6))}px] font-bold leading-none truncate`}>{scene.name}</span>
        </div>
      ))}
      <div className="flex-1" />
      <div className={`flex items-center h-[${foot}px] px-[${pad}px] text-[${Math.round(u * 4)}px]`}
        onClick={() => frameos.setState('page', 'all')}>
        <span className="flex-1">Everything</span>
        {low ? <span className="font-bold">{`Battery ${frame.batteryPercent}%`}</span> : null}
      </div>
    </div>
  )
}
