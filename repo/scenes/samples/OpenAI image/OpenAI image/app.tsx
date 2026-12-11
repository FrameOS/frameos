// @name OpenAI image
// An image OpenAI makes from the scene's prompt, on the whole screen: a new
// one at every render (the scene's interval, or a press of one of the
// frame's keys). The prompt it was made from can show in a band over it.
import { get as imageOf } from './openaiImage'

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const s = app.state
  // The catalog's OpenAI image app with the scene's prompt: it fills the
  // canvas with the image and leaves the prompt OpenAI wrote for it in the
  // scene's state.
  const image = imageOf(
    { config: { ...app.config, prompt: String(s.prompt ?? ''), metadataStateKey: 'openaiImageMetadata', fit: 'cover' }, frame: app.frame },
    { imageWidth: W, imageHeight: H }
  )
  // Read again: s is the state as it was before the image app wrote it.
  const made = app.state.openaiImageMetadata || {}
  const text = String(made.generatedPrompt || made.prompt || '').replace(/\s+/g, ' ').trim()
  if (text && (s.showPrompt === true || s.showPrompt === 'true')) {
    const short = Math.min(W, H)
    const share = Math.min(1, short / 480)
    const size = Math.max(11, Math.round(22 * share))
    const pad = Math.max(4, Math.round(12 * share))
    // On a round panel the words keep to the square inside the circle.
    const side = context.round === true ? Math.floor((short / 2 - 12) * Math.SQRT2) : 0
    const insetX = side ? Math.round((W - side) / 2) : pad
    const insetY = side ? Math.round((H - side) / 2) : pad
    frameos.draw(image,
      <div className="w-full h-full flex flex-col justify-end">
        <div className={`${app.frame.paper ? 'bg-black' : 'bg-black/60'} text-white pt-[${pad}px] pb-[${insetY}px] px-[${insetX}px] text-[${size}px] leading-snug line-clamp-4`}>
          {text}
        </div>
      </div>)
  }
  return image
}

// Any key asks for another image.
export function onEvent(app: FrameOSApp, context: FrameOSContext) {
  return context.event === 'button'
}
