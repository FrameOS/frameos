import std/[algorithm, json, options, os, sequtils, strutils, times, unittest]
import pixie

import ../app
import frameos/types
import frameos/utils/asset_colors
import frameos/utils/dither
import frameos/utils/exif
import frameos/utils/memory

type LogStore = ref object
  items: seq[JsonNode]

proc newLogger(store: LogStore): Logger =
  Logger(
    log: proc(payload: JsonNode) =
      store.items.add(payload)
  )

proc makeFrameConfig(assetsPath: string): FrameConfig =
  FrameConfig(width: 8, height: 6, rotate: 0, assetsPath: assetsPath)

proc writePpm(path: string, r, g, b: int) =
  writeFile(path, "P3\n1 1\n255\n" & $r & " " & $g & " " & $b & "\n")

proc uniqueTempDir(prefix: string): string =
  let ts = $(epochTime().int64)
  result = getTempDir() / (prefix & "-" & ts)
  createDir(result)

proc minimalExifJpeg(): string =
  # SOI + APP1 with a little-endian TIFF holding Make "Canon" (out of line,
  # data area at TIFF offset 0x26) and Model "EOS" (inline) + EOI.
  const tiff =
    "II\x2A\x00\x08\x00\x00\x00" &
    "\x02\x00" &
    "\x0F\x01\x02\x00\x06\x00\x00\x00\x26\x00\x00\x00" &
    "\x10\x01\x02\x00\x04\x00\x00\x00EOS\x00" &
    "\x00\x00\x00\x00" &
    "Canon\x00"
  let payload = "Exif\x00\x00" & tiff
  let segmentLen = payload.len + 2
  "\xFF\xD8\xFF\xE1" & chr((segmentLen shr 8) and 0xFF) & chr(segmentLen and 0xFF) &
    payload & "\xFF\xD9"

proc writeImages(root: string, names: openArray[string]) =
  for name in names:
    writePpm(root / name & ".ppm", 1, 2, 3)

proc slideshow(root: string, state: JsonNode, order = "random"): App =
  ## As a scene starts it: the app's first init comes before the scene's
  ## fields have given it its folder and order.
  result = App(
    scene: FrameScene(state: state, logger: newLogger(LogStore(items: @[]))),
    frameConfig: makeFrameConfig(root / "elsewhere"),
    appConfig: AppConfig(order: "random", counterStateKey: "counter", metadataStateKey: "meta")
  )
  result.init()
  result.appConfig.path = root
  result.appConfig.order = order

proc showNext(app: App): string =
  discard app.get(ExecutionContext(hasImage: false))
  app.scene.state["meta"]["filename"].getStr().changeFileExt("")

proc wakeAndShow(root: string, saved: var string, order = "random"): string =
  ## One image of a frame that deep sleeps after each: all that is left of the
  ## last one is the counter in the scene's state file.
  let app = slideshow(root, parseJson(saved), order)
  result = app.showNext()
  saved = $(%*{"counter": app.scene.state["counter"]})

