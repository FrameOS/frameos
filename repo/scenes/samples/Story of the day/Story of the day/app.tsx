// Story of the day: a story told one illustrated chapter a day. Each day's
// chapter carries on from a running summary of the ones before it, and when a
// story reaches its last chapter, the next day starts a new one. Needs an
// OpenAI API key.
import { page, palette } from './page'
import { boxed, apiKey, askJson, paint, pictureFor, readRecord, sizeFor, dayKey } from './ai'

const SYSTEM = `You write a serialized story for a picture frame on someone's wall: one short chapter a day.
Write warm, vivid, well-paced prose for adults and children alike, with a small hook at the end of each chapter.
Keep the cast, places and facts consistent with the summary of the story so far. Never use real people.
Answer JSON only:
{"storyTitle": "the story's title (keep it once set)", "chapterTitle": "this chapter's title, at most 5 words",
"text": "the chapter, 110 to 140 words, in two or three short paragraphs separated by blank lines",
"summary": "the whole story so far, this chapter included, in at most 120 words",
"illustration": "a prompt for this chapter's illustration, 40 to 70 words: the scene, the characters' look, the light. No text."}`

const STYLES: Record<string, string> = {
  storybook: 'a classic storybook illustration in ink and watercolor',
  gouache: 'a rich gouache painting like a modern picture book',
  engraving: 'a Victorian engraving, finely cross-hatched',
  anime: 'a soft hand-painted animation background with characters',
}

// The day's picture in its place on the canvas (`box`), made if there is none yet.
function picture(app: FrameOSApp, box: number[]) {
  const now = new Date()
  return pictureFor(app, 'chapter', dayKey(now), 'ai-scenes/story-of-the-day', box, (path) => {
    const key = apiKey()
    const before = readRecord(app.state.chapter)
    const last = before && before.text && before.text.chapter ? before.text : null
    const total = Math.max(3, Math.min(30, Number(app.state.chapters) || 7))
    const fresh = !last || last.chapter >= (last.total || total)
    const chapter = fresh ? 1 : last.chapter + 1
    const genre = String(app.state.genre || 'a cozy mystery')
    const hero = String(app.state.hero || '').trim()
    const ask = fresh
      ? `Begin a new story: ${genre}${hero ? `, about ${hero}` : ''}. This is chapter 1 of ${total}. Invent a title.`
      : `Continue "${last.storyTitle}" (${genre}). The story so far: ${last.summary}\n\nWrite chapter ${chapter} of ${total}.` +
        (chapter === total ? ' It is the last chapter: bring the story to a satisfying end.' : '')
    const written = askJson(key, String(app.state.textModel || 'gpt-6.1-terra'), SYSTEM, ask)
    const style = STYLES[String(app.state.illustration)] || STYLES.storybook
    const [width, height] = [box[2], box[3]]
    const model = String(app.state.imageModel || 'gpt-image-2')
    paint(key, model, `${written.illustration}\n\nDrawn as ${style}. No text or lettering.`, sizeFor(model, width, height, app.frame.embedded), path, app.frame.embedded)
    return {
      storyTitle: String(written.storyTitle || (last && !fresh ? last.storyTitle : 'A story')),
      chapterTitle: String(written.chapterTitle || ''),
      text: String(written.text || ''),
      summary: String(written.summary || ''),
      chapter,
      total,
    }
  })
}

// What the scene shows before there is a key, on the whole panel (the scene
// draws no picture and no page until there is one): the story's book, the
// scene's name and where the key goes, in the middle of the panel and of the
// circle on a round one. Black on white on e-paper and in greys.
function plate(app: FrameOSApp, W: number, H: number) {
  const paper = app.frame.paper === true || app.frame.color === false
  // A unit from the panel: its width, or its height on a wide strip.
  const u = Math.min(W / 100, H / 55)
  const title = Math.round(Math.max(18, Math.min(80, u * 6.5)))
  const line = Math.round(Math.max(13, Math.min(44, u * 3.8)))
  const icon = Math.round(Math.max(36, Math.min(200, u * 17)))
  const room = Math.round(Math.min(W - u * 12, app.frame.round === true ? Math.min(W, H) * 0.7 : W))
  return (
    <div className={`flex flex-col items-center justify-center w-[${W}px] h-[${H}px] bg-[${paper ? '#ffffff' : '#f6f0e4'}]`}>
      <svg viewBox="0 0 24 24" width={icon} height={icon}>
        <path d="M18,22A2,2 0 0,0 20,20V4C20,2.89 19.1,2 18,2H12V9L9.5,7.5L7,9V2H6A2,2 0 0,0 4,4V20A2,2 0 0,0 6,22H18Z" fill={paper ? '#000000' : '#b49a74'} />
      </svg>
      <div className={`font-[Cormorant_Garamond] font-bold text-[${title}px] leading-tight text-center text-[${paper ? '#000000' : '#2a2118'}] mt-[${Math.round(u * 3)}px] max-w-[${room}px]`}>Story of the day</div>
      <div className={`font-[Cormorant_Garamond] text-[${line}px] leading-snug text-center text-[${paper ? '#000000' : '#4a3d2e'}] mt-[${Math.round(u * 1.6)}px] max-w-[${room}px]`}>Add an OpenAI API key in Settings.</div>
    </div>
  )
}

// The picture over the page on a tall panel, beside it on a wide one, in equal halves. The picture is decoded straight into its
// part of the canvas, and the page is drawn on the same canvas beside it.
export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  if (!frameos.getSetting('openAI', 'apiKey')) return plate(app, W, H)
  const tall = H > W
  const first = tall ? Math.round(H / 2) : Math.round(W * 1 / 2)
  const box = tall ? [0, 0, W, first] : [0, 0, first, H]
  const [x, y, w, h] = tall ? [0, first, W, H - first] : [first, 0, W - first, H]
  let image = null
  let why = ''
  try {
    image = picture(app, box)
  } catch (e) {
    why = e && e.message ? e.message : String(e)
    frameos.log(`Story of the day: ${why}`)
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
