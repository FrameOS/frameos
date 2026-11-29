## The screen lock's look (docs/buttons.md "The screen lock"): what a locked
## frame shows over every picture, the same on every host. The dispatcher
## keeps whether the screen is locked and where the keys that unlock it sit
## (event_loop.nim `locked`, `lockKeys`); a host calls `drawScreenLock` after
## each render while it is.
##
## The picture faded half way to white, a black tab at the edge beside each
## of those keys, and a padlock beside the tabs, so whoever picks the frame up
## sees it is locked and what opens it. One SVG node tree through the one
## rasterizer: no words, no layout, no drawing routine of its own (flash is
## the budget: words beside the lock were 2.3 KB).

import std/json
import pixie
import pixie/fileformats/svg
import frameos/types
import frameos/utils/image
import frameos/scene_rhythm
import frameos/utils/svg_frames

const LockPath = "M7 10V7a5 5 0 0110 0v3h1v11H6V10zm2 0h6V7a3 3 0 00-6 0z"
  ## A padlock in a 24 box: the shackle over the body.

proc box(x, y, w, h: int, fill: string): SvgNode =
  SvgNode(tag: "rect", attrs: @[("x", $x), ("y", $y), ("width", $w), ("height", $h), ("fill", fill)])

proc screenLockSvg*(width, height, panelW, panelH, rotate: int, flip: string, keys: JsonNode): SvgNode =
  ## The overlay on a `width` x `height` picture of a `panelW` x `panelH`
  ## panel turned `rotate` degrees: `keys` are `[x, y]` shares of the panel
  ## unrotated (the contract's `screenLock` payload), each put on the
  ## picture's edge nearest to where it lands, and the padlock inside from
  ## that edge, level with the keys' middle.
  let
    t = max(min(width, height) div 20, 8) # a tab's depth
    half = t * 3 div 2                      # half its length: three deep, a gap between neighbouring keys' tabs
  result = SvgNode(tag: "svg", attrs: @[("width", $width), ("height", $height)],
    children: @[box(0, 0, width, height, "rgba(255,255,255,0.5)")])
  if keys.isNil or keys.kind != JArray:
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
      result.children.add box(if edge == 0: 0 else: width - t, y - half, t, 2 * half, "#000")
    else:
      edge = if y < height div 2: 2 else: 3
      result.children.add box(x - half, if edge == 2: 0 else: height - t, 2 * half, t, "#000")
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
  result.children.add SvgNode(tag: "path", attrs: @[("d", LockPath), ("fill", "#000"), ("transform", move)])

proc drawScreenLock*(image: Image, frameConfig: FrameConfig, keys: JsonNode) =
  ## Over the picture a render left in `image`. What the canvas holds is then
  ## no scene's: the next pass draws everything (as the discard notice does),
  ## so a picture kept between renders is never faded twice.
  if image.isNil or frameConfig.isNil:
    return
  discard renderSvgIntoTarget(screenLockSvg(image.width, image.height, frameConfig.width, frameConfig.height,
    frameConfig.rotate, frameConfig.flip, keys), image)
  rhythmForgetCanvases()
  forgetPanelFrames()