suite "data/localImage app, random order":
  const names = ["a", "b", "c", "d", "e", "f", "g", "h"]

  test "every image once a round, each round in an order of its own":
    let root = uniqueTempDir("frameos-local-image-rounds")
    defer: removeDir(root)
    writeImages(root, names)
    let app = slideshow(root, %*{"counter": 0})
    var rounds: seq[seq[string]]
    var before = ""
    for _ in 0 ..< 12:
      var round: seq[string]
      for i in 0 ..< names.len:
        round.add app.showNext()
        check app.scene.state["meta"]["index"].getInt() == i
        check app.scene.state["meta"]["total"].getInt() == names.len
        check round[^1] != before # a new round never opens with the last image
        before = round[^1]
      check round.sorted() == @names
      rounds.add round
    check rounds.deduplicate().len > 8

  test "a frame that deep sleeps after every image goes on with its round":
    let root = uniqueTempDir("frameos-local-image-sleep")
    defer: removeDir(root)
    writeImages(root, names)
    var saved = """{"counter": 0}"""
    var rounds: seq[seq[string]]
    var before = ""
    for _ in 0 ..< 12:
      var round: seq[string]
      for _ in 0 ..< names.len:
        round.add wakeAndShow(root, saved)
        check round[^1] != before
        before = round[^1]
        # A number JavaScript holds exactly.
        check parseJson(saved)["counter"].getBiggestInt() in 1'i64 shl 32 ..< 1'i64 shl 53
      check round.sorted() == @names
      rounds.add round
    check rounds.deduplicate().len > 8

  test "images added and removed halfway repeat none and skip none":
    for _ in 0 ..< 10:
      let root = uniqueTempDir("frameos-local-image-changes")
      defer: removeDir(root)
      writeImages(root, names)
      var saved = "{}"
      var round: seq[string]
      for _ in 0 ..< 4:
        round.add wakeAndShow(root, saved)
      # One that was shown and one that was not go, and two come.
      let gone = names.filterIt(it notin round)[0]
      removeFile(root / round[^1] & ".ppm")
      removeFile(root / gone & ".ppm")
      writeImages(root, ["new1", "new2"])
      for _ in 0 ..< 3:
        round.add wakeAndShow(root, saved)
      var rest = round
      while rest.len < names.len + 1:
        let next = wakeAndShow(root, saved)
        if next in rest: break # the next round
        rest.add next
      check rest.deduplicate().len == rest.len
      for name in names:
        check name in rest or name == gone
      check gone notin rest

  test "one image, two images, and counters that are no place":
    let root = uniqueTempDir("frameos-local-image-few")
    defer: removeDir(root)
    writeImages(root, ["a"])
    var saved = """{"counter": 5}""" # a counter from before rounds
    for _ in 0 ..< 3:
      check wakeAndShow(root, saved) == "a"
    writeImages(root, ["b"])
    var before = wakeAndShow(root, saved)
    for _ in 0 ..< 10:
      let next = wakeAndShow(root, saved)
      check next != before
      before = next
    for odd in ["-1", "9223372036854775807", "\"x\"", "null"]:
      saved = """{"counter": """ & odd & "}"
      check wakeAndShow(root, saved) in ["a", "b"]

  test "a change of order takes hold at once and starts where it can":
    let root = uniqueTempDir("frameos-local-image-order")
    defer: removeDir(root)
    writeImages(root, names)
    var saved = "{}"
    discard wakeAndShow(root, saved)
    # A round's place is no index: alphabetical starts at its first image.
    check wakeAndShow(root, saved, "alphabetical") == "a"
    check wakeAndShow(root, saved, "alphabetical") == "b"
    check parseJson(saved)["counter"].getInt() == 2

    let app = slideshow(root, %*{}, "alphabetical")
    for name in names:
      check app.showNext() == name
    app.appConfig.order = "random"
    var round: seq[string]
    for _ in names:
      round.add app.showNext()
    check round.sorted() == @names

  test "a repaint in random order shows the same image and keeps the place":
    let root = uniqueTempDir("frameos-local-image-random-repaint")
    defer: removeDir(root)
    writeImages(root, names)
    let app = slideshow(root, %*{})
    var round = @[app.showNext()]
    let place = app.scene.state["counter"].getBiggestInt()
    app.scene.repainting = true
    for _ in 0 ..< 3:
      check app.showNext() == round[0]
      check app.lastImage.get() == round[0] & ".ppm"
      check app.scene.state["counter"].getBiggestInt() == place
    app.scene.repainting = false
    for _ in 1 ..< names.len:
      round.add app.showNext()
    check round.sorted() == @names

