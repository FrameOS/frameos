## The screen lock's look (docs/buttons.md "The screen lock"): what a locked
## frame shows, the same on every host. The dispatcher keeps whether the
## screen is locked and how the lock looks (event_loop.nim `locked`,
## `lockKeys`, `lockScene`, `lockIcons`); a host makes every render pass of a
## locked frame a `lockPass`.
##
## A locked frame sleeps under one picture. It is the lock screen scene's,
## drawn once and let go, or the scene's it was locked on, faded half way to
## white; over it the marks, a black tab at the edge beside each key that
## unlocks and a padlock beside the tabs, so whoever picks the frame up sees
## it is locked and what opens it: always, only for a while after a key or a
## touch, or never. The pass says the next one is a day away, and the
## dispatcher lets the scene ask for none, so nothing draws until the unlock
## but what something outside asks for. One SVG node tree through the one
## rasterizer: no words, no layout, no drawing routine of its own (flash is
## the budget: words beside the lock were 2.3 KB).

import std/[json, monotimes]
import pixie
import pixie/fileformats/svg
import frameos/types
import frameos/event_loop
import frameos/utils/image
import frameos/scene_rhythm
import frameos/utils/svg_frames

const LockPath = "M7 10V7a5 5 0 0110 0v3h1v11H6V10zm2 0h6V7a3 3 0 00-6 0z"
  ## A padlock in a 24 box: the shackle over the body.

proc box(x, y, w, h: int, fill: string): SvgNode =
  SvgNode(tag: "rect", attrs: @[("x", $x), ("y", $y), ("width", $w), ("height", $h), ("fill", fill)])

proc keep(boxes: var seq[array[4, int]], x, y, w, h, width, height: int) =
  ## One more mark's place, the part of it on the picture.
  let
    left = max(x, 0)
    top = max(y, 0)
  boxes.add [left, top, min(x + w, width) - left, min(y + h, height) - top]

proc lockSvg(width, height, panelW, panelH, rotate: int, flip: string, keys: JsonNode,
    faded, marks: bool, boxes: var seq[array[4, int]]): SvgNode =
  ## `screenLockSvg`, and where each mark is on the picture (x, y, width,
  ## height) in `boxes`.
  let
    t = max(min(width, height) div 20, 8) # a tab's depth
    half = t * 3 div 2                      # half its length: three deep, a gap between neighbouring keys' tabs
  result = SvgNode(tag: "svg", attrs: @[("width", $width), ("height", $height)])
  if faded:
    result.children.add box(0, 0, width, height, "rgba(255,255,255,0.5)")
  if not marks or keys.isNil or keys.kind != JArray:
    return
  var n, sx, sy, edge: int
  for key in keys.elems:
    if key.kind != JArray or key.elems.len < 2:
      continue
    let p = panelToScenePoint(int(key.elems[0].getFloat() * float(panelW - 1)),
      int(key.elems[1].getFloat() * float(panelH - 1)), panelW, panelH, rotate, flip)
    let
      x = clamp(p.x, 0, width - 1)
      y = clamp(p.y, 0, height - 1)
    inc n
    sx += x
    sy += y
    # On its edge, the nearest: black, its depth in from the edge.
    if min(x, width - 1 - x) <= min(y, height - 1 - y):
      edge = if x < width div 2: 0 else: 1
      boxes.keep(if edge == 0: 0 else: width - t, y - half, t, 2 * half, width, height)
    else:
      edge = if y < height div 2: 2 else: 3
      boxes.keep(x - half, if edge == 2: 0 else: height - t, 2 * half, t, width, height)
    let tab = boxes[^1]
    result.children.add box(tab[0], tab[1], tab[2], tab[3], "#000")
  if n == 0:
    return
  # The padlock, a whole multiple of its 24 box (no fractions to write), past
  # the tabs and a gap as wide as half of one.
  let
    k = max(1, (t + 8) div 16)
    size = 24 * k
    inside = t + t div 2
    ix = case edge
      of 0: inside
      of 1: width - inside - size
      else: sx div n - size div 2
    iy = case edge
      of 2: inside
      of 3: height - inside - size
      else: sy div n - size div 2
  var move = "translate("
  move.addInt ix
  move.add ' '
  move.addInt iy
  move.add ") scale("
  move.addInt k
  move.add ')'
  boxes.keep(ix, iy, size, size, width, height)
  result.children.add SvgNode(tag: "path", attrs: @[("d", LockPath), ("fill", "#000"), ("transform", move)])

