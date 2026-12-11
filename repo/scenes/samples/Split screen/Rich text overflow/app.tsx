// Text with caret styling, as big as it is written and no bigger than its
// canvas (a cell's, in a split): ^(64) is a size, ^(#FFFF00) a color,
// ^(ComicRelief-Bold.ttf) a font, ^(underline) / ^(no-underline) and
// ^(strikethrough) / ^(no-strikethrough) lines, ^(reset) the start again,
// and several go in one: ^(64,#FFFF00).

const SIZE = 32
const COLOR = '#8a0a0a'
const PAD = 10

type Run = { text: string; size: number; color: string; font: string; underline: boolean; strike: boolean }

// The text as runs of one style each, a line of the text a row of them.
function rows(raw: string): Run[][] {
  const out: Run[][] = [[]]
  let style = { size: SIZE, color: COLOR, font: '', underline: false, strike: false }
  for (const part of raw.split(/(\^\([^)]*\))/)) {
    const marker = /^\^\(([^)]*)\)$/.exec(part)
    if (marker) {
      for (const word of marker[1].split(',').map((w) => w.trim())) {
        if (/^#[0-9a-fA-F]{3,8}$/.test(word)) style = { ...style, color: word }
        else if (word !== '' && Number.isFinite(Number(word))) style = { ...style, size: Number(word) }
        else if (word === 'underline' || word === 'no-underline') style = { ...style, underline: word === 'underline' }
        else if (word === 'strikethrough' || word === 'no-strikethrough') style = { ...style, strike: word === 'strikethrough' }
        else if (word === 'reset') style = { ...style, size: SIZE, color: COLOR, underline: false, strike: false }
        else if (/^[\w .-]+\.ttf$/.test(word)) style = { ...style, font: word }
      }
      continue
    }
    part.split('\n').forEach((line, i) => {
      if (i > 0) out.push([])
      if (line) out[out.length - 1].push({ ...style, text: line })
    })
  }
  return out
}

// The rows at `k` of their sizes, centered.
function Words({ lines, k }: { lines: Run[][]; k: number }) {
  const px = (size: number) => Math.max(1, Math.floor(size * k))
  return (
    <div className={`text-center text-[${px(SIZE)}px] leading-[1.15] text-[${COLOR}]`}>
      {lines.map((line) => (
        <div>
          {line.length === 0
            ? '\xa0'
            : line.map((run) => (
                <span
                  className={`text-[${px(run.size)}px] text-[${run.color}] ${run.font ? `font-[${run.font}]` : ''} ${
                    run.underline ? 'underline' : ''
                  } ${run.strike ? 'line-through' : ''}`}
                >
                  {run.text}
                </span>
              ))}
        </div>
      ))}
    </div>
  )
}

export function get(app: FrameOSApp, context: FrameOSContext) {
  // Its own text (a scene that says one thing), else the scene's.
  const raw = String(app.config.text || app.state.text || '')
  const lines = rows(raw)
  const width = Math.max(1, (context.imageWidth || 800) - 2 * PAD)
  const height = Math.max(1, (context.imageHeight || 480) - 2 * PAD)

  // Every word on one line: sizes made smaller (never larger) until the
  // longest word fits the width, a letter taken for 0.62 of its size.
  let widest = 0
  for (const line of lines) {
    let word = 0
    for (const run of line) {
      run.text.split(/\s/).forEach((piece, i) => {
        if (i > 0) word = 0
        word += piece.length * run.size * 0.62
        widest = Math.max(widest, word)
      })
    }
  }
  let k = Math.min(1, width / Math.max(1, widest))
  // And until all of it fits the height, measured as it will be set: down in
  // steps to a size that fits, then back up between that and the step before.
  if (typeof frameos.measure === 'function') {
    // What it came to is kept: the same text in the same room is not
    // measured again at the next render.
    const room = `${width}x${height}:${raw}`
    const kept = frameos.recall('fit') as { room: string; k: number } | undefined
    const fits = (at: number) => frameos.measure(<Words lines={lines} k={at} />, { width }).height <= height
    if (kept && kept.room === room) k = kept.k
    else {
      if (!fits(k)) {
        let over = k
        while (k > 0.05 && !fits(k)) {
          over = k
          k *= 0.9
        }
        for (let i = 0; i < 4; i++) {
          const mid = (k + over) / 2
          if (fits(mid)) k = mid
          else over = mid
        }
      }
      frameos.remember('fit', { room, k })
    }
  } else {
    // A runtime before 2026.12.3 cannot measure: by the room the letters
    // take, roughly, with a good third of the canvas left for the lines' ends.
    let area = 0
    for (const line of lines) {
      for (const run of line) area += run.text.length * run.size * 0.55 * run.size * 1.15
      if (line.length === 0) area += width * SIZE * 1.15
    }
    k = Math.min(k, Math.sqrt((width * height * 0.62) / Math.max(1, area)))
  }
  return (
    <div className={`w-full h-full flex flex-col justify-center p-[${PAD}px] overflow-hidden`}>
      <Words lines={lines} k={k} />
    </div>
  )
}
