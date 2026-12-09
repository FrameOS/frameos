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

proc blendOf*(name: string): BlendMode =
  ## Render Image's blend modes by name; what is none of them is normal.
  case name
  of "overwrite": OverwriteBlend
  of "darken": DarkenBlend
  of "multiply": MultiplyBlend
  of "color-burn": ColorBurnBlend
  of "lighten": LightenBlend
  of "screen": ScreenBlend
  of "color-dodge": ColorDodgeBlend
  of "overlay": OverlayBlend
  of "soft-light": SoftLightBlend
  of "hard-light": HardLightBlend
  of "difference": DifferenceBlend
  of "exclusion": ExclusionBlend
  of "hue": HueBlend
  of "saturation": SaturationBlend
  of "color": ColorBlend
  of "luminosity": LuminosityBlend
  of "mask": MaskBlend
  of "inverse-mask": SubtractMaskBlend
  of "exclude-mask": ExcludeMaskBlend
  else: NormalBlend

proc placeImage*(target, source: Image, scene: FrameScene, placement: string,
    offsetX = 0, offsetY = 0, blend = NormalBlend, fitted = false) =
  ## `source` over `target`. Every image from every source lands here: the
  ## frame's automatic fit into the panel's range is applied to the rectangle
  ## it covers. Raises when there is no picture. `fitted`: the target is the
  ## canvas an app took to paint itself (frameos.canvas(),
  ## ExecutionContext.fitByApp), which fitted its pictures as it placed them.
  if source.isNil:
    raise newException(Exception, "No image provided.")
  if source == target:
    if fitted:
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
  let rect = drawnImageRect(target.width, target.height, source.width, source.height,
    placement, offsetX, offsetY)
  applyAutoFitToDrawn(target, rect.x, rect.y, rect.width, rect.height, source)
