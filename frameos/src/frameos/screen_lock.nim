## The screen lock's look (docs/buttons.md "The screen lock"): what a locked
## frame shows over every picture, the same on every host. The dispatcher
## keeps whether the screen is locked and where the keys that unlock it sit
## (event_loop.nim `locked`, `lockKeys`); a host calls `drawScreenLock` after
## each render while it is.
##
## The picture faded half way to white, a black tab at the edge beside each
## of those keys, and beside the tabs a small pill, a lock and "Hold both to
## unlock", so whoever picks the frame up sees it is locked and what opens
## it. The fade and the tabs are an SVG node tree, the pill the UI layer's
## (ui/layout.nim, as the discard notice is), both through the one
## rasterizer: no drawing routine of its own (flash is the budget).

import std/json
import pixie
import pixie/fileformats/svg
import frameos/types
import frameos/utils/image
import frameos/scene_rhythm
import frameos/utils/svg_frames
import frameos/ui/layout
import frameos/ui/tree

const LockPath = "M7 10V7a5 5 0 0110 0v3h1v11H6V10zm2 0h6V7a3 3 0 00-6 0z"
  ## A padlock in a 24 box: the shackle over the body.

type LockLabel* = tuple[x, y, w, h, along: int]
  ## Where the pill goes: the box it is laid out in, and how it sits along
  ## the keys' edge in it (`along`: -1 at the box's start, 0 centred, 1 at its
  ## end). `w` 0 for none.

proc box(x, y, w, h: int, fill: string): SvgNode =
  SvgNode(tag: "rect", attrs: @[("x", $x), ("y", $y), ("width", $w), ("height", $h), ("fill", fill)])

proc screenLockSvg*(width, height, panelW, panelH, rotate: int, flip: string, keys: JsonNode,
    label: var LockLabel): SvgNode =
  ## The overlay on a `width` x `height` picture of a `panelW` x `panelH`
  ## panel turned `rotate` degrees: `keys` are `[x, y]` shares of the panel
  ## unrotated (the contract's `screenLock` payload), each put on the
  ## picture's edge nearest to where it lands. `label` is where the pill goes:
  ## inside from that edge, level with the keys' middle.
  let
    t = max(min(width, height) div 20, 8) # a tab's depth
    half = t * 3 div 2                      # half its length: three deep, a gap between neighbouring keys' tabs
  label = (0, 0, 0, 0, 0)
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
  let
    mx = sx div n
    my = sy div n
    h = t * 3 div 2
    inside = t + t div 2 # from the edge: past the tabs, and a gap
  case edge
  of 0: label = (inside, clamp(my - h div 2, 0, height - h), max(width - inside, 0), h, -1)
  of 1: label = (0, clamp(my - h div 2, 0, height - h), max(width - inside, 0), h, 1)
  else:
    let reach = min(mx, width - mx)
    label = (mx - reach, if edge == 2: inside else: max(height - inside - h, 0), 2 * reach, h, 0)

proc drawScreenLock*(image: Image, frameConfig: FrameConfig, keys: JsonNode) =
  ## Over the picture a render left in `image`. What the canvas holds is then
  ## no scene's: the next pass draws everything (as the discard notice does),
  ## so a picture kept between renders is never faded twice.
  if image.isNil or frameConfig.isNil:
    return
  var label: LockLabel
  discard renderSvgIntoTarget(screenLockSvg(image.width, image.height, frameConfig.width, frameConfig.height,
    frameConfig.rotate, frameConfig.flip, keys, label), image)
  if label.w > 0:
    let t = label.h * 2 div 3
    var icon = "shrink-0"
    icon.px("w", t)
    icon.px("h", t)
    var pill = "flex items-center bg-white text-black border-2 border-black rounded-full font-bold whitespace-nowrap"
    pill.px("gap", t div 3)
    pill.px("px", t div 2)
    pill.px("h", label.h)
    pill.px("text", t * 3 div 4)
    let lock = el("div", pill, SvgNode(tag: "svg", attrs: @[("class", icon), ("viewBox", "0 0 24 24")],
      children: @[SvgNode(tag: "path", attrs: @[("d", LockPath), ("fill", "currentColor")])]))
    lock.children.add el("span", "", SvgNode(text: if keys.len > 1: "Hold both to unlock" else: "Hold to unlock"))
    let row = el("div", "flex items-center w-full h-full justify-" &
      (if label.along < 0: "start" elif label.along > 0: "end" else: "center"), lock)
    try:
      discard renderSvgIntoTarget(layoutUi(row, label.w, label.h), image.view(label.x, label.y, label.w, label.h))
    except CatchableError:
      discard # the lock holds whether its words show or not
  rhythmForgetCanvases()
  forgetPanelFrames()
