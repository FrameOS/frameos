// @name MiniGPT
// The scene's prompt, asked of OpenAI at every render, and the answer under
// it as plain text; the date in the corner says when it was asked.
import { get as ask } from './openaiText'

const SYSTEM = "You're a smart e-ink frame running FrameOS. Reply with plain text only. Space is very limited."
const pad = (n: number) => String(n).padStart(2, '0')

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context?.imageWidth ?? app.frame.width
  const H = context?.imageHeight ?? app.frame.height
  const prompt = String(app.state.prompt || '')
  // An error is the reply: the frame says what is wrong where the answer goes.
  const reply = ask({ config: { system: SYSTEM, user: prompt, model: String(app.state.model || 'gpt-6.1-terra') } })
  // 32 px, as on a 480 px panel, and the same share of a smaller one, so the
  // prompt, the answer and the date under them fit a watch; a round panel's
  // text keeps to the square inside its circle. A bigger panel gets bigger
  // text from the frame's render scale.
  const side = Math.min(W, H) * (context?.round ? 0.7 : 1)
  const size = Math.max(14, Math.min(32, Math.round(side / 15)))
  const line = Math.round(size * 1.2)
  const now = new Date(Date.now())
  const lines = `> ${prompt}\n\n${reply}`.split('\n')
  return (
    <div className={`relative w-full h-full flex flex-col bg-white text-black p-[10px] text-[${size}px] leading-[${line}px] overflow-hidden`}>
      {lines.map((text) => (text ? <span className="break-words">{text}</span> : <div className={`h-[${line}px] shrink-0`} />))}
      <span className="absolute right-[10px] bottom-[10px] px-[4px] bg-white">
        {`${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`}
      </span>
    </div>
  )
}
