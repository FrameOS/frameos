// @name Slideshow with motion
// The pictures of a folder on the frame, one after another by name, each
// under a slow zoom and pan for as long as it shows. For LCD and HDMI
// frames: e-paper refreshes far too slowly for it.

const PICTURE = /\.(jpe?g|png|gif|bmp|webp|svg|qoi|ppm)$/i
// How far in the picture is at its closest.
const ZOOM = 1.45

// The picture in memory and the file it is. It goes when the interpreter
// does; which file this cycle shows is remembered apart from it.
let held: { file: string; picture: FrameOSImageRef } | null = null

const between = (value: number) => Math.min(1, Math.max(0, value))
// Slow at both ends.
const eased = (t: number) => t * t * (3 - 2 * t)
// There and back in one cycle.
const andBack = (t: number) => (t < 0.5 ? t * 2 : 2 - t * 2)

// 0 to 1 from whole numbers, the same for the same numbers.
function chance(...values: number[]): number {
  let h = 2166136261
  for (const value of values) {
    let rest = value
    for (let i = 0; i < 8; i++) {
      h = Math.imul(h ^ (rest % 256), 16777619) >>> 0
      rest = Math.floor(rest / 256)
    }
  }
  return (h & 0xffffff) / 0x1000000
}

// The part of the picture that shows at t, 0 to 1 through the cycle: the
// canvas's shape, never past the picture's edges, the whole picture's width
// or height at its widest.
function view(iw: number, ih: number, W: number, H: number, motion: string, t: number, cycle: number) {
  let w = iw
  let h = (iw * H) / W
  if (h > ih) {
    h = ih
    w = (ih * W) / H
  }
  const pans = motion === 'panLeftRight' || motion === 'panTopBottom'
  const zoom = pans ? ZOOM : 1 + (ZOOM - 1) * eased(motion === 'zoomIn' || motion === 'kenBurns' ? t : andBack(t))
  w /= zoom
  h /= zoom
  let fx = 0.5
  let fy = 0.5
  if (motion === 'panLeftRight') {
    fx = eased(andBack(t))
  } else if (motion === 'panTopBottom') {
    fy = eased(andBack(t))
  } else if (motion === 'kenBurns') {
    // From near one corner towards the one across, which ones by the picture
    // and the cycle.
    const corner = Math.floor(chance(iw, ih, cycle, 101) * 4) % 4
    const toX = corner % 2
    const toY = corner < 2 ? 0 : 1
    const offX = (chance(iw, ih, cycle, 7) - 0.5) * 0.3
    const offY = (chance(iw, ih, cycle, 13) - 0.5) * 0.3
    const fromX = between(1 - toX + offX)
    const fromY = between(1 - toY + offY)
    fx = fromX + (between(toX + offX) - fromX) * eased(t)
    fy = fromY + (between(toY + offY) - fromY) * eased(t)
  }
  return { x: (iw - w) * between(fx), y: (ih - h) * between(fy), w, h }
}

export function get(app: FrameOSApp, context: FrameOSContext) {
  const state = app.state
  const W = context.imageWidth || app.frame.width
  const H = context.imageHeight || app.frame.height
  const seconds = Number(state.cycleSeconds) > 0 ? Number(state.cycleSeconds) : 60
  const cycles = Date.now() / 1000 / seconds
  const cycle = Math.floor(cycles)
  // Still (no picture in the folder, or one that cannot be read): look again
  // at the next picture's time, in half a minute at most, not at the frame rate.
  const still = (message: string) => {
    frameos.setNextSleep(Math.min(30, Math.max(1, (cycle + 1 - cycles) * seconds)))
    return new Error(message)
  }

  // The folder as the asset calls take it: a path from the frame's assets
  // folder when it is in there, which every frame reads. Any other is a
  // whole path in the storage "files", the rest of a Raspberry Pi: a disk
  // mounted beside the assets folder, a share.
  const root = String(app.frame.assetsPath || '/srv/assets').replace(/\/+$/, '')
  const given = String(state.imageFolder ?? '').trim().replace(/\/+$/, '') || root
  const folder = given === root ? '' : given.startsWith(root + '/') ? given.slice(root.length + 1) : given
  const where = folder.startsWith('/') ? { storage: 'files' as const } : {}
  const search = String(state.search ?? '').trim()
  const asked = `${given}\n${search}`

  // One picture a cycle: the next by name after the one before, or where the
  // counter the scene keeps on disk says.
  let showing: any = frameos.recall('showing') || {}
  if (showing.cycle !== cycle || showing.asked !== asked) {
    let files = [folder]
    if (!PICTURE.test(folder)) {
      const from = folder ? folder.length + 1 : 0
      const query = search.toLowerCase()
      files = (frameos.listAssets(folder, where) || []).filter(
        (file) => PICTURE.test(file) && (!query || file.slice(from).toLowerCase().includes(query))
      )
      // By name whatever its case, as a file browser lists them.
      files.sort((a, b) => {
        const x = a.toLowerCase()
        const y = b.toLowerCase()
        return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0
      })
    }
    if (!files.length) {
      throw still(search ? `No images matching the search query "${search}" found in the folder: ${given}` : `No images found in the folder: ${given}`)
    }
    const at = showing.asked === asked ? files.indexOf(showing.file) : -1
    const index = (at >= 0 ? at + 1 : Math.max(0, Math.floor(Number(state.counter) || 0))) % files.length
    showing = { cycle, asked, file: files[index] }
    frameos.remember('showing', showing)
    frameos.setState('counter', (index + 1) % files.length)
  }

  const file: string = showing.file
  const path = file.startsWith('/') ? file : `${root}/${file}`
  if (showing.failed) throw still(`An error occurred while loading the image: ${path}`)
  if (!held || held.file !== file) {
    if (held) frameos.releaseImage(held.picture)
    held = null
    frameos.log(`Loading image: ${path}`)
    // Whole, in its own shape, as small as still covers the canvas at the
    // closest zoom: what the view below is cut from, frame after frame.
    const scale = app.frame.scale || 1
    const picture = frameos.loadAssetImage(file, {
      keep: true,
      whole: true,
      width: Math.ceil(W * scale * ZOOM),
      height: Math.ceil(H * scale * ZOOM),
      ...where,
    })
    if (!picture) {
      frameos.remember('showing', { ...showing, failed: true })
      throw still(`An error occurred while loading the image: ${path}`)
    }
    held = { file, picture }
  }

  // The view over the whole canvas, resampled from the picture.
  const picture = held.picture
  const part = view(picture.width, picture.height, W, H, String(state.motion || 'kenBurns'), cycles - cycle, cycle)
  return frameos.placeImage(null, picture, { part: [part.x, part.y, part.w, part.h] })
}
