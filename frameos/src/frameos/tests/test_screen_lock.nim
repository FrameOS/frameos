## The screen lock's look (screen_lock.nim): docs/buttons.md "The screen lock".

import std/[json, monotimes, options, strutils, times, unittest]
import pixie
import pixie/fileformats/svg
import frameos/types
import frameos/event_loop
import frameos/scene_rhythm
import frameos/screen_lock

const StickyKeys = """[[0.26, 0], [0.38, 0]]"""

proc stickyConfig(rotate = 270): FrameConfig =
  FrameConfig(width: 800, height: 480, rotate: rotate, flip: "")

proc attr(node: SvgNode, name: string): string =
  for (k, v) in node.attrs:
    if k == name: return v

proc tabAt(svg: SvgNode, i: int): (string, string) =
  (svg.children[i].attr("x"), svg.children[i].attr("y"))

suite "screen lock":
  test "the Sticky held upright: its keys' tabs on the right edge, UP above DOWN, the padlock beside them":
    # On the panel unrotated the keys are along its top edge; turned 270
    # degrees that is the right edge of the 480x800 picture, the panel's x
    # going down it.
    let svg = screenLockSvg(480, 800, 800, 480, 270, "", parseJson(StickyKeys))
    let t = 480 div 20
    check svg.children.len == 4
    check svg.children[0].attr("fill") == "rgba(255,255,255,0.5)"
    check svg.children[1].attr("fill") == "#000"
    check svg.tabAt(1) == ($(480 - t), $(int(0.26 * 799) - t * 3 div 2))
    check svg.tabAt(2) == ($(480 - t), $(int(0.38 * 799) - t * 3 div 2))
    # Left of the tabs, level with the keys' middle: 48 px, twice its box.
    let middle = (int(0.26 * 799) + int(0.38 * 799)) div 2
    check svg.children[3].attr("transform") ==
      "translate(" & $(480 - (t + t div 2) - 48) & " " & $(middle - 24) & ") scale(2)"

  test "the tabs and the padlock turn with the frame":
    # Unrotated the top edge is the top edge: the padlock under the tabs.
    let svg = screenLockSvg(800, 480, 800, 480, 0, "", parseJson(StickyKeys))
    let t = 480 div 20
    check svg.tabAt(1) == ($(int(0.26 * 799) - t * 3 div 2), "0")
    check svg.children[3].attr("transform").endsWith(" " & $(t + t div 2) & ") scale(2)")
    # Upside down, the bottom edge.
    let turned = screenLockSvg(800, 480, 800, 480, 180, "", parseJson(StickyKeys))
    check turned.tabAt(1)[1] == $(480 - t)

  test "no keys: the fade alone":
    check screenLockSvg(100, 50, 100, 50, 0, "", nil).children.len == 1
    check screenLockSvg(100, 50, 100, 50, 0, "", parseJson("""[1, [0.5]]""")).children.len == 1

  test "drawn over a picture: faded half way to white, the tabs and the padlock black":
    let image = newImage(480, 800)
    image.fill(rgba(0, 0, 0, 255))
    drawScreenLock(image, stickyConfig(), parseJson(StickyKeys))
    let faded = image[100, 700]
    check faded.r in 120'u8 .. 135'u8
    check faded.g == faded.r and faded.b == faded.r
    # Inside UP's tab.
    check image[480 - 480 div 40, int(0.26 * 799)].r == 0
    # The padlock's body: black where the fade is grey.
    let middle = (int(0.26 * 799) + int(0.38 * 799)) div 2
    check image[480 - 36 - 24, middle + 12].r == 0

proc lockedLoop(payload: JsonNode, renders: ref int): EventLoop =
  ## A dispatcher locked with `payload`, as the frame's map would lock it.
  var host = EventHost()
  host.requestRender = proc () = inc renders[]
  host.sceneFor = proc (target: Option[SceneId]): FrameScene = nil
  host.log = proc (entry: JsonNode) = discard
  result = newEventLoop(host, stickyConfig())
  result.enqueue(eoEventMap, "screenLock", payload)
  discard result.drain()