proc screenLockSvg*(width, height, panelW, panelH, rotate: int, flip: string, keys: JsonNode,
    faded = true, marks = true): SvgNode =
  ## The overlay on a `width` x `height` picture of a `panelW` x `panelH`
  ## panel turned `rotate` degrees: the fade (`faded`), and the marks
  ## (`marks`). `keys` are `[x, y]` shares of the panel unrotated (the
  ## contract's `screenLock` payload), each put on the picture's edge nearest
  ## to where it lands, and the padlock inside from that edge, level with the
  ## keys' middle.
  var boxes: seq[array[4, int]]
  lockSvg(width, height, panelW, panelH, rotate, flip, keys, faded, marks, boxes)

proc drawScreenLock*(image: Image, frameConfig: FrameConfig, keys: JsonNode, faded = true, marks = true) =
  ## Over the picture a render left in `image`. What the canvas holds is then
  ## no scene's: the next pass draws everything (as the discard notice does),
  ## so a picture kept between renders is never faded twice.
  if image.isNil or frameConfig.isNil:
    return
  if faded or marks:
    discard renderSvgIntoTarget(screenLockSvg(image.width, image.height, frameConfig.width, frameConfig.height,
      frameConfig.rotate, frameConfig.flip, keys, faded, marks), image)
  rhythmForgetCanvases()
  forgetPanelFrames()

const LockSceneFloorSeconds = 60.0
  ## The lock screen scene's pictures are a minute apart at least, whatever
  ## it asks: a locked frame sleeps.

proc lockScenePace*(scene: FrameScene, context: ExecutionContext): float =
  ## The seconds to a lock screen scene's next picture, its render done in
  ## `context`: what that render asked for, else the scene's own interval.
  if context.nextSleep >= 0: context.nextSleep
  elif scene.refreshInterval > 0: scene.refreshInterval
  else: LockedSleepSeconds

type
  LockScreen* = object
    ## What a host keeps of the picture its last locked pass drew: enough to
    ## put the marks on it and take them off without drawing it again.
    serial: int       ## the lock it is of (event_loop `lockSerial`)
    stamp: int        ## the host's own mark of what it drew from (`lockPictureDue`)
    canvas: Image     ## where it is, while nothing else drew there
    forgotten: int    ## scene_rhythm's count of forgotten canvases when it was drawn
    generation: int64 ## and the host's count of what else wrote the canvas (`rhythmCanvasGeneration`)
    dueAt: int64      ## when it is to be drawn again (monotonic ticks)
    begun: int64      ## when the pass that drew it began
    took: int64       ## and how long that pass was, a second over (`lockPictureDue`)
    marked: bool      ## the marks are on it
    under: seq[tuple[x, y: int, pixels: Image]] ## what they cover

proc mark(lock: var LockScreen, image: Image, frameConfig: FrameConfig, keys: JsonNode, on: bool) =
  ## The marks on the picture in `image`, or off it again: the pixels under
  ## each are kept while it is on. No scene draws for either.
  if on == lock.marked:
    return
  lock.marked = on
  if not on:
    for kept in lock.under:
      copyPixels(image.view(kept.x, kept.y, kept.pixels.width, kept.pixels.height), kept.pixels)
    lock.under.setLen(0)
    return
  var boxes: seq[array[4, int]]
  let svg = lockSvg(image.width, image.height, frameConfig.width, frameConfig.height,
    frameConfig.rotate, frameConfig.flip, keys, false, true, boxes)
  for box in boxes:
    if box[2] > 0 and box[3] > 0:
      lock.under.add((box[0], box[1], image.view(box[0], box[1], box[2], box[3]).copy()))
  discard renderSvgIntoTarget(svg, image)

