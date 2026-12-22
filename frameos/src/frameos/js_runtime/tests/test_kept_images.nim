import std/[base64, json, os, strutils, unittest]
import pixie

import frameos/js_runtime/app_runtime
import frameos/types
import frameos/values
import frameos/utils/font # the typeface resolver the layout's text uses
import frameos/utils/memory # availableRenderBytesOverride
import frameos/utils/image # probeSourceTarget, SourceProbeBytes: the device's sized downloads
import frameos/utils/app_images # contextDownloadHook: a device's decode into the target offered

# Pictures a JS app keeps across renders (`fetchImage(url, {keep: true})`,
# docs/jsx-ui.md "Images"): a JSX gallery shows its photo again after a tap
# without downloading it again, until it lets go (`frameos.releaseImage`) or
# the interpreter goes.

proc testLogger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) = discard
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

type Ui = object
  runtime: JsAppRuntime
  owner: AppRoot
  scene: FrameScene

proc newUi(source: string, id: string, width = 40, height = 20): Ui =
  let config = FrameConfig(width: width, height: height, rotate: 0, scalingMode: "cover", debug: true,
    saveAssets: %*false, assetsPath: "/tmp")
  result.scene = FrameScene(id: id.SceneId, frameConfig: config, state: %*{}, logger: testLogger(config))
  result.owner = AppRoot(nodeId: 1.NodeId, nodeName: "ui", scene: result.scene, frameConfig: config)
  result.runtime = newJsAppRuntime(category = "data", outputType = "image", source = source,
    sourceName = "app.tsx")

proc render(ui: Ui, target: Image = nil): Image =
  let context = ExecutionContext(scene: ui.scene, event: "render", payload: %*{},
    hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1,
    decodeTargetImage: target, decodeTargetNodeId: 1.NodeId, decodeTargetScalingMode: "cover")
  ui.runtime.get(ui.owner, %*{}, context).asImage()

proc dataUrl(color: ColorRGBX, size = 8): string =
  let image = newImage(size, size)
  image.fill(color)
  "data:image/png;base64," & base64.encode(encodeImage(image, PngFormat))

let
  red = dataUrl(rgbx(255, 0, 0, 255))
  # A host keeps a picture at its own size: 700x700, nine of them past the
  # pixels of eight 480x480 photos.
  bigRed = dataUrl(rgbx(255, 0, 0, 255), 700)
  blue = dataUrl(rgbx(0, 0, 255, 255))

proc gallery(keep: bool): string =
  # Fetches only when it holds no photo, and counts its downloads.
  """
  let photo = null
  let fetches = 0
  let want = 'RED'
  let stopped = false
  export function get(app) {
    if (app.state.release && photo) { frameos.setState('released', frameos.releaseImage(photo)); photo = null; stopped = true }
    if (app.state.next) { want = app.state.next; frameos.setState('next', ''); photo = null }
    if (!photo && !stopped) {
      photo = frameos.fetchImage(want === 'BLUE' ? 'BLUEURL' : 'REDURL', { keep: KEEP }).image
      fetches++
      frameos.setState('fetches', fetches)
    }
    return <div className="w-full h-full bg-white"><img className="w-full h-full" src={photo} /></div>
  }
  """.replace("REDURL", red).replace("BLUEURL", blue).replace("KEEP", $keep)

