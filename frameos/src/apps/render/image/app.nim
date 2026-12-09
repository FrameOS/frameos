import strformat
import pixie
import options
import frameos/apps
import frameos/types
import frameos/utils/asset_colors
import frameos/utils/image
from frameos/utils/memory import runsAsEmbedded

type
  AppConfig* = object
    inputImage*: Option[Image]
    image*: Image
    placement*: string
    offsetX*: int
    offsetY*: int
    blendMode*: string

  App* = ref object of AppRoot
    appConfig*: AppConfig

proc clearTransientInputs(self: App) =
  self.appConfig.inputImage = none(Image)
  self.appConfig.image = nil

proc render*(self: App, context: ExecutionContext, image: Image) =
  try:
    let sourceImage = self.appConfig.image
    if sourceImage.isNil:
      raise newException(Exception, "No image provided.")
    if sourceImage == image:
      # The producer already decoded straight into this canvas. The fit then
      # covers the whole of it (a fitted decode is cover or stretch; contain
      # with a profile takes the other path, see data/localImage), but for
      # the scenes it holds (a layout's `<yield />`, a `<Scene>`), whose own
      # consumers fitted them already. An app that took the canvas to paint
      # it itself fitted its pictures as it placed them (frameos.canvas()).
      if context.fitByApp:
        return
      var around: seq[array[4, int]]
      if not self.scene.isNil:
        for slot in self.scene.slots:
          let v = slot.visible
          if v[2] > v[0] and v[3] > v[1]:
            around.add [int(v[0]), int(v[1]), int(v[2] + 0.999), int(v[3] + 0.999)]
      if around.len > 0: applyAutoFitAround(image, around)
      else: applyAutoFitToDrawn(image, 0, 0, image.width, image.height)
      return
    let blendMode = case self.appConfig.blendMode:
      of "normal": NormalBlend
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
    scaleAndDrawImage(image, sourceImage, self.appConfig.placement, self.appConfig.offsetX,
        self.appConfig.offsetY, blendMode)
    # Every image from every source lands here: the frame's automatic fit
    # into the panel's range is applied to the rectangle it covers.
    let rect = drawnImageRect(image.width, image.height, sourceImage.width, sourceImage.height,
      self.appConfig.placement, self.appConfig.offsetX, self.appConfig.offsetY)
    applyAutoFitToDrawn(image, rect.x, rect.y, rect.width, rect.height, sourceImage)
  except Exception as e:
    let message = &"Error rendering image: {e.msg}"
    self.logError(message)
    if runsAsEmbedded():
      renderErrorInto(image, image.width, image.height, message)
    else:
      let errorImage = renderError(image.width, image.height, message)
      scaleAndDrawImage(image, errorImage, self.appConfig.placement)

proc run*(self: App, context: ExecutionContext) =
  try:
    render(self, context, context.image)
  finally:
    self.clearTransientInputs()

proc get*(self: App, context: ExecutionContext): Image =
  try:
    result = if self.appConfig.inputImage.isSome:
      self.appConfig.inputImage.get()
    elif context.hasImage:
      newImage(context.image.width, context.image.height)
    else:
      newImage(self.frameConfig.renderWidth(), self.frameConfig.renderHeight())
    render(self, context, result)
  finally:
    self.clearTransientInputs()
