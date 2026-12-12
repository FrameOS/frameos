// A small card over the painted weather: where, the weather it was painted
// in, and the style it was painted as. Until there is a picture (no key yet,
// or the painting failed) it is the one message on the panel instead, on a
// page of its own over the frame's error picture, so it is said once.
import { readRecord } from './record'

const NO_KEY = 'Add an OpenAI API key in Settings.'

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const record = readRecord(app.state.painting)
  const text = record && !record.error ? record.text : null
  const u = Math.min(W, H) / 100
  const pad = Math.round(u * 4)
  const big = Math.max(16, Math.round(u * 5.2))
  const small = Math.max(12, Math.round(u * 2.7))
  // Solid black and white where see-through shades only dither: e-paper,
  // and any panel without color.
  const solid = app.frame.paper || app.frame.color === false
  const cardBg = solid ? 'bg-[#000000]' : 'bg-[#1c2230]'
  const soft = solid ? 'text-white' : 'text-white/85'
  const softer = solid ? 'text-white' : 'text-white/70'

  if (!text) {
    const d = context.round === true ? Math.min(W, H) * 0.7 : W * 0.86
    return (
      <div className={`flex flex-col w-full h-full items-center justify-center text-center bg-white text-black`}>
        <div className={`flex flex-col items-center w-[${Math.round(d)}px] gap-[${Math.round(u * 2)}px]`}>
          <div className={`font-[FiraGO] font-semibold text-[${Math.max(18, Math.round(u * 6))}px] leading-tight`}>The weather is being painted</div>
          <div className={`font-[FiraGO] text-[${Math.max(14, Math.round(u * 4))}px] leading-snug`}>
            {record && record.error ? record.error : NO_KEY}
          </div>
        </div>
      </div>
    )
  }

  // A round panel shows only the circle inside its square: the card goes
  // centred in the arc at the bottom, as wide as the circle is at its foot.
  if (context.round === true) {
    const d = Math.min(W, H)
    const foot = d * 0.36
    const width = Math.round(2 * Math.sqrt((d / 2) ** 2 - foot ** 2) - 24)
    const roundSmall = Math.max(14, Math.round(d * 0.03))
    return (
      <div className={`flex flex-col w-full h-full items-center justify-end pb-[${Math.round(H / 2 - foot)}px]`}>
        <div className={`flex flex-col items-center text-center w-[${width}px] ${cardBg} rounded-[${Math.round(d * 0.04)}px] px-[${Math.round(d * 0.03)}px] py-[${Math.round(d * 0.022)}px]`}>
          <div className={`font-[FiraGO] font-semibold text-[${Math.round(d * 0.055)}px] leading-none text-white`}>{`${text.place} · ${text.temperature}°`}</div>
          <div className={`font-[FiraGO] text-[${roundSmall}px] leading-snug ${soft} mt-[${Math.round(d * 0.012)}px]`}>
            {`${text.words.charAt(0).toUpperCase() + text.words.slice(1)}, painted at ${text.painted}`}
          </div>
          <div className={`font-[FiraGO] text-[${roundSmall}px] ${softer}`}>{`Painted as: ${text.style}`}</div>
        </div>
      </div>
    )
  }
  return (
    <div className={`flex w-full h-full items-end p-[${pad}px]`}>
      <div className={`flex flex-col ${cardBg} rounded-[${Math.round(u * 1.6)}px] px-[${Math.round(u * 3)}px] py-[${Math.round(u * 2)}px] max-w-full`}>
        <div className={`font-[FiraGO] font-semibold text-[${big}px] leading-none text-white`}>{`${text.place} · ${text.temperature}°`}</div>
        <div className={`font-[FiraGO] text-[${small}px] ${soft} mt-[${Math.round(u * 1)}px]`}>
          {`${text.words.charAt(0).toUpperCase() + text.words.slice(1)}, painted at ${text.painted}`}
        </div>
        <div className={`font-[FiraGO] text-[${small}px] ${softer}`}>{`Painted as: ${text.style}`}</div>
      </div>
    </div>
  )
}