suite "kept images":
  test "a kept photo is drawn again on the next render without a download":
    let ui = newUi(gallery(true), "tests/kept")
    check ui.render()[20, 10] == rgbx(255, 0, 0, 255)
    check ui.render()[20, 10] == rgbx(255, 0, 0, 255)
    check ui.render()[20, 10] == rgbx(255, 0, 0, 255)
    check ui.scene.state{"fetches"}.getInt() == 1

  test "a transient photo is gone after its render":
    # What keep is for: the ref an app held over from the last render names
    # nothing, so the photo is not drawn (or the app downloads it again).
    let ui = newUi(gallery(false), "tests/transient")
    check ui.render()[20, 10] == rgbx(255, 0, 0, 255)
    check ui.render()[20, 10] == rgbx(255, 255, 255, 255)
    check ui.scene.state{"fetches"}.getInt() == 1

  test "releaseImage lets a kept photo go, once":
    let ui = newUi(gallery(true), "tests/release")
    discard ui.render()
    ui.scene.state["release"] = %*true
    check ui.render()[20, 10] == rgbx(255, 255, 255, 255)
    check ui.scene.state{"released"}.getBool() == true
    # A ref that was never kept, or was let go already, is not released.
    let probe = newUi("""
      export function get() {
        const t = frameos.fetchImage('REDURL').image
        frameos.setState('transient', frameos.releaseImage(t))
        const k = frameos.fetchImage('REDURL', { keep: true })
        frameos.setState('first', frameos.releaseImage(k))
        frameos.setState('again', frameos.releaseImage(k))
        return <div className="bg-white" />
      }
    """.replace("REDURL", red), "tests/release-probe")
    discard probe.render()
    check probe.scene.state{"transient"}.getBool() == false
    check probe.scene.state{"first"}.getBool() == true
    check probe.scene.state{"again"}.getBool() == false

  test "the next photo replaces it, and the interpreter's end takes it":
    let ui = newUi(gallery(true), "tests/next")
    discard ui.render()
    ui.scene.state["next"] = %*"BLUE"
    check ui.render()[20, 10] == rgbx(0, 0, 255, 255)
    check ui.render()[20, 10] == rgbx(0, 0, 255, 255)
    check ui.scene.state{"fetches"}.getInt() == 2
    releaseIdleJsAppRuntimes()
    # A new interpreter: module state is new, so the app fetches again.
    check ui.render()[20, 10] == rgbx(255, 0, 0, 255)
    check ui.scene.state{"fetches"}.getInt() == 1

  test "a kept picture never takes the consumer's target":
    let ui = newUi("""
      export function get() {
        const k = frameos.fetchImage('REDURL', { keep: true, width: 12, height: 6 })
        frameos.setState('size', `${k.width}x${k.height}`)
        return <div className="w-full h-full bg-white"><img className="w-full h-full" src={k} /></div>
      }
    """.replace("REDURL", red), "tests/kept-target")
    let canvas = newImage(40, 20)
    let drawn = ui.render(canvas)
    # The UI took the canvas (it draws into the target it was offered), the
    # photo did not: it is its own image, decoded where the host decodes it.
    check drawn == canvas
    check canvas[20, 10] == rgbx(255, 0, 0, 255)

  test "short of room, a kept picture steps down to its photo's own resolution first":
    # A reTerminal E1003's gallery window (1848x1179) and the gallery's own
    # 1024x653 photo: the shape asked for, at the photo's pixels.
    check keptDecodeSize(1848, 1179, 1024, 653, fitCover) == (1023, 653)
    check keptDecodeSize(1848, 1179, 1024, 653, fitContain) == (1024, 653)
    # A photo with the pixels to fill the box is decoded at the box.
    check keptDecodeSize(800, 480, 4000, 3000, fitCover) == (800, 480)
    check keptDecodeSize(800, 480, 4000, 3000, fitContain) == (800, 480)
    check keptDecodeSize(800, 480, 400, 600, fitStretch) == (400, 480)
    # Unknown source size, or a 1:1 fit: as asked.
    check keptDecodeSize(800, 480, 0, 0, fitCover) == (800, 480)
    check keptDecodeSize(800, 480, 400, 300, fitCenter) == (800, 480)

  test "short of memory the older kept pictures go, then the fetch says so":
    # An allocation the heap cannot make aborts the render on an ESP32 (and
    # two in a row restart it), so a kept picture is only made with room
    # for it; this host is told it has 100 bytes, less than the 12x6 picture.
    let ui = newUi("""
      const refs = []
      export function get() {
        refs.push(frameos.fetchImage('REDURL', { keep: true, width: 12, height: 6 }))
        if (refs.length === 2) {
          frameos.setState('second', refs[1].error ?? 'ok')
          frameos.setState('firstKept', frameos.releaseImage(refs[0]))
        }
        return <div className="bg-white" />
      }
    """.replace("REDURL", red), "tests/kept-room")
    discard ui.render()
    var lines: seq[JsonNode]
    ui.scene.logger.log = proc(payload: JsonNode) = lines.add(payload)
    availableRenderBytesOverride = 100
    try:
      discard ui.render()
    finally:
      availableRenderBytesOverride = 0
    check ui.scene.state{"second"}.getStr().contains("no room for the picture")
    check ui.scene.state{"firstKept"}.getBool() == false
    # The app asked whether there was room and is told: the refusal is a line
    # of the log (js:keptImages), and no error of the fetch.
    var refused, errors = 0
    for line in lines:
      if line{"event"}.getStr().endsWith("js:keptImages") and line{"refused"}.getStr() == "no room": inc refused
      if line{"event"}.getStr().startsWith("error") or line{"error"}.getStr().len > 0: inc errors
    check refused == 1
    check errors == 0

  test "eight large pictures are kept; the oldest goes for a ninth":
    let ui = newUi("""
      const refs = []
      export function get() {
        for (let i = 0; i < 9; i++) refs.push(frameos.fetchImage('REDURL', { keep: true, width: 700, height: 700 }))
        frameos.setState('first', frameos.releaseImage(refs[0]))
        frameos.setState('second', frameos.releaseImage(refs[1]))
        return <div className="bg-white" />
      }
    """.replace("REDURL", bigRed), "tests/kept-limit")
    discard ui.render()
    check ui.scene.state{"first"}.getBool() == false
    check ui.scene.state{"second"}.getBool() == true

  test "hasImage says whether a picture is still kept, and lets nothing go":
    let ui = newUi("""
      const refs = []
      export function get() {
        const t = frameos.fetchImage('REDURL').image
        const k = frameos.fetchImage('REDURL', { keep: true })
        frameos.setState('transient', frameos.hasImage(t))
        frameos.setState('kept', frameos.hasImage(k))
        frameos.setState('again', frameos.hasImage(k.image))
        frameos.setState('none', frameos.hasImage(null))
        frameos.setState('released', frameos.releaseImage(k))
        frameos.setState('after', frameos.hasImage(k))
        // The oldest of nine large ones went for the ninth.
        for (let i = 0; i < 9; i++) refs.push(frameos.fetchImage('BIGURL', { keep: true, width: 700, height: 700 }))
        frameos.setState('first', frameos.hasImage(refs[0]))
        frameos.setState('last', frameos.hasImage(refs[8]))
        return <div className="bg-white" />
      }
    """.replace("REDURL", red).replace("BIGURL", bigRed), "tests/has-image")
    discard ui.render()
    check ui.scene.state{"transient"}.getBool() == false
    check ui.scene.state{"kept"}.getBool() == true
    check ui.scene.state{"again"}.getBool() == true
    check ui.scene.state{"none"}.getBool() == false
    # Asked twice, it was still there to let go.
    check ui.scene.state{"released"}.getBool() == true
    check ui.scene.state{"after"}.getBool() == false
    check ui.scene.state{"first"}.getBool() == false
    check ui.scene.state{"last"}.getBool() == true

  test "a fetched picture whole at a size is in its own shape, kept or not":
    # (As small as still covers the size where a decoder scales as it reads:
    # a device's download, a JPEG. A host decodes a data URL at its own size.)
    let wide = block:
      let image = newImage(300, 100)
      image.fill(rgbx(255, 0, 0, 255))
      "data:image/png;base64," & base64.encode(encodeImage(image, PngFormat))
    let ui = newUi("""
      export function get() {
        const a = frameos.fetchImage('WIDEURL', { whole: true, width: 40, height: 40 })
        const b = frameos.fetchImage('WIDEURL', { whole: true, width: 40, height: 40, keep: true })
        frameos.setState('shapes', [a.width / a.height, b.width / b.height, a.width >= 40 && a.height >= 40])
        frameos.setState('kept', [frameos.hasImage(a), frameos.hasImage(b)])
        return <div className="bg-white" />
      }
    """.replace("WIDEURL", wide), "tests/whole")
    discard ui.render()
    check ui.scene.state["shapes"] == %*[3, 3, true]
    check ui.scene.state["kept"] == %*[false, true]

  test "small ones are kept past eight, up to 48 (a grid of covers)":
    let ui = newUi("""
      const refs = []
      export function get() {
        for (let i = 0; i < 49; i++) refs.push(frameos.fetchImage('REDURL', { keep: true, width: 160, height: 120 }))
        frameos.setState('first', frameos.releaseImage(refs[0]))
        frameos.setState('second', frameos.releaseImage(refs[1]))
        frameos.setState('ninth', frameos.releaseImage(refs[8]))
        return <div className="bg-white" />
      }
    """.replace("REDURL", red), "tests/kept-thumbnails")
    discard ui.render()
    check ui.scene.state{"first"}.getBool() == false
    check ui.scene.state{"second"}.getBool() == true
    check ui.scene.state{"ninth"}.getBool() == true

  test "past eight, a host keeps pictures that are together no more than eight panels":
    # Twelve 700x700 pictures are past the pixels of eight 480x480 photos,
    # and under a 1920x1080 panel's eight: a split of twelve cached photos,
    # which is one panel together.
    let source = """
      const refs = []
      export function get() {
        for (let i = 0; i < 12; i++) refs.push(frameos.fetchImage('REDURL', { keep: true, width: 700, height: 700 }))
        frameos.setState('first', frameos.hasImage(refs[0]))
        frameos.setState('last', frameos.hasImage(refs[11]))
        return <div className="bg-white" />
      }
    """.replace("REDURL", bigRed)
    let wide = newUi(source, "tests/kept-panels", 1920, 1080)
    discard wide.render()
    check wide.scene.state{"first"}.getBool() == true
    check wide.scene.state{"last"}.getBool() == true
    # On a small panel the pixels of eight 480x480 photos are the rule, as before.
    let small = newUi(source, "tests/kept-panels-small")
    discard small.render()
    check small.scene.state{"first"}.getBool() == false
    check small.scene.state{"last"}.getBool() == true

