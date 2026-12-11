// @name Wikimedia Commons
// A picture from Wikimedia Commons on the whole screen (today's Picture of
// the Day, this date's in an earlier year, or a random one), a new one at
// every render: the scene's interval, or a press of one of the frame's keys.
// Its caption is drawn over it: what it shows, then who made it and its
// licence, in a band along one edge.
import { get as pictureOf } from './wikicommons'

const FITS = ['cover', 'contain', 'stretch', 'center'] as const
const words = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '')
const color = (value, fallback: string) => (/^#[0-9a-f]{6}$/i.test(String(value)) ? String(value) : fallback)

// At most `max` characters, cut at a word, with an ellipsis.
function cut(text: string, max: number) {
  if (text.length <= max) return text
  const head = text.slice(0, max)
  const space = head.lastIndexOf(' ')
  return (space > max * 0.6 ? head.slice(0, space) : head).replace(/[\s,.;:]+$/, '') + '…'
}

// The caption over a picture of W x H. The description is cut to a few lines
// so the photo stays the picture, the type is sized for the panel, and on a
// round panel the words stay inside the circle. The band is see-through where
// the panel is fast and solid on e-paper, where a dithered shade would eat
// the letters.
function Caption({ meta, s, W, H, round, paper }) {
  const description = words(meta.description) || words(meta.title).replace(/^File:/, '').replace(/\.\w+$/, '')
  const credit = [words(meta.author) && `By ${words(meta.author)}`, words(meta.license)].filter(Boolean).join(' · ')
  if (!description && !credit) return null

  // The size asked for on a panel of 480 px or more; a smaller one gets less.
  const short = Math.min(W, H)
  const size = Math.max(11, Math.round((Number(s.metadataFontSize) || 22) * Math.min(1, short / 480)))
  const small = Math.max(10, Math.round(size * 0.8))
  const pad = Math.max(4, Math.round((Number(s.metadataPadding) || 12) * Math.min(1, short / 480)))

  // On a round panel the words go in the square inside the circle.
  const side = round ? Math.floor((short / 2 - 12) * Math.SQRT2) : 0
  const insetX = round ? Math.round((W - side) / 2) : pad
  const insetY = round ? Math.round((H - side) / 2) : pad
  const textW = round ? side : W - pad * 2

  // A band of at most about a quarter of the panel: one to three lines of
  // description and one of credit.
  const lineH = size * 1.3
  const lines = Math.max(1, Math.min(3, Math.floor((H * 0.28) / lineH) - (credit ? 1 : 0)))
  const perLine = Math.max(8, Math.floor(textW / (size * 0.5)))
  const shown = cut(description, lines * perLine)

  const vAlign = s.metadataVAlign
  const v = vAlign === 'top' ? 'justify-start' : vAlign === 'middle' ? 'justify-center' : 'justify-end'
  const align = s.metadataPosition === 'center' ? 'text-center' : s.metadataPosition === 'right' ? 'text-right' : 'text-left'
  const band = `bg-[${color(s.metadataBorderColor, '#000000')}]${paper ? '' : '/60'}`
  const top = vAlign === 'top' ? insetY : pad
  const bottom = vAlign === 'top' || vAlign === 'middle' ? pad : insetY
  return (
    <div className={`flex flex-col ${v} w-full h-full`}>
      <div className={`flex flex-col ${band} text-[${color(s.metadataFontColor, '#ffffff')}] ${align} pt-[${top}px] pb-[${bottom}px] px-[${insetX}px]`}>
        {shown ? <div className={`text-[${size}px] leading-snug line-clamp-${lines}`}>{shown}</div> : null}
        {credit ? <div className={`text-[${small}px] leading-snug truncate opacity-90`}>{credit}</div> : null}
      </div>
    </div>
  )
}

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const s = app.state
  // The catalog's Wikimedia Commons app in the scene's mode. It asks for the
  // panel's pixels (this app is told its canvas over the render scale), places
  // the picture as the scene's Image placement says and leaves what it knows
  // of it in the scene's state.
  const scale = app.frame.scale || 1
  const fit = FITS.find((name) => name === s.placement) ?? 'cover'
  const image = pictureOf(
    { config: { ...app.config, mode: String(s.mode ?? ''), metadataStateKey: 'wikimediaMetadata', fit }, frame: app.frame },
    { imageWidth: Math.round(W * scale), imageHeight: Math.round(H * scale) }
  )
  if (s.showMetadata === true || s.showMetadata === 'true') {
    const caption = Caption({ meta: app.state.wikimediaMetadata || {}, s, W, H, round: context.round === true, paper: app.frame.paper === true })
    if (caption) frameos.draw(image, caption)
  }
  return image
}

// Any key asks for another picture.
export function onEvent(app: FrameOSApp, context: FrameOSContext) {
  return context.event === 'button'
}
