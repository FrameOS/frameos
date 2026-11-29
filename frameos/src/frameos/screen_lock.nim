## The screen lock's look (docs/buttons.md "The screen lock"): what a locked
## frame shows over every picture, the same on every host. The dispatcher
## keeps whether the screen is locked and where the keys that unlock it sit
## (event_loop.nim `locked`, `lockKeys`); a host calls `drawScreenLock` after
## each render while it is.
##
## The picture greyed by half, and at the edge beside each of those keys a
## white tab, so whoever picks the frame up sees it is locked
## and what opens it. An SVG node tree through the one rasterizer: no markup
## to write or parse, no drawing routine of its own (flash is the budget).

import std/json
import pixie
import pixie/fileformats/svg
import frameos/types
import frameos/utils/image
import frameos/scene_rhythm
import frameos/utils/svg_frames

proc box(x, y, w, h: int, fill: string): SvgNode =
  SvgNode(tag: "rect", attrs: @[("x", $x), ("y", $y), ("width", $w), ("height", $h), ("fill", fill)])

proc screenLockSvg*(width, height, panelW, panelH, rotate: int, flip: string, keys: JsonNode): SvgNode =
  ## The overlay on a `width` x `height` picture of a `panelW` x `panelH`
  ## panel turned `rotate` degrees: `keys` are `[x, y]` shares of the panel
  ## unrotated (the contract's `screenLock` payload), each put on the
  ## picture's edge nearest to where it lands.
  let
    t = max(min(width, height) div 20, 8) # a tab's depth
    half = t * 3 div 2                      # half its length: three deep, a gap between neighbouring keys' tabs
  result = SvgNode(tag: "svg", attrs: @[("width", $width), ("height", $height)],
    children: @[box(0, 0, width, height, "rgba(0,0,0,0.5)")])
  if keys.isNil or keys.kind != JArray:
    return
  for key in keys.elems:
    if key.kind != JArray or key.elems.len < 2:
      continue
    let p = panelToScenePoint(int(key.elems[0].getFloat() * float(panelW - 1)),
      int(key.elems[1].getFloat() * float(panelH - 1)), panelW, panelH, rotate, flip)
    let
      x = clamp(p.x, 0, width - 1)
      y = clamp(p.y, 0, height - 1)
    # On its edge, the nearest: white on the grey, its depth in from the edge.
    result.children.add(
      if min(x, width - 1 - x) <= min(y, height - 1 - y):
        box(if x < width div 2: 0 else: width - t, y - half, t, 2 * half, "#fff")
      else:
        box(x - half, if y < height div 2: 0 else: height - t, 2 * half, t, "#fff"))

proc drawScreenLock*(image: Image, frameConfig: FrameConfig, keys: JsonNode) =
  ## Over the picture a render left in `image`. What the canvas holds is then
  ## no scene's: the next pass draws everything (as the discard notice does),
  ## so a picture kept between renders is never greyed twice.
  if image.isNil or frameConfig.isNil:
    return
  discard renderSvgIntoTarget(screenLockSvg(image.width, image.height, frameConfig.width, frameConfig.height,
    frameConfig.rotate, frameConfig.flip, keys), image)
  rhythmForgetCanvases()
  forgetPanelFrames()