suite "a picture a render made, kept (frameos.keepImage)":
  let painter = """
    let mine = null
    let makes = 0
    export function get(app) {
      if (!mine || !frameos.hasImage(mine)) {
        mine = frameos.picture({ width: 30, height: 20, color: '#ff0000' })
        makes++
        frameos.setState('kept', [frameos.hasImage(mine), frameos.keepImage(mine), frameos.hasImage(mine), frameos.keepImage(mine)])
      }
      frameos.setState('makes', makes)
      if (app.state.mark) frameos.setState('drew', frameos.draw(mine, '<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20"><rect width="30" height="20" fill="#0000ff"/></svg>'))
      if (app.state.release) frameos.setState('released', frameos.releaseImage(mine))
      return <div className="w-full h-full bg-white"><img className="w-full h-full" src={mine} /></div>
    }
  """

  test "it is there at the next render, with nothing made again":
    let ui = newUi(painter, "tests/keep-made")
    let first = ui.render()
    check ui.scene.state["kept"] == %*[false, true, true, true]
    check first[20, 10] == rgbx(255, 0, 0, 255)
    let second = ui.render()
    check ui.scene.state{"makes"}.getInt() == 1
    check second[20, 10] == rgbx(255, 0, 0, 255)

  test "what is drawn into it later stays in it":
    # (As it stayed in the picture a graph's cache held when a node drew into it.)
    let ui = newUi(painter, "tests/keep-drawn")
    discard ui.render()
    ui.scene.state["mark"] = %*true
    let marked = ui.render()
    check ui.scene.state{"drew"}.getBool() == true
    check marked[20, 10] == rgbx(0, 0, 255, 255)
    ui.scene.state["mark"] = %*false
    let after = ui.render()
    check ui.scene.state{"makes"}.getInt() == 1
    check after[20, 10] == rgbx(0, 0, 255, 255)

  test "releaseImage lets it go, and it is made again":
    let ui = newUi(painter, "tests/keep-released")
    discard ui.render()
    ui.scene.state["release"] = %*true
    discard ui.render()
    check ui.scene.state{"released"}.getBool() == true
    ui.scene.state["release"] = %*false
    discard ui.render()
    check ui.scene.state{"makes"}.getInt() == 2

  test "nothing that is no picture of this render is kept: null, the canvas of the render":
    let ui = newUi("""
      export function get() {
        const canvas = frameos.canvas()
        frameos.setState('kept', [frameos.keepImage(null), frameos.keepImage({ id: 12345 }), frameos.keepImage(canvas)])
        return canvas
      }
    """, "tests/keep-nothing")
    discard ui.render(newImage(40, 20))
    check ui.scene.state["kept"] == %*[false, false, false]

  test "a fetched picture of this render is kept as it is, with no second download":
    let ui = newUi("""
      let photo = null
      let fetches = 0
      export function get() {
        if (!photo || !frameos.hasImage(photo)) {
          photo = frameos.fetchImage('REDURL').image
          fetches++
          frameos.setState('kept', frameos.keepImage(photo))
        }
        frameos.setState('fetches', fetches)
        return <div className="w-full h-full bg-white"><img className="w-full h-full" src={photo} /></div>
      }
    """.replace("REDURL", red), "tests/keep-fetched")
    discard ui.render()
    let second = ui.render()
    check ui.scene.state{"kept"}.getBool() == true
    check ui.scene.state{"fetches"}.getInt() == 1
    check second[20, 10] == rgbx(255, 0, 0, 255)

  test "on a board a large picture is kept only with room beside it":
    # (The graph's cache: a picture over 1 MiB stayed while as much was free
    # with it held; one that did not stay was made again at the next render.)
    let ui = newUi("""
      export function get(app) {
        const mine = frameos.picture({ width: 600, height: 500, color: '#ff0000' })
        frameos.log('the picture is made')
        frameos.setState('kept', frameos.keepImage(mine))
        return <div className="bg-white" />
      }
    """, "tests/keep-board")
    # What is free once the picture is made: the test's log line sets it.
    var left = 0
    var refused = 0
    ui.scene.logger.log = proc(payload: JsonNode) =
      if ($payload).contains("the picture is made"):
        availableRenderBytesOverride = left
      if payload{"event"}.getStr().endsWith("js:keptImages") and payload{"refused"}.getStr() == "no room":
        inc refused
    setSimulatedEmbedded(true)
    try:
      for (room, kept) in [(600 * 1024, false), (2 * 1024 * 1024, true)]:
        left = room
        availableRenderBytesOverride = 8 * 1024 * 1024
        discard ui.render()
        check ui.scene.state{"kept"}.getBool() == kept
      check refused == 1
    finally:
      availableRenderBytesOverride = 0
      setSimulatedEmbedded(false)