proc sameAs(a, b: Image): bool =
  for y in 0 ..< a.height:
    for x in 0 ..< a.width:
      if a[x, y] != b[x, y]:
        return false
  true

proc tabPixel(image: Image): ColorRGBX =
  ## Inside UP's tab on the Sticky held upright.
  image[480 - 480 div 40, int(0.26 * 799)]

suite "a locked pass":
  setup:
    # A host that keeps its canvas between renders (an ESP32's e-paper).
    rhythmCanvasGeneration = proc (canvas: Image): int64 {.nimcall, raises: [].} = 0
  teardown:
    rhythmCanvasGeneration = nil

  test "the picture is drawn once and faded, and the pass sleeps a day":
    let renders = new(int)
    let loop = lockedLoop(parseJson("""{"keys": """ & StickyKeys & "}"), renders)
    let image = newImage(480, 800)
    let context = ExecutionContext(image: image, hasImage: true, nextSleep: -1)
    var lock: LockScreen
    check lock.lockPictureDue(loop, context)
    image.fill(rgba(0, 0, 0, 255)) # the host's render of the scene underneath
    check lock.finishLockPass(loop, context, image, drawn = true) == image
    check image[100, 700].r in 120'u8 .. 135'u8
    check image.tabPixel.r == 0 # the marks, always
    check context.nextSleep > LockedSleepSeconds - 1 and context.nextSleep <= LockedSleepSeconds
    # The next pass, with nothing asked: the canvas holds it, no scene draws.
    let before = image.copy()
    context.nextSleep = -1
    check not lock.lockPictureDue(loop, context)
    check lock.finishLockPass(loop, context, nil, drawn = false) == image
    check image.sameAs(before)
    check context.nextSleep > LockedSleepSeconds - 2

  test "the marks come at a key and go again, on the picture as it is":
    let renders = new(int)
    let loop = lockedLoop(parseJson("""{"icons": "touch", "keys": """ & StickyKeys & "}"), renders)
    let image = newImage(480, 800)
    let context = ExecutionContext(image: image, hasImage: true, nextSleep: -1)
    var lock: LockScreen
    check lock.lockPictureDue(loop, context)
    image.fill(rgba(0, 0, 0, 255))
    discard lock.finishLockPass(loop, context, image, drawn = true)
    let plain = image.copy()
    check image.tabPixel.r in 120'u8 .. 135'u8 # faded, no tab
    # A key that does not unlock.
    renders[] = 0
    loop.enqueue(eoDriver, "button", %*{"label": "UP", "action": "press"})
    discard loop.drain()
    check renders[] == 1
    check not lock.lockPictureDue(loop, context) # the marks alone
    discard lock.finishLockPass(loop, context, nil, drawn = false)
    check image.tabPixel.r == 0
    check context.nextSleep > 0 and context.nextSleep <= LockHintMs / 1000
    # Their time is up: off again, every pixel as it was.
    let later = getMonoTime() + initDuration(milliseconds = LockHintMs + 100)
    check not lock.lockPictureDue(loop, context, now = later)
    discard lock.finishLockPass(loop, context, nil, drawn = false, at = later)
    check image.sameAs(plain)
    check context.nextSleep > LockedSleepSeconds - 10

  test "a pass that had the picture to draw first still shows the marks their time":
    let renders = new(int)
    let loop = lockedLoop(parseJson("""{"icons": "touch", "keys": """ & StickyKeys & "}"), renders)
    let image = newImage(480, 800)
    let context = ExecutionContext(image: image, hasImage: true, nextSleep: -1)
    var lock: LockScreen
    # A key at a frame whose canvas holds no picture (one woken from a deep
    # sleep): the pass draws the picture first, eleven seconds of it.
    loop.enqueue(eoDriver, "button", %*{"label": "UP", "action": "press"})
    discard loop.drain()
    check lock.lockPictureDue(loop, context)
    image.fill(rgba(0, 0, 0, 255))
    let slow = getMonoTime() + initDuration(seconds = 11)
    discard lock.finishLockPass(loop, context, image, drawn = true, at = slow)
    check image.tabPixel.r == 0
    check context.nextSleep > LockHintMs / 1000 - 0.1 and context.nextSleep <= LockHintMs / 1000

  test "never: no marks, the fade alone":
    let renders = new(int)
    let loop = lockedLoop(parseJson("""{"icons": "never", "keys": """ & StickyKeys & "}"), renders)
    let image = newImage(480, 800)
    let context = ExecutionContext(image: image, hasImage: true, nextSleep: -1)
    var lock: LockScreen
    check lock.lockPictureDue(loop, context)
    image.fill(rgba(0, 0, 0, 255))
    discard lock.finishLockPass(loop, context, image, drawn = true)
    check image.tabPixel.r in 120'u8 .. 135'u8

  test "the lock screen scene's picture is left as it drew it, a minute at least between two":
    let renders = new(int)
    let loop = lockedLoop(parseJson("""{"scene": "photos", "icons": "never"}"""), renders)
    check loop.lockScene == "photos"
    let image = newImage(480, 800)
    let context = ExecutionContext(image: image, hasImage: true, nextSleep: -1)
    var lock: LockScreen
    check lock.lockPictureDue(loop, context)
    image.fill(rgba(0, 0, 0, 255))
    discard lock.finishLockPass(loop, context, image, drawn = true, next = 5.0)
    check image[100, 700].r == 0 # not faded
    check context.nextSleep > 59 and context.nextSleep <= 60
    # Its time: drawn again.
    check not lock.lockPictureDue(loop, context)
    check lock.lockPictureDue(loop, context, now = getMonoTime() + initDuration(seconds = 61))
    # A pass that took three seconds, on a host that counts the minute from
    # where it began: the pass a minute after that beginning draws, one ten
    # seconds before it does not.
    let began = getMonoTime()
    check lock.lockPictureDue(loop, context, now = began)
    discard lock.finishLockPass(loop, context, image, drawn = true, next = 60.0, at = began + initDuration(seconds = 3))
    check not lock.lockPictureDue(loop, context, now = began + initDuration(seconds = 50))
    check lock.lockPictureDue(loop, context, now = began + initDuration(seconds = 60))

  test "drawn again when something asks for a picture, draws over it, or the host drew from another scene":
    let renders = new(int)
    let loop = lockedLoop(parseJson("""{"keys": """ & StickyKeys & "}"), renders)
    let image = newImage(480, 800)
    let context = ExecutionContext(image: image, hasImage: true, nextSleep: -1)
    var lock: LockScreen
    proc pass(stamp = 0): bool =
      result = lock.lockPictureDue(loop, context, stamp)
      if result:
        image.fill(rgba(0, 0, 0, 255))
      discard lock.finishLockPass(loop, context, image, drawn = result)
    check pass()
    check not pass()
    # A render from outside the scene (the API, a plane, the schedule).
    loop.enqueue(eoHttpWrite, "render", %*{})
    discard loop.drain()
    check pass()
    check image[100, 700].r in 120'u8 .. 135'u8 # faded once, not twice
    check not pass()
    # The scene's own ask is none.
    loop.enqueue(eoScene, "render", %*{})
    discard loop.drain()
    check not pass()
    # Something else drew over the canvas (a notice, a status screen).
    rhythmForgetCanvases()
    check pass()
    # The host's scene underneath is another instance.
    check pass(stamp = 1)
    check not pass(stamp = 1)
    # Another canvas (an LCD's other buffer): nothing is held there.
    context.image = newImage(480, 800)
    check lock.lockPictureDue(loop, context, 1)

  test "a host that keeps no canvas draws every pass":
    rhythmCanvasGeneration = nil
    let renders = new(int)
    let loop = lockedLoop(parseJson("""{"keys": """ & StickyKeys & "}"), renders)
    let image = newImage(480, 800)
    let context = ExecutionContext(image: image, hasImage: true, nextSleep: -1)
    var lock: LockScreen
    check lock.lockPictureDue(loop, context)
    discard lock.finishLockPass(loop, context, image, drawn = true)
    check lock.lockPictureDue(loop, context)
