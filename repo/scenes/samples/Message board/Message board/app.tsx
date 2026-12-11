// @name Message board
// The scene's message in big letters over a photo from Unsplash for its
// search term, and the time in the corner: white letters with a black line
// around them, which read on any photo. A new photo at every render (the
// scene's interval).
import { get as photoOf } from './unsplash'

const two = (n: number) => String(n).padStart(2, '0')

// The largest size, from the one asked for down, at which the message's rows
// fit the room it has: a long message gets smaller letters, never a cut.
function fitting(rows: string[], font: string, size: number, width: number, height: number) {
  for (let tries = 0; tries < 20 && size > 12; tries++) {
    const tall = frameos.measureText(rows, { className: `${font} text-[${size}px] leading-[1.2]`, width })
    if (tall.reduce((sum, row) => sum + row, 0) <= height) break
    size = Math.floor(size * 0.9)
  }
  return size
}

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const s = app.state
  // Sizes are for an 800x480 panel: any other gets the same share of its own,
  // so the message keeps its look on a watch and on a 13" e-paper. (The
  // scene's render scale is 1: these are the panel's pixels.)
  const share = Math.min(W / 800, H / 480)
  // On a round panel everything keeps to the square inside the circle.
  const inner = context.round === true ? Math.floor((Math.min(W, H) / 2 - 8) * Math.SQRT2) : 0
  const insetX = inner ? Math.round((W - inner) / 2) : 0
  const insetY = inner ? Math.round((H - inner) / 2) : 0
  const pad = Math.round(10 * Math.max(0.4, share))
  // The scene's font is a file of the frame's fonts folder.
  const file = String(s.font ?? '')
  const font = /^[\w .-]+$/.test(file) ? `font-[${file.replace(/ /g, '_')}]` : ''
  const rows = String(s.text ?? '').split('\n')
  const size = fitting(
    rows,
    font,
    Math.round((Number(s.fontSize) || 90) * Math.max(0.4, share)),
    W - 2 * (insetX + pad),
    H - 2 * (insetY + pad)
  )
  // The line around the letters: 4 px on an 800x480 panel around the message;
  // around the clock a 14th of its size (a line as thick as the digits'
  // strokes fills them in), and the clock never under 20 px for the same reason.
  const line = Math.max(2, Math.round(4 * share))
  const clock = Math.max(20, Math.round(24 * Math.max(0.75, share)))
  const corner = Math.round(16 * Math.max(0.75, share))
  const now = new Date()
  const words = (
    <div className="relative w-full h-full text-white stroke-black">
      <div className={`absolute inset-0 flex flex-col justify-center px-[${insetX + pad}px] py-[${insetY + pad}px]`}>
        <div className={`${font} text-center text-[${size}px] leading-[1.2] stroke-[${line}px]`}>
          {rows.map((row) => (
            <div>{row || '\xa0'}</div>
          ))}
        </div>
      </div>
      <div
        className={`absolute left-[${insetX + corner}px] top-[${insetY + corner}px] text-[${clock}px] leading-none stroke-[${Math.max(1, Math.round(clock / 14))}px]`}
      >
        {two(now.getHours())}:{two(now.getMinutes())}
      </div>
    </div>
  )

  // No key, or no photo today: a calm background the message reads on, and a
  // small line at the bottom (inside the circle on a round panel) saying why.
  // On e-paper the letters stand on black, where they read as solid white
  // (on white the line around them alone shows, and a small clock's fills in).
  const plain = (why: string) => {
    const note = Math.max(12, Math.round(Math.min(W, H) / 30))
    const ground = app.frame.paper === true ? 'bg-black text-white' : 'bg-gradient-to-b from-slate-600 to-slate-900 text-slate-200'
    return (
      <div className={`relative w-[${W}px] h-[${H}px] ${ground}`}>
        {words}
        <div
          className={`absolute inset-x-0 bottom-[${Math.round(H * (inner ? 0.15 : 0.04))}px] px-[${Math.round(W * (inner ? 0.22 : 0.05))}px] text-center text-[${note}px]`}
        >
          {why}
        </div>
      </div>
    )
  }
  if (!frameos.getSetting('unsplash', 'accessKey')) {
    frameos.log('No Unsplash API key: add one in the settings for a background photo.')
    return plain('No background photo: add an Unsplash API key in the settings.')
  }

  // The catalog's Unsplash app with the scene's search term. It asks for the
  // panel's pixels and fills the canvas with the photo; the words go over it.
  const scale = app.frame.scale || 1
  let image = null
  try {
    image = photoOf(
      { config: { ...app.config, search: String(s.background ?? ''), metadataStateKey: '', fit: 'cover' }, frame: app.frame },
      { imageWidth: Math.round(W * scale), imageHeight: Math.round(H * scale) }
    )
  } catch (e) {
    frameos.error(`Message board: ${e && e.message ? e.message : e}`)
    return plain('No background photo: Unsplash did not answer.')
  }
  frameos.draw(image, words)
  return image
}