# What a kept picture with a size decodes into once the start of its download
# says how big the photo is: utils/image.nim probeSourceTarget feeding
# keptTargetFor, as the device's sized download does (downloadImageWithDataSizedBy;
# the socket and buffer halves around it are the firmware's alone, a host
# decodes a download at its own size). Gallery on a reTerminal E1003 asked for
# 1848x1179 kept pictures of 1024x653 photos and aborted its render; these are
# that in miniature: 400x300 asked, 240x180 photos (2026-11-10).

const jpegMasters = currentSourcePath().parentDir / "../../../../pixie/tests/fileformats/jpeg/masters"

suite "a photo decoded into a picture of the app's own (into)":
  # A photo decoded once at the size it is drawn at, into a clear picture of
  # the app's own, which the app keeps (frameos.keepImage) and draws again
  # as it is: what a graph's cache held of a photo contained in its room.
  proc roomUi(source, id: string, assetsPath = "/tmp"): Ui =
    let config = FrameConfig(width: 60, height: 40, rotate: 0, scalingMode: "cover", debug: true,
      saveAssets: %*false, assetsPath: assetsPath)
    result.scene = FrameScene(id: id.SceneId, frameConfig: config, state: %*{}, logger: testLogger(config))
    result.owner = AppRoot(nodeId: 1.NodeId, nodeName: "ui", scene: result.scene, frameConfig: config)
    result.runtime = newJsAppRuntime(category = "data", outputType = "image", source = source,
      sourceName = "app.tsx", assetGrant = agReadWrite)

  proc clearPixels(image: Image): int =
    for y in 0 ..< image.height:
      for x in 0 ..< image.width:
        if image[x, y].a == 0: inc result

  let roomy = """
    let mine = null
    let makes = 0
    export function get(app) {
      if (!mine || !frameos.hasImage(mine)) {
        const room = frameos.picture({ width: 60, height: 40 })
        const got = MAKE
        const photo = got && (got.image || (got.id ? got : null))
        makes++
        frameos.setState('same', !!photo && photo.id === room.id)
        frameos.setState('size', photo ? [photo.width, photo.height] : null)
        frameos.setState('kept', frameos.keepImage(photo))
        mine = SHOW
      }
      frameos.setState('makes', makes)
      return mine
    }
  """

  test "a file is decoded into it under its fit: the same picture, clear beside the photo, kept":
    let assetsDir = getTempDir() / "frameos-into-picture-test"
    removeDir(assetsDir)
    createDir(assetsDir)
    defer: removeDir(assetsDir)
    # (480x720: contained in 60x40 it is 27 wide, in the middle.)
    copyFile(currentSourcePath().parentDir / ".." / ".." / "tests" / "fixtures" / "progressive-480x720.jpg",
      assetsDir / "plate.jpg")
    let ui = roomUi(roomy.replace("MAKE", "frameos.loadAssetImage('plate.jpg', { fit: 'contain', into: room })")
      .replace("SHOW", "photo"), "tests/into-file", assetsDir)
    # A canvas is offered, as a render's is: the photo goes into the app's picture, not into it.
    let canvas = newImage(60, 40)
    let first = ui.render(canvas)
    check ui.scene.state{"same"}.getBool() == true
    check ui.scene.state["size"] == %*[60, 40]
    check ui.scene.state{"kept"}.getBool() == true
    check first != canvas
    check clearPixels(canvas) == 60 * 40
    check first[30, 20].a == 255
    check first[4, 20].a == 0
    check first[55, 20].a == 0
    let second = ui.render(newImage(60, 40))
    check ui.scene.state{"makes"}.getInt() == 1
    check second[30, 20] == first[30, 20]
    check second[4, 20].a == 0

  test "a photo no decoder scales into a picture as it reads it comes back as itself, the picture left clear":
    # (A host decodes a download at the photo's own size: the app places it,
    # as a graph's image node placed the photo its cache held.)
    let ui = roomUi(roomy.replace("MAKE", "frameos.fetchImage('REDURL', { fit: 'contain', into: room })")
      .replace("REDURL", red).replace("SHOW", "room"), "tests/into-apart")
    let room = ui.render(newImage(60, 40))
    check ui.scene.state{"same"}.getBool() == false
    check ui.scene.state["size"] == %*[8, 8]
    check ui.scene.state{"kept"}.getBool() == true
    check (room.width, room.height) == (60, 40)
    check clearPixels(room) == 60 * 40

  test "a download a device decodes into its target goes into the picture":
    contextDownloadHook = proc(url: string, maxBytes: int, target: Image, fit: ScaledDecodeFit,
        boundWidth: int, boundHeight: int): tuple[image: Image, data: string] =
      # As a device's decoder: the contained photo's rows written into the target, the rest left alone.
      check not target.isNil
      check fit == fitContain
      for y in 0 ..< target.height:
        for x in 10 ..< target.width - 10:
          target[x, y] = rgbx(0, 200, 0, 255)
      (target, "")
    defer: contextDownloadHook = nil
    let ui = roomUi(roomy.replace("MAKE", "frameos.fetchImage('https://photos.test/one.jpg', { fit: 'contain', into: room })")
      .replace("SHOW", "photo"), "tests/into-device")
    let canvas = newImage(60, 40)
    let first = ui.render(canvas)
    check ui.scene.state{"same"}.getBool() == true
    check ui.scene.state{"kept"}.getBool() == true
    check clearPixels(canvas) == 60 * 40
    check first[30, 20] == rgbx(0, 200, 0, 255)
    check first[4, 20].a == 0
    discard ui.render(newImage(60, 40))
    check ui.scene.state{"makes"}.getInt() == 1

  test "into is a picture of this render or one the app keeps: anything else, and the photo goes where it would":
    let ui = roomUi("""
      export function get() {
        const got = frameos.fetchImage('REDURL', { fit: 'contain', into: { id: 12345 } })
        frameos.setState('got', got.image ? [got.image.width, got.image.height] : null)
        return got.image
      }
    """.replace("REDURL", red), "tests/into-nothing")
    let canvas = newImage(60, 40)
    discard ui.render(canvas)
    check ui.scene.state["got"] == %*[60, 40]
    check clearPixels(canvas) < 60 * 40

