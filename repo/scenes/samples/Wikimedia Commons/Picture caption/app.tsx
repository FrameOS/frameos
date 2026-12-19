// The picture's caption: what it shows, then who made it and its licence, in
// a band along one edge. The description is cut to a few lines so the photo
// stays the picture, the type is sized for the panel (a .tsx app is told the
// canvas over the render scale), and on a round panel the words stay inside
// the circle. The band is see-through where the panel is fast and solid on
// e-paper, where a dithered shade would eat the letters.
const words = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '')

// At most `max` characters, cut at a word, with an ellipsis.
function cut(text, max) {
  if (text.length <= max) return text
  const head = text.slice(0, max)
  const space = head.lastIndexOf(' ')
  return (space > max * 0.6 ? head.slice(0, space) : head).replace(/[\s,.;:]+$/, '') + '…'
}

export function get(app, context) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const c = app.config
  const meta = app.state.wikimediaMetadata || {}
  const description = words(meta.description) || words(meta.title).replace(/^File:/, '').replace(/\.\w+$/, '')
  const credit = [words(meta.author) && `By ${words(meta.author)}`, words(meta.license)].filter(Boolean).join(' · ')
  if (!description && !credit) return <div className={`w-[${W}px] h-[${H}px]`} />

  // The size asked for on a panel of 480 px or more; a smaller one gets less.
  const short = Math.min(W, H)
  const size = Math.max(11, Math.round((Number(c.fontSize) || 22) * Math.min(1, short / 480)))
  const small = Math.max(10, Math.round(size * 0.8))
  const pad = Math.max(4, Math.round((Number(c.padding) || 12) * Math.min(1, short / 480)))

  // On a round panel the words go in the square inside the circle.
  const round = context.round === true
  const side = round ? Math.floor((short / 2 - 12) * Math.SQRT2) : 0
  // Clear of the glass's rounded corners (context.cornerRadius,
  // docs/scene-guide.md "Rounded corners"): the words of a band along the top
  // or the bottom edge sit in from its corners (its ends padded more would
  // leave a watch's caption too little room).
  const edge = c.vAlign === 'middle' ? pad : Math.max(pad, Math.ceil((context.cornerRadius || 0) * 0.35))
  const insetX = round ? Math.round((W - side) / 2) : edge
  const insetY = round ? Math.round((H - side) / 2) : edge
  const textW = round ? side : W - edge * 2

  // A band of at most about a quarter of the panel: one to three lines of
  // description and one of credit.
  const lineH = size * 1.3
  const lines = Math.max(1, Math.min(3, Math.floor((H * 0.28) / lineH) - (credit ? 1 : 0)))
  const perLine = Math.max(8, Math.floor(textW / (size * 0.5)))
  const shown = cut(description, lines * perLine)

  const v = c.vAlign === 'top' ? 'justify-start' : c.vAlign === 'middle' ? 'justify-center' : 'justify-end'
  const align = c.position === 'center' ? 'text-center' : c.position === 'right' ? 'text-right' : 'text-left'
  const band = app.frame.paper ? `bg-[${c.bandColor || '#000000'}]` : `bg-[${c.bandColor || '#000000'}]/60`
  const top = c.vAlign === 'top' ? insetY : pad
  const bottom = c.vAlign === 'top' || c.vAlign === 'middle' ? pad : insetY
  return (
    <div className={`flex flex-col ${v} w-[${W}px] h-[${H}px]`}>
      <div className={`flex flex-col ${band} text-[${c.fontColor || '#ffffff'}] ${align} pt-[${top}px] pb-[${bottom}px] px-[${insetX}px]`}>
        {shown ? <div className={`text-[${size}px] leading-snug line-clamp-${lines}`}>{shown}</div> : null}
        {credit ? <div className={`text-[${small}px] leading-snug truncate opacity-90`}>{credit}</div> : null}
      </div>
    </div>
  )
}
