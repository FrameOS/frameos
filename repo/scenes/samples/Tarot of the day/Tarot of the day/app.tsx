// Tarot of the day: a card drawn each morning from the 78, upright or
// reversed, painted fresh in the deck style you pick, with a short reading.
// For fun. Needs an OpenAI API key.
import { page, palette } from './page'
import { boxed, apiKey, askJson, paint, pictureFor, sizeFor, dayKey } from './ai'

const MAJOR = 'The Fool,The Magician,The High Priestess,The Empress,The Emperor,The Hierophant,The Lovers,The Chariot,Strength,The Hermit,Wheel of Fortune,Justice,The Hanged Man,Death,Temperance,The Devil,The Tower,The Star,The Moon,The Sun,Judgement,The World'.split(',')
const RANKS = 'Ace,Two,Three,Four,Five,Six,Seven,Eight,Nine,Ten,Page,Knight,Queen,King'.split(',')
const SUITS = 'Wands,Cups,Swords,Pentacles'.split(',')

function cardOf(index: number) {
  if (index < 22) return MAJOR[index]
  const i = index - 22
  return `${RANKS[i % 14]} of ${SUITS[Math.floor(i / 14)]}`
}

// The same card all day, a different one each day.
function draw(day: string) {
  let h = 2166136261
  for (let i = 0; i < day.length; i++) h = Math.imul(h ^ day.charCodeAt(i), 16777619) >>> 0
  return { card: cardOf(h % 78), reversed: ((h >>> 8) & 3) === 0 }
}

const DECKS: Record<string, string> = {
  nouveau: 'an Art Nouveau tarot card, flowing lines, muted gold, sage and rose, an ornate border',
  marseille: 'a Tarot de Marseille woodcut, flat primary colors, bold black outlines',
  celestial: 'a celestial tarot card, gold leaf on deep midnight blue, stars and fine linework',
  botanical: 'a botanical watercolor tarot card, plants and creatures, soft paper texture',
}

const SYSTEM = `You read one tarot card a day for someone who keeps a picture frame on their wall.
Be warm, playful and encouraging, practical rather than fatalistic, and never about health, money decisions or
predictions of harm. Answer JSON only:
{"keywords": ["three single words for the card's meaning"], "reading": "the reading, 60 to 85 words",
"art": "a prompt for the card's illustration, 40 to 70 words: its traditional symbols and figures, no text"}`

// The day's picture in its place on the canvas (`box`), made if there is none yet.
function picture(app: FrameOSApp, box: number[]) {
  const today = dayKey(new Date())
  return pictureFor(app, 'reading', today, 'ai-scenes/tarot-of-the-day', box, (path) => {
    const key = apiKey()
    const { card, reversed } = draw(today)
    const focus = String(app.state.focus || 'the day ahead')
    const reading = askJson(key, String(app.state.textModel || 'gpt-6.1-terra'), SYSTEM, `The card is ${card}${reversed ? ', reversed' : ''}. Focus the reading on ${focus}.`)
    const deck = DECKS[String(app.state.deck)] || DECKS.nouveau
    const [width, height] = [box[2], box[3]]
    const model = String(app.state.imageModel || 'gpt-image-2')
    const art = `${reading.art}\n\nThe card ${card}${reversed ? ' (the figure need not be upside down)' : ''}, painted as ${deck}. Fill the whole picture with the card's art; no title, numbers, letters or text.`
    paint(key, model, art, sizeFor(model, width, height, app.frame.embedded), path, app.frame.embedded)
    return {
      card,
      reversed,
      keywords: Array.isArray(reading.keywords) ? reading.keywords.slice(0, 3).map(String) : [],
      reading: String(reading.reading || ''),
    }
  })
}

// What the scene shows before there is a key, on the whole panel (the scene
// draws no card and no reading until there is one): a star, the scene's name
// and where the key goes, in the middle of the panel and of the circle on a
// round one. Gold on midnight; on a colour e-paper white and yellow on black,
// and black on white in greys.
function plate(app: FrameOSApp, W: number, H: number) {
  // A unit from the panel: its width, or its height on a wide strip.
  const u = Math.min(W / 100, H / 55)
  const title = Math.round(Math.max(18, Math.min(80, u * 6.5)))
  const line = Math.round(Math.max(13, Math.min(44, u * 3.8)))
  const icon = Math.round(Math.max(36, Math.min(200, u * 17)))
  const room = Math.round(Math.min(W - u * 12, app.frame.round === true ? Math.min(W, H) * 0.7 : W))
  const mono = app.frame.color === false
  const paper = app.frame.paper === true
  const ground = mono ? '#ffffff' : paper ? '#000000' : '#141433'
  const gold = mono ? '#000000' : paper ? '#ffd800' : '#e8c872'
  const words = mono ? '#000000' : paper ? '#ffffff' : '#d6d3ee'
  return (
    <div className={`flex flex-col items-center justify-center w-[${W}px] h-[${H}px] bg-[${ground}]`}>
      <svg viewBox="0 0 24 24" width={icon} height={icon}>
        <path d="M12,1L9,9L1,12L9,15L12,23L15,15L23,12L15,9L12,1Z" fill={gold} />
      </svg>
      <div className={`font-[Cormorant_Garamond] font-bold text-[${title}px] leading-tight text-center text-[${gold}] mt-[${Math.round(u * 3)}px] max-w-[${room}px]`}>Tarot of the day</div>
      <div className={`font-[PT_Sans] text-[${line}px] leading-snug text-center text-[${words}] mt-[${Math.round(u * 1.6)}px] max-w-[${room}px]`}>Add an OpenAI API key in Settings.</div>
    </div>
  )
}

// The picture over the page on a tall panel, beside it on a wide one, the card two fifths of the width. The picture is decoded straight into its
// part of the canvas, and the page is drawn on the same canvas beside it.
export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  if (!frameos.getSetting('openAI', 'apiKey')) return plate(app, W, H)
  const tall = H > W
  const first = tall ? Math.round(H / 2) : Math.round(W * 2 / 5)
  const box = tall ? [0, 0, W, first] : [0, 0, first, H]
  const [x, y, w, h] = tall ? [0, first, W, H - first] : [first, 0, W - first, H]
  let image = null
  let why = ''
  try {
    image = picture(app, box)
  } catch (e) {
    why = e && e.message ? e.message : String(e)
    frameos.log(`Tarot of the day: ${why}`)
  }
  // Without a picture its place says why, in the page's own colors.
  const c = palette(app)
  const size = Math.round(Math.max(12, Math.min(28, Math.min(box[2], box[3]) / 16)))
  const all = (
    <div className="relative w-full h-full">
      {image ? null : (
        <div className={`absolute left-0 top-0 w-[${box[2]}px] h-[${box[3]}px] flex items-center justify-center text-center bg-[${c.night}] text-[${c.soft}] p-[${size}px] text-[${size}px] leading-snug`}>
          {why}
        </div>
      )}
      {image && !boxed() ? <img className={`absolute left-0 top-0 w-[${box[2]}px] h-[${box[3]}px] object-cover`} src={image} /> : null}
      <div className={`absolute left-[${x}px] top-[${y}px] w-[${w}px] h-[${h}px]`}>{page(app, w, h)}</div>
    </div>
  )
  // The picture is the canvas with it there, and the rest is drawn over it; a
  // runtime before 2026.12.3 gets the picture as an <img> of the page.
  if (!image || !boxed()) return all
  frameos.draw(image, all)
  return image
}