suite "data/localImage app":
  test "alphabetical mode sorts filenames before iterating":
    let root = uniqueTempDir("frameos-local-image-sorted")
    defer: removeDir(root)

    writePpm(root / "zeta.ppm", 255, 0, 0)
    writePpm(root / "Alpha.ppm", 0, 255, 0)
    writePpm(root / "middle.ppm", 0, 0, 255)

    let logs = LogStore(items: @[])
    let scene = FrameScene(state: %*{"counter": 0}, logger: newLogger(logs))
    let app = App(
      scene: scene,
      frameConfig: makeFrameConfig(root),
      appConfig: AppConfig(
        path: root,
        order: "alphabetical",
        counterStateKey: "counter",
        metadataStateKey: "meta",
        search: "",
      )
    )

    discard app.get(ExecutionContext(hasImage: false))
    check scene.state["meta"]["filename"].getStr() == "Alpha.ppm"
    discard app.get(ExecutionContext(hasImage: false))
    check scene.state["meta"]["filename"].getStr() == "middle.ppm"
    discard app.get(ExecutionContext(hasImage: false))
    check scene.state["meta"]["filename"].getStr() == "zeta.ppm"

  test "a sidecar colour profile is applied and its palette left for the dither":
    let root = uniqueTempDir("frameos-local-image-colors")
    defer: removeDir(root)
    writePpm(root / "a-plain.ppm", 60, 60, 60)
    writePpm(root / "b-graded.ppm", 60, 60, 60)
    writeFile(sidecarPathFor(root / "b-graded.ppm"),
      """{"version": 1, "colors": {"exposure": 1, "palette": ["#000000", "#ffffff"]}}""")
    # Sidecars are never images, whatever they are named after.
    writeFile(root / "c-stray.ppm.frameos.json", """{"version": 1, "colors": {}}""")

    let logs = LogStore(items: @[])
    let scene = FrameScene(state: %*{}, logger: newLogger(logs))
    let app = App(
      scene: scene,
      frameConfig: makeFrameConfig(root),
      appConfig: AppConfig(path: root, order: "alphabetical", counterStateKey: "", metadataStateKey: "meta", search: ""),
    )
    clearRenderPaletteOverride()
    let plain = app.get(ExecutionContext(hasImage: false))
    check scene.state["meta"]["filename"].getStr() == "a-plain.ppm"
    check plain.unsafe[0, 0].r == 60
    check renderPaletteOverride.len == 0

    let graded = app.get(ExecutionContext(hasImage: false))
    check scene.state["meta"]["filename"].getStr() == "b-graded.ppm"
    check graded.unsafe[0, 0].r == 120
    check renderPaletteOverride == @[(0, 0, 0), (255, 255, 255)]
    check scene.state["meta"]["total"].getInt() == 2

    # The next photo without a profile drops the override again.
    discard app.get(ExecutionContext(hasImage: false))
    check renderPaletteOverride.len == 0

  test "discovery excludes internal dirs and non-images and metadata/counter are updated":
    let root = uniqueTempDir("frameos-local-image")
    defer: removeDir(root)

    createDir(root / "sub")
    createDir(root / ".thumbs")
    createDir(root / ".frameos" / "scene_images")
    writePpm(root / "first.PPM", 255, 0, 0)
    writePpm(root / "sub" / "second.ppm", 0, 255, 0)
    writePpm(root / ".thumbs" / "ignored.ppm", 0, 0, 255)
    writePpm(root / ".frameos" / "scene_images" / "ignored.ppm", 255, 255, 0)
    writeFile(root / "not-image.txt", "hello")

    let logs = LogStore(items: @[])
    let scene = FrameScene(state: %*{"counter": 0}, logger: newLogger(logs))
    let app = App(
      scene: scene,
      frameConfig: makeFrameConfig(root),
      appConfig: AppConfig(
        path: root,
        order: "",
        counterStateKey: "counter",
        metadataStateKey: "meta",
        search: "",
      )
    )

    let image1 = app.get(ExecutionContext(hasImage: false))
    check image1.width == 1
    check image1.height == 1
    check scene.state["meta"]["total"].getInt() == 2
    check scene.state["meta"]["index"].getInt() == 0
    check scene.state["counter"].getInt() == 1
    check scene.state["meta"]["path"].getStr().toLowerAscii().contains(".ppm")

    discard app.get(ExecutionContext(hasImage: false))
    check scene.state["meta"]["total"].getInt() == 2
    check scene.state["counter"].getInt() == 0

  test "search filtering is case-insensitive and re-inits on search/path change":
    let rootA = uniqueTempDir("frameos-local-image-a")
    let rootB = uniqueTempDir("frameos-local-image-b")
    defer:
      removeDir(rootA)
      removeDir(rootB)

    writePpm(rootA / "SunSet.ppm", 10, 20, 30)
    writePpm(rootA / "Ocean.ppm", 30, 20, 10)
    writePpm(rootB / "Forest.ppm", 0, 255, 0)

    let logs = LogStore(items: @[])
    let scene = FrameScene(state: %*{}, logger: newLogger(logs))
    let app = App(
      scene: scene,
      frameConfig: makeFrameConfig(rootA),
      appConfig: AppConfig(
        path: rootA,
        order: "",
        counterStateKey: "",
        metadataStateKey: "meta",
        search: "sunset",
      )
    )

    discard app.get(ExecutionContext(hasImage: false))
    check scene.state["meta"]["filename"].getStr() == "SunSet.ppm"

    app.appConfig.search = "ocean"
    discard app.get(ExecutionContext(hasImage: false))
    check scene.state["meta"]["filename"].getStr() == "Ocean.ppm"

    app.appConfig.path = rootB
    app.appConfig.search = "forest"
    discard app.get(ExecutionContext(hasImage: false))
    check scene.state["meta"]["filename"].getStr() == "Forest.ppm"

  test "readExifHead reads jpeg headers that merge into metadata":
    let root = uniqueTempDir("frameos-local-image-exif")
    defer: removeDir(root)

    let jpegPath = root / "photo.jpg"
    writeFile(jpegPath, minimalExifJpeg())

    let head = readExifHead(jpegPath)
    check head.len > 0

    var metadata = %*{"path": jpegPath}
    mergeParsedExif(metadata, head)
    check metadata["exif"]["make"].getStr() == "Canon"
    check metadata["exif"]["model"].getStr() == "EOS"
    check metadata["exifSummary"].getStr() == "Canon EOS"

  test "readExifHead skips non-jpeg files and caps reads at 256KB":
    let root = uniqueTempDir("frameos-local-image-exif-head")
    defer: removeDir(root)

    writePpm(root / "image.ppm", 1, 2, 3)
    check readExifHead(root / "image.ppm") == ""
    check readExifHead(root / "missing.jpg") == ""

    let bigPath = root / "big.JPEG"
    writeFile(bigPath, minimalExifJpeg() & repeat('\0', ExifScanBytes))
    check readExifHead(bigPath).len == ExifScanBytes

  test "empty-folder and no-match paths return deterministic error image dimensions":
    let root = uniqueTempDir("frameos-local-image-empty")
    defer: removeDir(root)

    writePpm(root / "sample.ppm", 1, 2, 3)

    let scene = FrameScene(state: %*{}, logger: newLogger(LogStore(items: @[])))
    let app = App(
      scene: scene,
      frameConfig: makeFrameConfig(root),
      appConfig: AppConfig(path: root, search: "not-found")
    )

    let noMatch = app.get(ExecutionContext(hasImage: false))
    check noMatch.width == 8
    check noMatch.height == 6

    app.appConfig.path = root / "missing"
    app.appConfig.search = ""
    let contextImage = newImage(7, 5)
    contextImage.fill(rgba(0, 255, 0, 255))
    let emptyFolder = app.get(ExecutionContext(hasImage: true, image: contextImage))
    check emptyFolder.width == 7
    check emptyFolder.height == 5
    # Off a device the error frame is its own image; the canvas is untouched.
    check cast[pointer](emptyFolder) != cast[pointer](contextImage)
    check contextImage[0, 0] == rgba(0, 255, 0, 255)

  test "on a device an empty folder with no target gets a small error frame of its own":
    ## A consumer that pans or zooms the photo (Slideshow with motion) takes
    ## no decode target. The error frame was then a new RGBX image of the
    ## window: 8.7 MB on a reTerminal E1003's 1848x1179, an allocation that
    ## aborted the render (2026-11-10); then the canvas, which the node cache
    ## kept and served back as the photo (2026-11-15). Now a standalone frame
    ## under 512 KB, the canvas untouched.
    setSimulatedEmbedded(true)
    defer: setSimulatedEmbedded(false)
    let root = uniqueTempDir("frameos-local-image-empty-device")
    defer: removeDir(root)

    let logs = LogStore(items: @[])
    let scene = FrameScene(state: %*{}, logger: newLogger(logs))
    let app = App(
      scene: scene,
      frameConfig: makeFrameConfig(root),
      appConfig: AppConfig(path: root / "empty")
    )
    createDir(root / "empty")

    let canvas = newImage(800, 480)
    canvas.fill(rgba(0, 255, 0, 255))
    let context = ExecutionContext(hasImage: true, image: canvas,
      backgroundPending: true, backgroundColor: color(0, 0, 1, 1))
    let frame = app.get(context)
    check frame.bufferPointer != canvas.bufferPointer
    check frame.width == 400 and frame.height == 240  # 1.5 MB / 4: under 512 KB
    check canvas[0, 0] == rgba(0, 255, 0, 255)        # the canvas is untouched
    check context.backgroundPending                   # and still owed
    var logged = false
    for item in logs.items:
      if "No images found in the folder" in item{"error"}.getStr():
        logged = true
    check logged

    # No canvas to draw in: an error frame of the frame's size, as before.
    let noCanvas = app.get(ExecutionContext(hasImage: false))
    check noCanvas.width == 8
    check noCanvas.height == 6

  test "a run the node cache only repeats decodes the same photo and leaves the counter":
    let root = uniqueTempDir("frameos-local-image-remake")
    defer: removeDir(root)
    writePpm(root / "a.ppm", 255, 0, 0)
    writePpm(root / "b.ppm", 0, 255, 0)

    let logs = LogStore(items: @[])
    let scene = FrameScene(state: %*{"counter": 0}, logger: newLogger(logs))
    let app = App(
      scene: scene,
      frameConfig: makeFrameConfig(root),
      appConfig: AppConfig(path: root, order: "alphabetical",
        counterStateKey: "counter", metadataStateKey: "meta", search: "")
    )
    discard app.get(ExecutionContext(hasImage: false))
    check scene.state["counter"].getInt() == 1
    for _ in 0 ..< 3:
      let again = app.get(ExecutionContext(hasImage: false, remakingCachedValue: true))
      check again.unsafe[0, 0].r == 255
      check scene.state["counter"].getInt() == 1
      check scene.state["meta"]["filename"].getStr() == "a.ppm"
    discard app.get(ExecutionContext(hasImage: false))
    check scene.state["meta"]["filename"].getStr() == "b.ppm"
    check scene.state["counter"].getInt() == 0

  test "a repaint of its scene shows the same photo and leaves the counter":
    # A scene drawn again before it is due (scene_rhythm's rdRepaint: a window
    # dragged over a desktop) is no step of the slideshow.
    let root = uniqueTempDir("frameos-local-image-repaint")
    defer: removeDir(root)
    writePpm(root / "a.ppm", 255, 0, 0)
    writePpm(root / "b.ppm", 0, 255, 0)

    let scene = FrameScene(state: %*{"counter": 0}, logger: newLogger(LogStore(items: @[])))
    let app = App(
      scene: scene,
      frameConfig: makeFrameConfig(root),
      appConfig: AppConfig(path: root, order: "alphabetical",
        counterStateKey: "counter", metadataStateKey: "meta", search: "")
    )
    discard app.get(ExecutionContext(hasImage: false))
    scene.repainting = true
    for _ in 0 ..< 3:
      let again = app.get(ExecutionContext(hasImage: false))
      check again.unsafe[0, 0].r == 255
      check scene.state["counter"].getInt() == 1
    scene.repainting = false
    discard app.get(ExecutionContext(hasImage: false))
    check scene.state["meta"]["filename"].getStr() == "b.ppm"

  test "bounds offered by the consumer cap the decode":
    let root = uniqueTempDir("frameos-local-image-bounds")
    defer: removeDir(root)
    # Beside this file, wherever the test runs from.
    copyFile(currentSourcePath().parentDir / ".." / ".." / ".." / ".." / "frameos" / "tests" /
      "fixtures" / "large-gradient.jpg", root / "photo.jpg")
    let scene = FrameScene(state: %*{}, logger: newLogger(LogStore(items: @[])))
    let app = App(
      scene: scene,
      frameConfig: makeFrameConfig(root),
      appConfig: AppConfig(path: root, order: "alphabetical")
    )
    let context = ExecutionContext(hasImage: false, decodeBoundsWidth: 800,
      decodeBoundsHeight: 480)
    let image = app.get(context)
    check image.width == 800
    check image.height == 520
    check context.decodeBoundsWidth == 0 # taken, one-shot
