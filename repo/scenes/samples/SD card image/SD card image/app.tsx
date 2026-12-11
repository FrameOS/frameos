// @name SD card image
// A slideshow of the pictures in a folder of the frame (its SD card, its
// disk): one picture a render, the next one at the scene's interval or at a
// press of one of the frame's keys, by name or at random.

const FITS = ['cover', 'contain', 'stretch', 'center'] as const
const PICTURE = /\.(jpe?g|png|gif|bmp|webp|svg|qoi|ppm)$/i

// By name whatever its case, as a file browser lists them.
const byName = (a: string, b: string) => {
  const x = a.toLowerCase()
  const y = b.toLowerCase()
  return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0
}

// The list dealt out by a number: the same order for the same number, and
// every picture once before any comes again.
function dealt(list: string[], seed: number): string[] {
  const out = list.slice()
  let a = seed >>> 0
  for (let i = out.length - 1; i > 0; i--) {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), a | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    const j = ((t ^ (t >>> 14)) >>> 0) % (i + 1)
    const swap = out[i]
    out[i] = out[j]
    out[j] = swap
  }
  return out
}

// The picture's name at its bottom left, white with a black line around it.
const Caption = ({ text }) => (
  <div className="w-full h-full flex flex-col justify-end items-start p-[12px]">
    <div className="text-[22px] leading-[1.2] text-white stroke-2 stroke-black">{text}</div>
  </div>
)

export function get(app: FrameOSApp, context: FrameOSContext) {
  const state = app.state
  // The folder (or one picture) as the asset calls take it: a path from the
  // frame's assets folder when it is in there, which every frame reads. Any
  // other is a whole path in the storage "files", the rest of a Raspberry
  // Pi: a disk mounted beside the assets folder, a share.
  const root = String(app.frame.assetsPath || '/srv/assets').replace(/\/+$/, '')
  const given = String(state.imageFolder ?? '').trim().replace(/\/+$/, '') || root
  const folder = given === root ? '' : given.startsWith(root + '/') ? given.slice(root.length + 1) : given
  const where = folder.startsWith('/') ? { storage: 'files' as const } : {}
  const search = String(state.search ?? '').trim()
  const from = folder ? folder.length + 1 : 0

  let files = [folder]
  if (!PICTURE.test(folder)) {
    const listed = frameos.listAssets(folder, { strict: true, ...where })
    if (listed === null) throw new Error(`The folder cannot be read: ${given}`)
    const query = search.toLowerCase()
    files = listed.filter((file) => PICTURE.test(file) && (!query || file.slice(from).toLowerCase().includes(query)))
    if (!files.length) {
      throw new Error(search ? `No images matching the search query "${search}" found in the folder: ${given}` : `No images found in the folder: ${given}`)
    }
    files.sort(byName)
  }

  // Where the slideshow is. By name: after the picture shown last while it is
  // still there, else at the counter the scene keeps on disk. At random: the
  // next of the round it is in, and a new round, dealt anew, when the folder
  // holds other pictures than the round was dealt from.
  const last: any = frameos.recall('shown') || {}
  const mark = `${files.length}:${files[0]}:${files[files.length - 1]}`
  let index = 0
  let seed = 0
  if (state.imageOrder === 'alphabetical') {
    const at = files.indexOf(last.file)
    index = (at >= 0 ? at + 1 : Math.max(0, Math.floor(Number(state.counter) || 0))) % files.length
  } else {
    const same = last.mark === mark && typeof last.seed === 'number'
    seed = same ? last.seed : Math.floor(Math.random() * 0x100000000)
    index = same ? (last.at + 1) % files.length : 0
    files = dealt(files, seed)
  }
  const file = files[index]
  // Move on before the picture is read, so one that cannot be read does not
  // stall the slideshow.
  frameos.remember('shown', { file, mark, seed, at: index })
  if (state.imageOrder === 'alphabetical') frameos.setState('counter', (index + 1) % files.length)

  const path = file.startsWith('/') ? file : `${root}/${file}`
  frameos.log(`Loading image: ${path}`)
  // The scene's Scaling mode places the picture in the canvas, over the
  // scene's background color, and it is decoded straight into it.
  const fit = FITS.find((name) => name === state.scalingMode) ?? 'cover'
  const picture = frameos.loadAssetImage(file, { fit, ...where })
  if (!picture) throw new Error(`An error occurred while loading the image: ${path}`)
  if ((state.showFilename === true || state.showFilename === 'true') && typeof frameos.draw === 'function') {
    frameos.draw(picture, <Caption text={file.slice(file === folder ? file.lastIndexOf('/') + 1 : from)} />)
  }
  return picture
}

// Any key shows the next picture.
export function onEvent(app: FrameOSApp, context: FrameOSContext) {
  return context.event === 'button'
}
