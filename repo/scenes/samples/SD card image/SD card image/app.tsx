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

// Random order goes in rounds: every picture once, then all of them again in
// another order. A round has a seed, the seed gives every name a key, and the
// round shows the pictures by rising key. So where a round is fits in one
// number, the seed and the key shown last, which the scene's counter keeps
// through a restart and a deep sleep (on a battery frame that is every
// picture). A picture added or removed moves no other: a new one comes up in
// this round when its key is still ahead, else in the next.
const KEYS = 0x100000000
const SEEDS = 0x200000 // 53 bits with the key: what a number holds exactly

const mixed = (value: number) => {
  let v = Math.imul(value ^ (value >>> 16), 0x85ebca6b)
  v = Math.imul(v ^ (v >>> 13), 0xc2b2ae35)
  return (v ^ (v >>> 16)) >>> 0
}

// The picture after `place`, and the place to keep. Past the last one, and
// for a place that is none, a new round starts, and not with the picture just
// shown.
function drawn(names: string[], place: number): { index: number; place: number } {
  let seed = place > 0 && place < KEYS * SEEDS ? Math.floor(place / KEYS) : 0
  let last = seed ? place % KEYS : 0
  let shown = -1
  let next = { index: 0, place: 0 }
  for (let tries = 0; tries < 17; tries++) {
    if (seed) {
      let index = -1
      let lowest = KEYS
      const start = mixed(seed)
      for (let i = 0; i < names.length; i++) {
        const name = names[i]
        let key = start
        for (let c = 0; c < name.length; c++) key = Math.imul(key ^ name.charCodeAt(c), 16777619)
        key = mixed(key) || 1
        if (key === last) shown = i
        if (key > last && key < lowest) {
          index = i
          lowest = key
        }
      }
      if (index >= 0) {
        next = { index, place: seed * KEYS + lowest }
        if (last || index !== shown || names.length === 1) return next
      }
    }
    seed = 1 + Math.floor(Math.random() * (SEEDS - 1))
    last = 0
  }
  return next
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
  // still there, else at the counter the scene keeps on disk. At random: after
  // the place in the round the counter holds, and a new round when the folder
  // or the search is another than the one that was showing.
  const last: any = frameos.recall('shown') || {}
  const asked = `${given}\n${search}`
  const counter = Math.floor(Number(state.counter)) || 0
  let index = 0
  let next = 0
  if (state.imageOrder === 'alphabetical') {
    const at = files.indexOf(last.file)
    // A place in a round of random order is no counter.
    index = (at >= 0 ? at + 1 : counter > 0 && counter < KEYS / 2 ? counter : 0) % files.length
    next = (index + 1) % files.length
  } else {
    const names = files.map((file) => file.slice(from))
    const round = drawn(names, last.file && last.asked !== asked ? 0 : counter)
    index = round.index
    next = round.place
  }
  const file = files[index]
  // Move on before the picture is read, so one that cannot be read does not
  // stall the slideshow.
  frameos.remember('shown', { file, asked })
  frameos.setState('counter', next)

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
