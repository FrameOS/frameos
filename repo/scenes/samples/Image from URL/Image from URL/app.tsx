// @name Image from URL
// One picture from a web address on the whole screen, fetched again at every
// render: the scene's refresh interval, or a press of one of the frame's keys.
// A webcam's snapshot, a chart a server draws, a photo.

const FITS = ['cover', 'contain', 'stretch', 'center'] as const

// Black or white, whichever reads on the color behind it.
const inkOn = (color: string) => {
  const hex = /^#?([0-9a-f]{6})$/i.exec(String(color).trim())
  if (!hex) return '#000000'
  const n = parseInt(hex[1], 16)
  const light = 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)
  return light >= 140 ? '#000000' : '#ffffff'
}

// The address in a band at the picture's bottom left.
const Address = ({ text, size, width, paper }) => (
  <div className="w-full h-full flex flex-col justify-end items-start p-[12px]">
    <div className={`max-w-[${width}px] px-[8px] py-[3px] rounded-[6px] ${paper ? 'bg-black' : 'bg-black/60'}`}>
      <div className={`text-[${size}px] text-white truncate`}>{text}</div>
    </div>
  </div>
)

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context?.imageWidth ?? app.frame.width
  const H = context?.imageHeight ?? app.frame.height
  const url = String(app.state.url || '').trim()
  const size = Math.max(16, Math.min(28, Math.round(Math.min(W, H) / 14)))
  if (!url) {
    // No URL yet: ask for one instead of painting a download error.
    const background = /^#[0-9a-f]{6}$/i.test(String(app.state.backgroundColor)) ? String(app.state.backgroundColor) : '#ffffff'
    return (
      <div className={`w-full h-full flex items-center justify-center p-[24px] bg-[${background}] text-[${inkOn(background)}]`}>
        <div className={`text-[${size}px] text-center`}>No image URL yet. Add one in this scene's settings.</div>
      </div>
    )
  }
  // The scene's Scaling mode places the picture in the canvas, over the
  // scene's background color, and it is decoded straight into it.
  const fit = FITS.find((name) => name === app.state.scalingMode) ?? 'cover'
  const picture = frameos.fetchImage(url, { fit })
  if (!picture.image) throw new Error(`The picture did not load: ${picture.error || 'no picture came from that address'}`)
  if (app.state.showUrl === true || app.state.showUrl === 'true') {
    frameos.draw(picture.image, <Address text={url} size={Math.max(14, Math.round(size * 0.75))} width={W - 24} paper={app.frame.paper === true} />)
  }
  return picture.image
}

// Any key fetches the picture again.
export function onEvent(app: FrameOSApp, context: FrameOSContext) {
  return context.event === 'button'
}
