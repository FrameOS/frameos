// @name Unsplash image
// A random Unsplash photo for the scene's search term on the whole screen, a
// new one at every render: the scene's interval, or a press of one of the
// frame's keys. What the photo shows is in a band over it.
import { get as photoOf } from './unsplash'

const SIDE = { top: 'justify-start', middle: 'justify-center', bottom: 'justify-end' }
const ALIGN = { left: 'text-left', center: 'text-center', right: 'text-right' }
const color = (value, fallback: string) => (/^#[0-9a-f]{6}$/i.test(String(value)) ? String(value) : fallback)

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const s = app.state
  // The catalog's Unsplash app with the scene's search term. It asks for the
  // panel's pixels (this app is told its canvas over the render scale), fills
  // the canvas with the photo and leaves what it knows of it in the scene's
  // state.
  const scale = app.frame.scale || 1
  const image = photoOf(
    { config: { ...app.config, search: String(s.search ?? ''), metadataStateKey: 'unsplashMetadata', fit: 'cover' }, frame: app.frame },
    { imageWidth: Math.round(W * scale), imageHeight: Math.round(H * scale) }
  )
  // Read again: s is the state as it was before the Unsplash app wrote it.
  const about = app.state.unsplashMetadata || {}
  const text = String(about.description || about.altDescription || '').replace(/\s+/g, ' ').trim()
  if (text && (s.showMetadata === true || s.showMetadata === 'true')) {
    // The size asked for on a panel of 480 px or more; a smaller one gets less.
    const short = Math.min(W, H)
    const share = Math.min(1, short / 480)
    const size = Math.max(11, Math.round((Number(s.metadataFontSize) || 22) * share))
    const pad = Math.max(4, Math.round((Number(s.metadataPadding) || 12) * share))
    // On a round panel the words keep to the square inside the circle.
    const side = context.round === true ? Math.floor((short / 2 - 12) * Math.SQRT2) : 0
    const insetX = side ? Math.round((W - side) / 2) : pad
    const insetY = side ? Math.round((H - side) / 2) : pad
    const vAlign = s.metadataVAlign
    const top = vAlign === 'top' ? insetY : pad
    const bottom = vAlign === 'top' || vAlign === 'middle' ? pad : insetY
    // See-through where the panel is fast, solid on e-paper, where a dithered
    // shade would eat the letters.
    const band = `bg-[${color(s.metadataBorderColor, '#000000')}]${app.frame.paper ? '' : '/60'}`
    frameos.draw(image,
      <div className={`w-full h-full flex flex-col ${SIDE[vAlign] ?? SIDE.bottom}`}>
        <div className={`${band} text-[${color(s.metadataFontColor, '#ffffff')}] ${ALIGN[s.metadataPosition] ?? ALIGN.left} pt-[${top}px] pb-[${bottom}px] px-[${insetX}px] text-[${size}px] leading-snug line-clamp-3`}>
          {text}
        </div>
      </div>)
  }
  return image
}

// Any key asks for another photo.
export function onEvent(app: FrameOSApp, context: FrameOSContext) {
  return context.event === 'button'
}