proc encoded(width, height: int): string =
  let image = newImage(width, height)
  image.fill(rgbx(10, 20, 30, 255))
  encodeImage(image, PngFormat)

proc head(body: string): string =
  ## What the device peeks of a body before it decodes it.
  body[0 ..< min(body.len, SourceProbeBytes)]

template withRoom(bytes: int, body: untyped) =
  ## Room for a picture of `bytes`, beside what its decode is left.
  availableRenderBytesOverride = bytes + KeptDecodeBytes
  try:
    body
  finally:
    availableRenderBytesOverride = 0

proc capturing(ui: Ui): ref seq[JsonNode] =
  let logs = new(seq[JsonNode])
  ui.scene.logger.log = proc(payload: JsonNode) = logs[].add(payload)
  logs

suite "kept images sized by the start of the download":
  test "with room, a kept picture is made at the size asked":
    let ui = newUi(gallery(true), "tests/sized-room")
    let targetFor = ui.runtime.keptTargetFor(ui.owner, nil, 400, 300, fitCover)
    var made: Image
    withRoom(400 * 300 * 4):                      # exactly enough
      made = probeSourceTarget(head(encoded(240, 180)), targetFor)
    check (made.width, made.height) == (400, 300)
    # A byte less, and its own decode would be the one with no room.
    withRoom(400 * 300 * 4 - 1):
      made = probeSourceTarget(head(encoded(240, 180)), targetFor)
    check (made.width, made.height) == (240, 180)
    # Unknown memory (a host without the numbers): as asked too.
    made = probeSourceTarget(head(encoded(240, 180)), targetFor)
    check (made.width, made.height) == (400, 300)

  test "a host keeps a downloaded picture at the size asked, not the photo's":
    # The browser preview and the playground fetch an <img> in the render
    # (fetchImageJson): kept at the thumbnail's 512x384, a store's covers
    # drawn at 128x96 filled the kept pictures nine at a time (2026-11-22).
    let ui = newUi(gallery(true), "tests/sized-host")
    let targetFor = ui.runtime.keptTargetFor(ui.owner, nil, 128, 96, fitCover)
    var body = encoded(512, 384)
    let made = decodeSizedBy(body, targetFor, fitCover)
    check (made.width, made.height) == (128, 96)
    check made[64, 48] == rgbx(10, 20, 30, 255)

  test "short of room for the size asked, the photo's own resolution":
    let ui = newUi(gallery(true), "tests/sized-source")
    let logs = ui.capturing()
    var made: Image
    withRoom(200_000):                            # 480 000 bytes asked, 172 800 at source
      made = probeSourceTarget(head(encoded(240, 180)),
        ui.runtime.keptTargetFor(ui.owner, nil, 400, 300, fitCover))
    check (made.width, made.height) == (240, 180)
    var told = false
    for payload in logs[]:
      if payload{"event"}.getStr().endsWith("js:keptImages") and
          payload{"reason"}.getStr() == "no room" and payload{"width"}.getInt() == 240:
        told = true
    check told

  test "the photo's size is as shown, its EXIF orientation applied":
    # f6-exif.jpg is stored 80x40 and turned a quarter: shown 40x80. Asked
    # for 60x120 its own resolution is 40x80 (the 80x40 as stored would be
    # under half the size asked, and refused).
    let body = readFile(jpegMasters / "f6-exif.jpg")
    let ui = newUi(gallery(true), "tests/sized-exif")
    var made: Image
    withRoom(20_000):                             # 28 800 asked, 12 800 at source
      made = probeSourceTarget(head(body),
        ui.runtime.keptTargetFor(ui.owner, nil, 60, 120, fitCover))
    check (made.width, made.height) == (40, 80)

  test "a picture is never kept at under half the size asked":
    # Drawn at over twice its size, pixie doubles it first in a full-colour
    # copy of its own: the size saved, asked for again at the draw.
    let ui = newUi(gallery(true), "tests/sized-half")
    var message = ""
    withRoom(200_000):
      try:
        discard probeSourceTarget(head(encoded(150, 100)),
          ui.runtime.keptTargetFor(ui.owner, nil, 400, 300, fitCover))
      except PixieError as err:
        message = err.msg
    check message == NoRoomForPicture

  test "a frame header past the part peeked leaves the size asked":
    # A JPEG's frame header can sit behind a large EXIF block: the source's
    # size is then unknown, and the picture is the size asked or nothing.
    let master = readFile(jpegMasters / "f6-exif.jpg")
    let padding = newString(SourceProbeBytes + 1024)
    let segment = "\xFF\xE2" & chr(((padding.len + 2) shr 8) and 0xFF) &
      chr((padding.len + 2) and 0xFF) & padding
    check padding.len + 2 < 65536
    let body = master[0 ..< 2] & segment & master[2 .. ^1]
    check decodeImageDimensions(body).width == 40   # the whole body still says it
    let ui = newUi(gallery(true), "tests/sized-late-header")
    let targetFor = ui.runtime.keptTargetFor(ui.owner, nil, 60, 120, fitCover)
    var made: Image
    withRoom(60 * 120 * 4):
      made = probeSourceTarget(head(body), targetFor)
    check (made.width, made.height) == (60, 120)
    var message = ""
    withRoom(20_000):
      try:
        discard probeSourceTarget(head(body), targetFor)
      except PixieError as err:
        message = err.msg
    check message == NoRoomForPicture
