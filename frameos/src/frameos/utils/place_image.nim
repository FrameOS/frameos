## A picture placed over a target, as one call: what `render/image` draws,
## what draws a scene that is one app (interpreter.runSceneApp), which has
## no render/image of its own to do it, and what `frameos.placeImage` with a
## `placement` draws for an app (app_runtime.nim). One rule for all, so they
## cannot drift (test_scene_app.nim and test_canvas_natives.nim hold their
## pixels together).

import pixie
import frameos/types
import frameos/utils/asset_colors
import frameos/utils/image

const BlendNames = "normal\0darken\0multiply\0color-burn\0lighten\0screen\0color-dodge\0overlay\0" &
  "soft-light\0hard-light\0difference\0exclusion\0hue\0saturation\0color\0luminosity\0" &
  "mask\0overwrite\0inverse-mask\0exclude-mask\0"
  ## Render Image's names for pixie's blend modes, in the order of BlendMode:
  ## one text walked, where a `case` of twenty strings was 658 bytes of an
  ## ESP32's image.

proc blendOf*(name: string): BlendMode =
  ## Render Image's blend modes by name; what is none of them is normal.
  var at = 0
  for mode in BlendMode:
    var i = 0
    while i < name.len and BlendNames[at + i] != '\0' and BlendNames[at + i] == name[i]: inc i
    if i == name.len and BlendNames[at + i] == '\0':
      return mode
    while BlendNames[at] != '\0': inc at
    inc at
  NormalBlend

proc placeImage*(target, source: Image, scene: FrameScene, placement: string,
    offsetX = 0, offsetY = 0, blend = NormalBlend, fitted = false) =
  ## `source` over `target`. Every image from every source lands here: the
  ## frame's automatic fit into the panel's range is applied to the rectangle
  ## it covers. Raises when there is no picture. `fitted`: the target is the
  ## canvas an app took to paint itself (frameos.canvas(),
  ## ExecutionContext.fitByApp), which fitted its pictures as it placed them.
  if source.isNil:
    raise newException(Exception, "No image provided.")
  # A system app's picture is the frame's own UI (docs/system-apps.md), drawn
  # in the panel's colours as the Nim screens it replaced were: no automatic
  # fit, which on an e-paper's canvas is 75 ms of an E1002's every render of
  # the scene switcher.
  let system = not scene.isNil and scene.systemApp
  if source == target:
    if fitted or system:
      return
    # The producer already decoded straight into this canvas. The fit then
    # covers the whole of it (a fitted decode is cover or stretch; contain
    # with a profile takes the other path, see data/localImage), but for
    # the scenes it holds (a layout's `<yield />`, a `<Scene>`), whose own
    # consumers fitted them already.
    var around: seq[array[4, int]]
    if not scene.isNil:
      for slot in scene.slots:
        let v = slot.visible
        if v[2] > v[0] and v[3] > v[1]:
          around.add [int(v[0]), int(v[1]), int(v[2] + 0.999), int(v[3] + 0.999)]
    if around.len > 0: applyAutoFitAround(target, around)
    else: applyAutoFitToDrawn(target, 0, 0, target.width, target.height)
    return
  scaleAndDrawImage(target, source, placement, offsetX, offsetY, blend)
  if system:
    return
  let rect = drawnImageRect(target.width, target.height, source.width, source.height,
    placement, offsetX, offsetY)
  applyAutoFitToDrawn(target, rect.x, rect.y, rect.width, rect.height, source)
