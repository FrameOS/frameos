// Word of the day: a real word worth knowing, its sound, meaning and origin
// and a sentence using it, with an illustration of it. It remembers the last
// sixty words so as not to come back to them. Needs an OpenAI API key.
import { page, palette } from './page'
import { boxed, apiKey, askJson, paint, pictureFor, readRecord, sizeFor, dayKey } from './ai'

const KINDS: Record<string, string> = {
  delightful: 'a delightful, little-known word with a story behind it',
  useful: 'an uncommon but useful word that would make everyday speech more precise',
  untranslatable: 'a word from another language with no single English equivalent',
  old: 'a lovely old English word that has fallen out of use',
}

const SYSTEM = `You choose a word of the day for a picture frame on someone's wall. The word must be real and
its meaning and origin accurate. Answer JSON only:
{"word": "the word", "pronunciation": "a plain respelling with the stressed syllable in capitals, like ah-PRISS-ih-tee", "partOfSpeech": "noun, verb, ...",
"language": "the language it is from, if not English, else empty",
"definition": "a clear definition, at most 25 words", "origin": "where it comes from, at most 25 words",
"example": "a natural sentence using it, at most 22 words",
"illustration": "a prompt for a charming illustration of the word's meaning, 30 to 60 words, no text"}`

// The day's picture in its place on the canvas (`box`), made if there is none yet.
function picture(app: FrameOSApp, box: number[]) {
  return pictureFor(app, 'word', dayKey(new Date()), 'ai-scenes/word-of-the-day', box, (path) => {
    const key = apiKey()
    const before = readRecord(app.state.word)
    const recent: string[] = before && before.text && Array.isArray(before.text.recent) ? before.text.recent : []
    const kind = KINDS[String(app.state.kind)] || KINDS.delightful
    const chosen = askJson(
      key,
      String(app.state.textModel || 'gpt-6.1-terra'),
      SYSTEM,
      `Choose ${kind}.${recent.length ? ` Not one of these, used lately: ${recent.join(', ')}.` : ''}`,
    )
    const [width, height] = [box[2], box[3]]
    const model = String(app.state.imageModel || 'gpt-image-2')
    paint(key, model, `${chosen.illustration}\n\nA warm, witty editorial illustration with a little texture. No text or letters.`, sizeFor(model, width, height, app.frame.embedded), path, app.frame.embedded)
    const word = String(chosen.word || '')
    return {
      word,
      pronunciation: String(chosen.pronunciation || ''),
      partOfSpeech: String(chosen.partOfSpeech || ''),
      language: String(chosen.language || ''),
      definition: String(chosen.definition || ''),
      origin: String(chosen.origin || ''),
      example: String(chosen.example || ''),
      recent: [word].concat(recent).slice(0, 60),
    }
  })
}

// What the scene shows before there is a key, on the whole panel (the scene
// draws no illustration and no entry until there is one): the dictionary's
// "Aa", the scene's name and where the key goes, in the middle of the panel
// and of the circle on a round one. Black on white on e-paper and in greys,
// the "Aa" red on a colour e-paper.
function plate(app: FrameOSApp, W: number, H: number) {
  // A unit from the panel: its width, or its height on a wide strip.
  const u = Math.min(W / 100, H / 55)
  const title = Math.round(Math.max(18, Math.min(80, u * 6.5)))
  const line = Math.round(Math.max(13, Math.min(44, u * 3.8)))
  const icon = Math.round(Math.max(36, Math.min(200, u * 17)))
  const room = Math.round(Math.min(W - u * 12, app.frame.round === true ? Math.min(W, H) * 0.7 : W))
  const mono = app.frame.color === false
  const paper = app.frame.paper === true
  const ink = mono || paper ? '#000000' : '#1e2a3a'
  return (
    <div className={`flex flex-col items-center justify-center w-[${W}px] h-[${H}px] bg-[${mono || paper ? '#ffffff' : '#fdfbf6'}]`}>
      <div className={`font-[Cormorant_Garamond] font-bold text-[${icon}px] leading-none text-[${mono ? '#000000' : paper ? '#c00000' : '#b4552d'}]`}>Aa</div>
      <div className={`font-[Cormorant_Garamond] font-bold text-[${title}px] leading-tight text-center text-[${ink}] mt-[${Math.round(u * 2)}px] max-w-[${room}px]`}>Word of the day</div>
      <div className={`font-[FiraGO] text-[${line}px] leading-snug text-center text-[${mono || paper ? '#000000' : '#3c4652'}] mt-[${Math.round(u * 1.6)}px] max-w-[${room}px]`}>Add an OpenAI API key in Settings.</div>
    </div>
  )
}

// The picture over the page on a tall panel, beside it on a wide one, the picture two fifths of the width. The picture is decoded straight into its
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
    frameos.log(`Word of the day: ${why}`)
  }
  // Without a picture its place says why, in the page's own colors.
  const c = palette(app)
  const size = Math.round(Math.max(12, Math.min(28, Math.min(box[2], box[3]) / 16)))
  const all = (
    <div className="relative w-full h-full">
      {image ? null : (
        <div className={`absolute left-0 top-0 w-[${box[2]}px] h-[${box[3]}px] flex items-center justify-center text-center bg-[${c.paper}] text-[${c.soft}] p-[${size}px] text-[${size}px] leading-snug`}>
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