proc canvasGeneration(image: Image): int64 =
  ## -1 where the host keeps no canvas between renders (or one a frame-wide
  ## color correction would go over a second time): nothing is held there.
  if image.isNil or rhythmCanvasGeneration.isNil: -1'i64 else: rhythmCanvasGeneration(image)

proc lockPictureDue*(lock: var LockScreen, loop: EventLoop, context: ExecutionContext, stamp = 0,
    now = getMonoTime()): bool =
  ## A render pass of a locked frame begins: whether it draws the lock's
  ## picture, and the host then draws it (the lock screen scene's, else the
  ## scene's it shows) and says so to `finishLockPass`. False while the
  ## canvas of the pass still holds the picture the last one left, nothing
  ## asked for another (`takeLockStale`), its time has not come and what the
  ## host drew it from (`stamp`: its own count) is what it was: the pass
  ## draws no scene, only the marks on or off. Its time has come when a pass
  ## as long as the one that drew it would end after it: an ESP32 counts a
  ## scene's seconds from where a pass began, so the pass for a lock screen
  ## scene's next picture came the length of a render early, drew nothing and
  ## was followed by another (the reTerminal E1002, 2026-12-17).
  let generation = canvasGeneration(context.image)
  # Taken whatever the rest says: it is this pass that answers it.
  let stale = loop.takeLockStale()
  result = stale or lock.serial != loop.lockSerial or lock.stamp != stamp or lock.canvas.isNil or
    lock.canvas != context.image or lock.forgotten != canvasesForgotten or generation < 0 or
    generation != lock.generation or now.ticks + lock.took >= lock.dueAt
  if result:
    lock = LockScreen(serial: loop.lockSerial, stamp: stamp, begun: now.ticks)

proc finishLockPass*(lock: var LockScreen, loop: EventLoop, context: ExecutionContext, image: Image,
    drawn: bool, next = -1.0, at = getMonoTime()): Image =
  ## The pass ends with its picture in `image`. `drawn`: it drew the lock's
  ## picture there just now, the lock screen scene's (`next`: the seconds to
  ## that scene's next one) or, with `next` under 0, the scene's the frame
  ## shows, which is faded here. Not `drawn`: the canvas holds the picture
  ## already. Then the marks, on or off as they are to show now, and the
  ## pass's sleep: until the marks go, else until the picture's next time.
  let now = at.ticks
  result = if drawn: image else: lock.canvas
  if result.isNil:
    return
  let frameConfig = loop.frameConfig
  if drawn:
    if next < 0:
      # Faded: the overlay with no marks, which come below.
      var none: seq[array[4, int]]
      discard renderSvgIntoTarget(lockSvg(result.width, result.height, 0, 0, 0, "", nil, true, false, none), result)
    lock.canvas = result
    let seconds = if next < 0: LockedSleepSeconds else: clamp(next, LockSceneFloorSeconds, LockedSleepSeconds)
    lock.dueAt = now + int64(seconds * 1e9)
    lock.took = if lock.begun == 0: 0'i64 else: max(now - lock.begun, 0) + 1_000_000_000
  if not frameConfig.isNil:
    lock.mark(result, frameConfig, loop.lockKeys, loop.takeLockMarks(at))
  # What the canvas holds is no scene's, and no buffer's record of a frame.
  rhythmForgetCanvases()
  forgetPanelFrames()
  lock.forgotten = canvasesForgotten
  lock.generation = canvasGeneration(result)
  var left = max(lock.dueAt - now, 1_000_000_000)
  let hint = loop.lockHintLeft(at)
  if hint > 0:
    left = min(left, hint)
  context.nextSleep = float(left) / 1e9
